const express = require('express');
const crypto = require('crypto');
const { query } = require('../lib/config');
const { asyncHandler } = require('../lib/config');
const { safetyCheck, getDangerLevel } = require('../services/safetyCheck');
const { aiSafetyReview, configuredEndpoints } = require('../services/aiSafetyReview');
const { sha256Hex } = require('../lib/attest');
const trust = require('../lib/trust');
const { cache } = require('../lib/cache');
const { LANGUAGES } = require('../services/containerPool');
const egressNet = require('../services/egressNet');
const credits = require('../lib/credits');
const catalog = require('../lib/catalog');
const secretsLib = require('../lib/secrets');
const { emit, sseStream } = require('../lib/events');
const runStream = require('../lib/runStream');
const rateLimit = require('express-rate-limit');

const router = express.Router();
const { clientIp } = require('../lib/config');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A malformed :id used to reach Postgres and blow up as a 500 cast error.
function validRunId(req, res, next) {
  if (!UUID_RE.test(String(req.params.id || ''))) {
    return res.status(400).json({ error: 'Invalid run id' });
  }
  next();
}

function requireAuth(req, res, next) {
  if (req.user) return next();
  res.status(401).json({ error: 'Authentication required' });
}

// runs are public by default; a private run is visible to its creator, or to
// anyone presenting the run's read token.
//
// The token matters because the CLI is not a browser: it creates runs with no
// session, so created_by is NULL and an owner-only rule would leave the
// requester unable to read back its own output. The token is a bearer
// capability — it is what lets output go ONLY to whoever holds it, without the
// hub needing to know who they are.
function runTokenMatches(run, presented) {
  if (!presented || !run.read_token_hash) return false;
  const h = crypto.createHash('sha256').update(String(presented)).digest('hex');
  const a = Buffer.from(h), b = Buffer.from(run.read_token_hash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function canViewRun(req, run) {
  if (run.is_public) return true;
  if (req.user && run.created_by && req.user.id === run.created_by) return true;
  return runTokenMatches(run, req.headers['x-run-token']);
}

async function loadVisibleRun(req, res) {
  const result = await query(
    `SELECT r.*, u.name as creator_name, u.avatar as creator_avatar
       FROM runs r LEFT JOIN users u ON r.created_by = u.id
      WHERE r.id = $1`, [req.params.id]);
  const run = result.rows[0];
  if (!run) { res.status(404).json({ error: 'Run not found' }); return null; }
  if (!canViewRun(req, run)) {
    res.status(403).json({ error: 'Access denied' }); return null;
  }
  return run;
}

const runLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  message: { error: 'Too many requests, please wait' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIp,
  validate: { trustProxy: false, xForwardedForHeader: false }
});

// argv is stored in a JSONB column. The pg driver auto-parses JSONB into a JS
// value, so `run.args` arrives as an ARRAY already — calling JSON.parse on it
// would throw (JSON.parse stringifies its argument first) and silently yield
// []. Handle both shapes: a string (raw/replicated rows) and a parsed array.
function _runArgs(run) {
  if (!run || run.args == null) return [];
  let a = run.args;
  if (typeof a === 'string') {
    try { a = JSON.parse(a); } catch (_e) { return []; }
  }
  return Array.isArray(a) ? a.filter(x => typeof x === 'string') : [];
}

const listLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  message: { error: 'Too many requests' },
  keyGenerator: clientIp,
  validate: { trustProxy: false, xForwardedForHeader: false }
});

// ── client-reported NUMBERS (prescan + evolution) ───────────────────────────
// Whitelist-only, size-capped, numeric-first: a submission may carry how its
// local scan came out and how much this file changed since the sender's last
// submit of it — counts and percentages, never scan text or source. Treated
// as CLAIMS (recorded + cross-checked), never as a gate.
function _compactPrescan(v) {
  if (!v || typeof v !== 'object') return null;
  const int = (x, max) => {
    const n = Number(x);
    return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), max) : null;
  };
  const out = {
    critical: int(v.critical, 1000), warn: int(v.warn, 1000),
    info: int(v.info, 10000), loc: int(v.loc, 10_000_000),
    bytes: int(v.bytes, 50_000),
  };
  if (typeof v.danger === 'string'
      && ['clear', 'low', 'medium', 'high'].includes(v.danger)) {
    out.danger = v.danger;
  }
  if (typeof v.parser === 'string') out.parser = v.parser.slice(0, 40);
  if (typeof v.lang === 'string') out.lang = v.lang.slice(0, 24);
  return Object.fromEntries(Object.entries(out).filter(([, x]) => x !== null));
}

function _compactEvolution(v) {
  if (!v || typeof v !== 'object') return null;
  const int = (x, max) => {
    const n = Number(x);
    return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), max) : null;
  };
  const out = {};
  if (typeof v.base_subject === 'string' && /^[0-9a-f]{64}$/.test(v.base_subject)) {
    out.base_subject = v.base_subject;     // the sender's previous submit
  }
  const added = int(v.lines_added, 10_000_000);
  const removed = int(v.lines_removed, 10_000_000);
  const pct = int(v.pct_changed, 100);
  if (added !== null) out.lines_added = added;
  if (removed !== null) out.lines_removed = removed;
  if (pct !== null) out.pct_changed = pct;
  if (typeof v.note === 'string') out.note = v.note.slice(0, 80);
  return Object.keys(out).length ? out : null;
}

// WHO issued this verdict — for the rejection card and the run response.
// Best-effort by design: a lookup failure must never block or replace the
// verdict itself. Endpoint/model come from the review itself (aiSafety);
// the validator principal is the hub's local-llama identity in the trust
// registry — the "crypto key" an operator can quote when reporting.
async function _reviewerInfo(safetySource, aiSafety, quorumRow) {
  const out = { source: safetySource };
  if (aiSafety && aiSafety.endpoint) out.endpoint = aiSafety.endpoint;
  if (aiSafety && aiSafety.model) out.model = aiSafety.model;
  if (safetySource === 'ai') {
    try {
      const r = await query(
        `SELECT principal_id, name FROM principals
          WHERE role = 'validator' AND is_active = TRUE
            AND (name ILIKE '%llama%' OR name ILIKE '%local%')
          ORDER BY created_at ASC LIMIT 1`);
      out.principal = r.rows[0] || null;
    } catch (_e) { out.principal = null; }
    return out;
  }
  if (safetySource === 'attestation') {
    const q = (aiSafety && aiSafety.quorum) || quorumRow || {};
    out.signers = q.signers || [];
    return out;
  }
  if (safetySource === 'pattern') out.scanner = 'safetyCheck';
  if (safetySource === 'cached-verdict' && !out.endpoint) {
    out.note = 'cached judges are recorded in subject_verdicts.endpoint';
  }
  return out;
}

router.post('/', runLimiter, asyncHandler(async (req, res) => {
  const { language, code, stdin, isPublic = true, network: wantNetwork } = req.body;
  // argv for the remote script. Separate from stdin so `blnq x.py --json`
  // passes a flag as a flag instead of as data on stdin.
  const argv = Array.isArray(req.body.args) ? req.body.args : [];

  // ── network: an explicit, checked request ────────────────────────────────
  // `network: true` asks for the GATED egress path (proxy-only, policy at the
  // socket, audited). The flag never widens policy — it only asks us to
  // engage it. No flag → no network, exactly as before. If the hub has egress
  // switched off or the stack is down, fail fast here instead of quietly
  // running the job with the network it asked for missing.
  const wantNet = wantNetwork === true || wantNetwork === 'true'
    || !!(wantNetwork && typeof wantNetwork === 'object' && wantNetwork.allow === true);
  if (wantNet) {
    const st = await egressNet.status().catch(() => ({ on: false, ready: false, detail: 'unavailable' }));
    if (!st.on) {
      return res.status(400).json({
        code: 'EGRESS_OFF',
        error: 'this hub has no egress: BLNQ_EGRESS is not enabled (jobs run with --network=none)',
      });
    }
    if (!st.ready) {
      return res.status(503).json({
        code: 'EGRESS_NOT_READY',
        error: `egress stack not ready: ${st.detail} — refusing to run the job without the gate`,
        retry_after_ms: 5000,
      });
    }
  }

  // ── idempotency: an agent's retry must not create a second run ─────────
  // Checked BEFORE the (expensive) AI review and BEFORE charging, so a retry
  // costs one lookup instead of a whole model call. Credits were already
  // idempotent in their own ledger, but each request minted a fresh run UUID —
  // so a flaky network still produced two runs and two charges.
  const _idemRaw = req.header('idempotency-key') || (req.body && req.body.idempotency_key);
  const idem = (typeof _idemRaw === 'string' && _idemRaw.trim())
    ? _idemRaw.trim().slice(0, 191) : '';
  const idemScope = req.user && req.user.id ? `u:${req.user.id}` : `ip:${clientIp(req)}`;
  if (idem) {
    const prev = await query(
      `SELECT id, status, language, created_at, read_token_enc
         FROM runs WHERE idem_scope = $1 AND idempotency_key = $2`,
      [idemScope, idem]);
    if (prev.rows[0]) {
      let tok = null;
      if (prev.rows[0].read_token_enc) {
        try { tok = secretsLib.decrypt(prev.rows[0].read_token_enc); } catch (_e) { tok = null; }
      }
      return res.status(200).json({
        id: prev.rows[0].id,
        language: prev.rows[0].language,
        status: prev.rows[0].status,
        read_token: tok,
        replayed: true,
        createdAt: prev.rows[0].created_at,
        safety: { source: 'replay' },
      });
    }
  }

  if (!language || !code) {
    return res.status(400).json({ error: 'language and code are required' });
  }

  if (!LANGUAGES[language]) {
    return res.status(400).json({ 
      error: 'Unsupported language',
      supported: Object.keys(LANGUAGES)
    });
  }

  if (code.length > 50000) {
    return res.status(400).json({ error: 'Code too long (max 50KB)' });
  }

  // Bounded hard: these strings are appended to the container's command line.
  // 64 x 256 chars dwarfs any real CLI, and the joined cap stops a caller
  // from padding the command with megabytes of whitespace-only arguments.
  if (argv.length > 64 || argv.some(a => typeof a !== 'string' || a.length > 256)
      || argv.join(' ').length > 4096) {
    return res.status(400).json({
      code: 'BAD_ARGS',
      error: 'args must be an array of at most 64 strings, each <= 256 chars',
    });
  }

  const patternSafety = safetyCheck(code, language);
  const patternDanger = getDangerLevel(patternSafety.issues);

  // Subject + run id are minted BEFORE any rejection can fire: every 403 in
  // this handler returns the same reference contract — {id, subject, at} —
  // so a refused submission is always something a human can quote, look up
  // (`SELECT * FROM runs WHERE id=…`) and attach to a bug report. An error
  // you cannot reference is an error nobody can act on.
  const subject = sha256Hex(Buffer.from(code, 'utf8'));
  const runId = crypto.randomUUID();

  // ── client-submitted NUMBERS: pre-scan + evolution (claims, not gates) ──
  // The user's machine does the cheap work (local scanner counts, diff vs
  // their previous submit of this file) and ships ONLY the numbers — no raw
  // scans, no source fragments. These never decide anything here (the hub
  // re-scans and the ladder reviews); they are recorded for the report and
  // CROSS-CHECKED: a claimed 'clear' over a hub-side 'high' is surfaced as
  // prescan.match = false, which is exactly the kind of drift worth seeing.
  const prescan = _compactPrescan(req.body.prescan);
  const evolution = _compactEvolution(req.body.evolution);
  let prescanMatch = null;   // filled in right after the hub's own scan below
  // `blnq redo FILE [--endpoint URL]`: force fresh eyes past the verdict
  // cache, optionally demanding a specific chain member.
  const recheck = req.body.recheck === true;
  const wantEndpoint = (typeof req.body.endpoint === 'string'
                        && req.body.endpoint.trim())
    ? req.body.endpoint.trim().replace(/\/+$/, '') : null;
  // Numbers-first integrity check: claimed danger vs the hub's own scan.
  // MUST sit after BOTH declarations above and after `let prescanMatch`
  // (2026-11-19: placing it next to patternDanger used `prescan` ~20 lines
  // before its const → TDZ ReferenceError → every high-pattern submit 500'd).
  if (prescan && typeof prescan.danger === 'string') {
    prescanMatch = prescan.danger === patternDanger;
  }

  if (patternDanger === 'high' && !req.user) {
    const issueList = (patternSafety.issues || [])
      .map(i => String(i.message || i).trim()).filter(Boolean);
      try {
      await query(
        `INSERT INTO runs (id, language, code, stdin, status, is_public, created_by,
                           error_message, subject, safety_ms, safety_source,
                           prescan, evolution)
         VALUES ($1, $2, $3, $4, 'rejected', $5, $6, $7, $8, 0, 'pattern',
                 $9, $10)`,
        [runId, language, code, stdin || '', isPublic, req.user?.id || null,
         `Pattern gate: ${issueList.join('; ').slice(0, 2000)}`, subject,
         prescan ? JSON.stringify(prescan) : null,
         evolution ? JSON.stringify(evolution) : null]
      );
    } catch (_e) { /* even a row-less rejection keeps the response contract */ }
    return res.status(403).json({
      id: runId,
      subject,
      at: new Date().toISOString(),
      error: 'High-risk code pattern requires authentication',
      safety: {
        level: 'high',
        reason: issueList.join('; ') || 'high-risk pattern detected',
        review: 'pattern',
        reviewer: { source: 'pattern', scanner: 'safetyCheck' },
        issues: patternSafety.issues,
        prescan: prescan ? { ...prescan, match: prescanMatch } : null,
      },
      evolution,
    });
  }

  // ── safety: prefer an EXISTING signed verdict over a fresh model call ──
  // The AI review is by far the most expensive part of a run — 15-120s against
  // ~2s of queue + execution — and it re-ran for the SAME code on every single
  // submit, even after three validators had already signed that exact sha256.
  // A signed verdict IS the review: this is what makes verified code FAST
  // instead of merely trustworthy.
  const _tSafety = Date.now();
  let aiSafety;
  let safetySource = 'ai';
  const _q = await trust.quorumFor(subject);
  const _objections = (_q && _q.objections) || [];
  if (_objections.length > 0) {
    // A validator signed this UNSAFE — fail closed, and don't spend a model call.
    aiSafety = { available: true, safe: false, risk_level: 'high',
                 reason: `rejected by ${_objections.length} validator(s)` };
    safetySource = 'attestation';
  } else if (_q && _q.runnable) {
    aiSafety = { available: true, safe: true, risk_level: 'low',
                 reason: `signed safe by ${_q.approvals} distinct validator(s)`,
                 quorum: { approvals: _q.approvals, required: _q.required,
                           signers: _q.signers } };
    safetySource = 'attestation';
  } else {
    // ── rung 2: durable verdict cache ────────────────────────────────────
    // `subject` IS the sha256 of these exact bytes: different code = a
    // different subject, so replaying a cached verdict can only ever bless
    // the identical payload it was issued for. This is what makes "scripts
    // we already know are good" keep working when the model server is down —
    // and makes repeat submits instant when it is up. A REJECTED resubmit is
    // likewise answered from cache (no second model call) — unless the
    // caller says `recheck: true` (`blnq redo FILE`), which forces fresh
    // eyes and prefers an endpoint OTHER than the one that judged before.
    const cached = await query(
      `SELECT safe, risk_level, reason, source, endpoint, model
         FROM subject_verdicts WHERE subject = $1`, [subject])
      .catch(() => ({ rows: [] }));
    const _cv = cached.rows && cached.rows[0];
    // A reject issued WITHOUT a network grant is STALE for a run that now
    // HAS one — the prompt itself changed when egress shipped. Deterministic
    // via the stored grant (a reason-text match missed a real case whose
    // wording lacked the literal word "network" — found by `blnq test
    // network`, 2026-11-19), and verdicts written under a grant say so.
    const staleNetReject = !!(wantNet && _cv && !_cv.safe
      && _cv.want_network !== true);
    const haveCached = !recheck && _cv && !staleNetReject;
    if (haveCached) {
      const v = _cv;
      aiSafety = { available: true, safe: !!v.safe,
                   risk_level: v.risk_level || (v.safe ? 'low' : 'high'),
                   reason: `previously ${v.safe ? 'approved' : 'rejected'} by ${v.source || 'review'}: ${(v.reason || '').slice(0, 2000)}`,
                   endpoint: v.endpoint || null, model: v.model || null };
      safetySource = 'cached-verdict';
    } else {
      // ── flood guard: an actual MODEL CALL is the expensive, floodable
      // thing — cache hits never reach here. ≥ N calls for this exact
      // subject within the window → stop and make the human rethink
      // (`blnq redo` past the cap is a signal, not a permission).
      const cap = Math.max(1, parseInt(process.env.BLNQ_AI_MAX_ATTEMPTS || '3', 10));
      const winMin = Math.max(1, parseInt(process.env.BLNQ_AI_ATTEMPT_WINDOW_MIN || '60', 10));
      const att = await query(
        `SELECT COUNT(*)::int AS c, MIN(at) AS first_at
           FROM review_attempts
          WHERE subject = $1 AND at > NOW() - make_interval(mins => ${winMin})`,
        [subject]).catch(() => ({ rows: [] }));
      const used = att.rows && att.rows[0] ? Number(att.rows[0].c) : 0;
      if (used >= cap) {
        const firstAt = att.rows[0] && att.rows[0].first_at;
        const retryMs = firstAt
          ? Math.max(0, (new Date(firstAt).getTime() + winMin * 60000) - Date.now())
          : winMin * 60000;
        return res.status(429).json({
          id: runId, subject, at: new Date().toISOString(),
          code: 'REVIEW_LIMIT',
          error: `${cap} AI reviews already spent on this exact code within `
               + `${winMin}m — step back and rethink the approach rather than `
               + `re-asking (a fresh approach gets a fresh subject)`,
          retry_after_ms: retryMs,
          safety: { level: 'unknown', review: 'limit',
                    reason: `review attempt cap (${used}/${cap} in ${winMin}m)`,
                    reviewer: { source: 'limit', attempts: used, window_min: winMin } },
        });
      }

      // Pick WHO answers: explicit --endpoint must be in the configured
      // chain (never an arbitrary URL — this process would fetch it), and a
      // recheck otherwise avoids the previous judge when a second AI exists.
      let opts = {};
      if (wantEndpoint) {
        if (!configuredEndpoints().includes(wantEndpoint)) {
          return res.status(400).json({
            id: runId, subject, at: new Date().toISOString(),
            error: `endpoint not in the configured chain — ask an operator to add it via `
                 + `BLNQ_AI_ENDPOINTS (configured: ${configuredEndpoints().join(', ') || 'none'})`,
          });
        }
        opts.prefer = wantEndpoint;
      } else if (recheck && cached.rows && cached.rows[0] && cached.rows[0].endpoint) {
        opts.exclude = [cached.rows[0].endpoint];
        opts.recheck_note = `previous judge ${cached.rows[0].endpoint} excluded`;
      }

      aiSafety = await aiSafetyReview(code, language,
        { ...opts, network: wantNet });   // the reviewer must know whether the
                                          // gated egress was actually granted
                                          // (prompt block + judge scope)
      if (staleNetReject && !aiSafety.recheck_note) {
        aiSafety.recheck_note = 'previous verdict predates the network grant — '
          + 're-reviewed under the gated-egress prompt';
      }
      aiSafety.recheck_note = opts.recheck_note || null;
      // Record the ACTUAL call (even failed ones — a crash-looping endpoint
      // must count against the cap too) with who answered.
      query(
        `INSERT INTO review_attempts (subject, endpoint, model)
         VALUES ($1, $2, $3)`,
        [subject, aiSafety.endpoint || wantEndpoint || null,
         aiSafety.model || null]
      ).catch(() => { /* the cap is a guard, never a run-breaker */ });

      // Remember the real verdict (safe AND unsafe — same replay argument).
      // ON CONFLICT DO UPDATE: a forced recheck's fresh verdict SUPERSEDES
      // the old one (and its endpoint) — latest judged state wins, while
      // validator objections are re-checked ahead of the cache on every
      // submit, so an attestation can never be overwritten into safety.
      if (aiSafety.available === true && typeof aiSafety.safe === 'boolean'
          && safetySource === 'ai') {
        query(
          `INSERT INTO subject_verdicts (subject, safe, risk_level, reason, source,
                                         endpoint, model, want_network)
           VALUES ($1, $2, $3, $4, 'ai', $5, $6, $7)
           ON CONFLICT (subject) DO UPDATE SET
             safe = EXCLUDED.safe, risk_level = EXCLUDED.risk_level,
             reason = EXCLUDED.reason, source = 'ai',
             endpoint = EXCLUDED.endpoint, model = EXCLUDED.model,
             want_network = EXCLUDED.want_network,
             created_at = NOW()`,
          [subject, aiSafety.safe, aiSafety.risk_level || null,
           String(aiSafety.reason || '').slice(0, 4000),
           aiSafety.endpoint || null, aiSafety.model || null, wantNet]
        ).catch(() => { /* the cache is an optimisation — never fail a run over it */ });
      }
    }
  }
  const safetyMs = Date.now() - _tSafety;

  if (aiSafety.available === false) {
    // ── rung 3: graded fallback — AI down ≠ everything down ──────────────
    // The sandbox is the layer that does not depend on any analysis being
    // right (SANDBOX.md threat model), and it is now filesystem-jailed too.
    // So when the model is unreachable, a run whose STATIC pattern verdict
    // is clear/low still passes a real gate (safetyCheck) instead of the
    // whole submit path going dark — this is exactly what happened to
    // `blnq test` on yalla during the masjid llama outage.
    //
    //   * medium/high patterns NEVER ride this rung (only clear/low)
    //   * fallback verdicts are NOT cached — when the AI comes back the
    //     real review happens and is remembered
    //   * every use logs loudly with its source for the outage post-mortem
    //   * BLNQ_AI_FALLBACK=static enables it; unset = today's fail-closed
    //   * BLNQ_AI_FAIL_OPEN=1 (revived — it previously could not work,
    //     because available:false short-circuited before safe:true was read)
    //     allows ANYTHING during an outage: the blunt last resort.
    const aiCode = aiSafety.code || 'AI_UNAVAILABLE';
    // Who is asking decides how wide the static gate opens:
    //   anonymous → clear/low only (a stranger gets the narrow rung),
    //   signed-in → medium too (identity + credits + full audit trail ARE
    //               the accountability — "people authorize things on their
    //               own personal servers" should not depend on a model box),
    //   anyone    → never 'high' (eval/os.system-class stays AI-or-bust),
    //   quorum-signed & previously-reviewed subjects never reach here at all.
    const cleanish = patternDanger === 'clear' || patternDanger === 'low'
      || (patternDanger === 'medium' && !!req.user);
    const wantStatic = process.env.BLNQ_AI_FALLBACK === 'static';
    const wantBlunt = process.env.BLNQ_AI_FAIL_OPEN === '1';
    if (wantStatic && cleanish) {
      aiSafety = { available: true, safe: true, risk_level: 'medium',
                   reason: `static pattern gate (${patternDanger}${req.user ? ', signed-in' : ''}) `
                         + `while AI is ${aiCode} `
                         + '(BLNQ_AI_FALLBACK=static — sandbox still enforced)' };
      safetySource = 'static-fallback';
      console.warn(`[safety] static-fallback: run ${runId} allowed on pattern gate `
        + `(ai=${aiCode}, danger=${patternDanger}, user=${req.user ? 'yes' : 'anon'})`);
    } else if (wantBlunt) {
      aiSafety = { available: true, safe: true, risk_level: 'high',
                   reason: `FAIL_OPEN: AI ${aiCode}, pattern gate = ${patternDanger}` };
      safetySource = 'fail-open';
      console.warn(`[safety] FAIL_OPEN: run ${runId} allowed with NO usable gate `
        + `(ai=${aiCode}, danger=${patternDanger}) — BLNQ_AI_FAIL_OPEN=1`);
    } else {
      // AI_BUSY (queue full) is retryable; AI_UNAVAILABLE (model not answering)
      // is not. Saying which saves an agent from hammering a dead model, and
      // saves a person from staring at a generic 503.
      const busy = aiCode === 'AI_BUSY';
      return res.status(503).json({
        error: busy
          ? 'safety review queue is full — retry in a few seconds'
          : 'AI safety review is unavailable — code cannot be executed right now',
        code: aiCode,
        ...(busy ? { retry_after_ms: 5000 } : {}),
        safety: { level: 'unknown', reason: aiSafety.reason,
                  ...(wantStatic ? { note: `static fallback exists but this file `
                    + `has pattern danger '${patternDanger}' — `
                    + 'anonymous: clear/low only; signed-in: also medium; '
                    + 'high never' } : {}),
                  ...(cleanish && !wantStatic ? { note: 'this file passes the static '
                    + 'gate — enable BLNQ_AI_FALLBACK=static to ride it out' } : {}) }
      });
    }
  }

  if (!aiSafety.safe) {
    await query(
      `INSERT INTO runs (id, language, code, stdin, status, is_public, created_by,
                         error_message, subject, safety_ms, safety_source,
                         prescan, evolution)
       VALUES ($1, $2, $3, $4, 'rejected', $5, $6, $7, $8, $9, $10, $11, $12)`,
      [runId, language, code, stdin || '', isPublic, req.user?.id || null,
       `AI Safety: ${String(aiSafety.reason || '').slice(0, 2000)}`,
       subject, safetyMs, safetySource,
       prescan ? JSON.stringify(prescan) : null,
       evolution ? JSON.stringify(evolution) : null]
    );
    return res.status(403).json({
      id: runId,                       // reference handle for bug reports and
      subject,                         // operator lookups (runs table by id)
      at: new Date().toISOString(),    // hub-side time — the client prints both
      error: 'Code rejected by AI safety review',
      safety: {
        level: aiSafety.risk_level,
        reason: aiSafety.reason || '',   // FULL — no mystery cuts in transit
        review: safetySource,            // 'ai' | 'attestation' | 'cached-verdict' | …
        reviewer: await _reviewerInfo(safetySource, aiSafety, _q),
        prescan: prescan ? { ...prescan, match: prescanMatch } : null,
        recheck_note: aiSafety.recheck_note || null,
      },
      evolution,      // so the rejection card can show what changed vs last
    });
  }

  // Credit metering: logged-in users spend credits; anonymous users get a
  // per-IP daily cap. Charge AFTER safety/AI pass so rejected code is free.
  // (run id minted at the top — every rejection shares the same handle)
  let charge = null;
  if (req.user) {
    charge = await credits.chargeUser(req.user.id, credits.RUN_COST, 'run',
                                      { refType: 'run', refId: runId, idempotencyKey: `run:${runId}` });
  } else {
    charge = await credits.chargeAnonIp(clientIp(req));
  }
  if (!charge.ok) {
    return res.status(charge.code || 429).json({ error: charge.error, credits: charge.credits });
  }

  // Read capability for this run: returned exactly once, to the requester.
  const readToken = crypto.randomBytes(24).toString('base64url');
  const readTokenHash = crypto.createHash('sha256').update(readToken).digest('hex');

  const result = await query(
    `INSERT INTO runs (id, language, code, stdin, status, is_public, created_by,
                       error_message, read_token_hash, subject, safety_ms,
                       idem_scope, idempotency_key, read_token_enc, args,
                       want_network, safety_source, prescan, evolution)
     VALUES ($1, $2, $3, $4, 'queued', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     RETURNING id, language, code, stdin, status, created_at, args, want_network`,
    [runId, language, code, stdin || '', isPublic, req.user?.id || null, null,
     readTokenHash, subject, safetyMs, idemScope, idem,
     idem ? secretsLib.encrypt({ t: readToken }) : null,
     argv.length ? JSON.stringify(argv) : null,
     wantNet, safetySource,
     prescan ? JSON.stringify(prescan) : null,
     evolution ? JSON.stringify(evolution) : null]
  );

  const run = result.rows[0];
  // Stash it for the response below (never persisted in plaintext).
  run._read_token = readToken;
  emit('run', run.id, { type: 'status', status: 'queued' });

  const executor = req.app.get('executor');
  if (executor) {
    query(
      "UPDATE runs SET status = 'running', started_at = NOW() WHERE id = $1",
      [run.id]
    ).then(() => {
      emit('run', run.id, { type: 'status', status: 'running' });
      executor.execute(run.language, run.code, run.stdin, _runArgs(run),
                       { network: !!run.want_network,
                         // Live output: each cleaned chunk goes straight to SSE
                         // subscribers (so blnq script.py prints it NOW) and into
                         // the replay buffer for clients that connect mid-run.
                         onOutput: (text, name) => {
                           runStream.append(run.id, text, name);
                           emit('run', run.id, { type: 'output', text, stream: name });
                         } }).then(async (result) => {
        await query(
          `UPDATE runs SET
             status = $1,
             completed_at = NOW(),
             execution_time_ms = $2,
             exit_code = $3,
             stdout = $4,
             stderr = $5,
             error_message = $6
           WHERE id = $7`,
          [
            result.timedOut ? 'timeout' : (result.error ? 'failed' : 'completed'),
            result.executionTime,
            result.exitCode,
            result.stdout,
            result.stderr,
            result.error,
            run.id
          ]
        );
        // refund infrastructure failures (missing docker/image), not user-code failures
        if (result.error && req.user && /image pull failed|connect|EACCES|ENOENT|docker|egress/i.test(result.error)) {
          credits.refundUser(req.user.id, credits.RUN_COST, { refType: 'run', refId: run.id });
        }
        // finish() BEFORE emit: a snapshot that runs after this emit (its
        // listener attached too late) must still find a terminal payload,
        // or the client would wait on a stream that will never speak again.
        runStream.finish(run.id, {
          status: result.timedOut ? 'timeout' : (result.error ? 'failed' : 'completed'),
          exit_code: result.exitCode, stdout: result.stdout, stderr: result.stderr
        });
        emit('run', run.id, {
          type: 'complete',
          status: result.timedOut ? 'timeout' : (result.error ? 'failed' : 'completed'),
          exit_code: result.exitCode, stdout: result.stdout, stderr: result.stderr
        });
        // Keep the catalog current. Fire-and-forget with a swallowed rejection:
        // cataloguing must never be able to fail, delay or refund a run.
        // codePublic is passed through so a private run can only ever bump a
        // counter on code that is already public — never introduce new source.
        catalog.recordRun({ subject, code, language, codePublic: !!isPublic })
          .catch(() => {});
      }).catch(async (err) => {
        await query(
          `UPDATE runs SET status = 'failed', completed_at = NOW(), error_message = $1 WHERE id = $2`,
          [err.message, run.id]
        );
        if (req.user) credits.refundUser(req.user.id, credits.RUN_COST, { refType: 'run', refId: run.id });
        runStream.finish(run.id, { status: 'failed', exit_code: null,
                                   stdout: '', stderr: err.message });
        emit('run', run.id, { type: 'complete', status: 'failed', error: err.message });
      });
    });
  }

  const _reviewer = await _reviewerInfo(safetySource, aiSafety, _q);
  res.json({
    id: run.id,
    language: run.language,
    status: 'running',
    // Bearer capability for THIS run's private output. Returned only to the
    // requester, never stored in plaintext, never listed anywhere else.
    read_token: run._read_token,
    safety: {
      patternLevel: patternDanger,
      aiLevel: aiSafety.risk_level,
      reason: aiSafety.reason,
      // 'attestation' = skipped the model call entirely, because enough
      // distinct validators already signed this exact sha256.
      // 'cached-verdict' = this exact code was reviewed before (subject =
      // sha256 of these bytes) — the ladder's "already known good" rung.
      // 'static-fallback' = AI was down and the pattern gate was clear/low
      // (BLNQ_AI_FALLBACK=static); 'fail-open' = the blunt outage switch.
      source: safetySource,
      reviewer: _reviewer,               // WHO decided: endpoint, model, key
      prescan: prescan ? { ...prescan, match: prescanMatch } : null,
      recheck_note: aiSafety.recheck_note || null,
      ms: safetyMs,
      quorum: aiSafety.quorum || null,
    },
    subject,
    evolution,          // client-side diff numbers vs the sender's last submit
    credits_left: charge.credits ?? null,
    createdAt: run.created_at
  });
}));

// ── pre-flight: is running remotely worth it? ───────────────────────────
// Decided BEFORE any code leaves the machine, from aggregate history + the
// subject hash alone — the source is never uploaded to ask the question.
//
// Three sources, in order of trustworthiness:
//   1. EXACT   — this exact sha256 has run before (best: real measured cost)
//   2. AGGREGATE — p50 over recent runs (cached 60s, never a per-request scan)
//   3. FLOOR   — a documented default when we have no data yet
async function _bench() {
  const r = await query(`
    WITH recent AS (
      SELECT execution_time_ms, safety_ms,
             EXTRACT(EPOCH FROM (started_at - created_at)) * 1000 AS queue_ms
        FROM runs
       WHERE status = 'completed' AND started_at IS NOT NULL
       ORDER BY created_at DESC
       LIMIT 500
    )
    SELECT COUNT(*)::int AS samples,
           COALESCE(ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY execution_time_ms)), 0) AS exec_p50,
           COALESCE(ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY queue_ms)), 0)          AS queue_p50,
           COALESCE(ROUND(AVG(safety_ms)), 0)                                                AS safety_avg,
           COUNT(*) FILTER (WHERE safety_ms IS NOT NULL)::int                                AS safety_samples
      FROM recent`);
  return r.rows[0] || {};
}

// ── "duh" — the dumb command ──────────────────────────────────────────────
// Is it dumb to run this remotely? (Endpoint named on purpose: "worth-it"
// sounds like a product feature; "duh" is what you actually ask.)
//
// The CLI does the STATIC half locally — LOC, imports, I/O shape, loop depth —
// because that needs no network and must work offline. This endpoint does the
// half only the hub knows: what the safety review actually costs for this
// subject, the queue, and the measured bench numbers.
//
// /worth-it is kept as an alias: same handler, same payload. Nothing called
// it before the rename, but a 404 on a documented path is a worse surprise
// than a redundant route.
function _localEstimate(bytes, loc, cpuMbs) {
  // Startup dominates tiny scripts: python itself is ~45ms before your first
  // line runs. Interpretation scales with LOC but is a rounding error next to
  // that — which is exactly why a 10-line script is a bad trade for a
  // 19-second remote safety review.
  const startup = 45;
  const cpu = cpuMbs && cpuMbs > 0 ? cpuMbs : 400;
  const io = (bytes / (cpu * 1e6)) * 1000 * 4;
  const interpret = (Math.max(0, loc) * 0.2);
  return Math.max(startup, Math.round(startup + io + interpret));
}

// ── safety precheck — "who would decide, and are they home?" ─────────────────
// Shared by /duh (with the caller's LOCAL pattern verdict) and
// /safety/:subject (pure subject lookup). This is the one call an AI agent
// should make BEFORE spending a submit: it answers which rung of the ladder
// (objection → quorum → cached → AI → static/fail-open) would decide this
// exact subject right now, instead of the agent discovering it via a 503.
async function _safetyPreview(subject, danger, authed) {
  const cleanish = !danger || ['clear', 'low'].includes(danger)
    || (danger === 'medium' && !!authed);
  let quorum = null, cached = null, ai = null;
  try {
    const q = subject ? await trust.quorumFor(subject) : null;
    if (q) {
      quorum = { approvals: q.approvals, required: q.required,
                 runnable: !!q.runnable,
                 objections: (q.objections || []).length, signers: q.signers || [] };
    }
  } catch (_e) { quorum = null; }
  if (subject) {
    try {
      const r = await query(
        `SELECT safe, risk_level, source, created_at FROM subject_verdicts
          WHERE subject = $1`, [subject]);
      cached = r.rows[0] || null;
    } catch (_e) { cached = null; }
  }
  try {
    const { getAIHealth } = require('../services/aiSafetyReview');
    ai = typeof getAIHealth === 'function' ? getAIHealth() : null;
  } catch (_e) { ai = null; }

  // 'unknown' counts as usable: health state is refreshed per attempt, and
  // an unprobed endpoint must not read as "down" (fail closed on RESULTS).
  const aiUsable = !!(ai && ai.endpoints && ai.endpoints.length
    && ai.endpoints.some(e => e.state === 'ok' || e.state === 'unknown'));
  const flags = { BLNQ_AI_FALLBACK: process.env.BLNQ_AI_FALLBACK || null,
                  BLNQ_AI_FAIL_OPEN: process.env.BLNQ_AI_FAIL_OPEN || null };

  let wouldDecideBy;
  if (quorum && quorum.objections > 0) {
    wouldDecideBy = 'objection — hard reject (nothing bypasses this)';
  } else if (quorum && quorum.runnable) {
    wouldDecideBy = 'quorum — signed safe, model skipped';
  } else if (cached) {
    wouldDecideBy = `cached-verdict — previously ${cached.safe ? 'approved' : 'rejected'} `
      + `by ${cached.source || 'review'}, model skipped`;
  } else if (aiUsable) {
    wouldDecideBy = 'ai-review — a model endpoint is reachable';
  } else if (flags.BLNQ_AI_FAIL_OPEN === '1') {
    wouldDecideBy = 'fail-open — AI down, everything passes (logged per run)';
  } else if (flags.BLNQ_AI_FALLBACK === 'static') {
    wouldDecideBy = cleanish
      ? 'static-fallback — AI down, this pattern verdict qualifies '
        + (authed ? '(signed-in: clear/low/medium)' : '(anonymous: clear/low)')
      : `blocked — AI down and pattern danger '${danger || 'unknown'}' does not `
        + 'qualify for static-fallback (high never does)';
  } else {
    wouldDecideBy = 'blocked — AI down and no fallback enabled (BLNQ_AI_FALLBACK unset)';
  }

  return {
    pattern: danger || null,
    pattern_ok: cleanish
      ? (authed ? 'clear/low/medium (signed-in)' : 'clear/low') : null,
    authenticated: !!authed,
    quorum, cached, ai, flags,
    would_decide_by: wouldDecideBy,
  };
}

async function _duhHandler(req, res) {
  const q = req.query;
  const subject = /^[0-9a-f]{64}$/.test(String(q.subject || ''))
    ? String(q.subject) : null;
  // Pattern verdict from the CALLER's local scan (clear|low|medium|high) —
  // the duh request carries stats, not code, so the static half rides along.
  const danger = ['clear', 'low', 'medium', 'high']
    .includes(String(q.danger || '').toLowerCase())
    ? String(q.danger).toLowerCase() : null;
  const bytes = Math.max(0, parseInt(q.bytes, 10) || 0);
  const loc = Math.max(0, parseInt(q.loc, 10) || 0);
  const stdinBytes = Math.max(0, parseInt(q.stdin_bytes, 10) || 0);
  const argvCount = Math.max(0, parseInt(q.argv, 10) || 0);
  // 0 = straight-line, 3 = nested loops. Sent by the CLI's static analysis.
  const complexity = Math.min(3, Math.max(0, parseInt(q.complexity, 10) || 0));
  const cpuMbs = Number.isFinite(parseFloat(q.cpu_mbs)) ? parseFloat(q.cpu_mbs) : null;
  const pingMs = Number.isFinite(parseFloat(q.ping_ms))
    ? Math.max(0, parseFloat(q.ping_ms)) : 80;
  const upMbps = Number.isFinite(parseFloat(q.up_mbps))
    ? Math.max(0, parseFloat(q.up_mbps)) : null;

  let bench = cache.get('run:bench:v1');
  if (!bench) {
    bench = await _bench();
    cache.set('run:bench:v1', bench, 60000);
  }

  let verified = null;
  if (subject) {
    try { verified = await trust.quorumFor(subject); } catch (_e) { verified = null; }
  }
  const objections = (verified && verified.objections) || [];
  const signedUnsafe = objections.length > 0;
  const signedSafe = !!(verified && verified.runnable) && !signedUnsafe;

  let last = null, source = 'aggregate';
  if (subject) {
    const rr = await query(
      `SELECT safety_ms, execution_time_ms,
              EXTRACT(EPOCH FROM (started_at - created_at)) * 1000 AS queue_ms
         FROM runs
        WHERE subject = $1 AND status = 'completed' AND started_at IS NOT NULL
        ORDER BY created_at DESC LIMIT 1`, [subject]);
    if (rr.rows[0]) { last = rr.rows[0]; source = 'exact'; }
  }
  if (signedSafe) source = 'signed';           // safety cost is provably zero

  const safetyMs = signedSafe ? 0
    : (last && last.safety_ms != null) ? Number(last.safety_ms)
    : Math.round(Number(bench.safety_avg) || 8000);
  const queueMs = (last && last.queue_ms != null) ? Math.round(Number(last.queue_ms))
    : Math.round(Number(bench.queue_p50) || 0);
  const execMs = (last && last.execution_time_ms != null) ? Number(last.execution_time_ms)
    : Math.round(Number(bench.exec_p50) || 1800);

  // Upload: bytes over the requester's uplink. A 50KB script on 16 Mbps is
  // nothing; stdin payloads are the part people forget to count.
  const payload = bytes + stdinBytes;
  const uploadMs = upMbps > 0 ? Math.round((payload * 8) / (upMbps * 1e6) * 1000) : 0;

  const remoteMs = Math.round(safetyMs + queueMs + execMs + pingMs + uploadMs);
  const localMs = _localEstimate(bytes, loc, cpuMbs);

  // "complex" work scales with the machine you run it on; a straight-line
  // script does not. Only a heavy local estimate should beat the network.
  const localWorkMs = Math.round(localMs * (1 + complexity * 6));

  let recommendation, reason, dumb = false;
  const suggestions = [];

  if (signedUnsafe) {
    recommendation = 'block';
    dumb = true;
    reason = 'a validator signed this exact code as unsafe — the hub fails closed';
    suggestions.push('fix the finding, or run `blnq review <file>` after changing it');
  } else if (remoteMs >= 500 && remoteMs >= localWorkMs * 3) {
    recommendation = 'local';
    dumb = true;
    reason = `remote ~${remoteMs}ms vs ~${localWorkMs}ms locally`
      + (signedSafe ? '' : ` — ${safetyMs}ms of that is the safety review alone`);
    suggestions.push(signedSafe
      ? `this source is signed, so the review is already free; the remaining `
        + `${remoteMs}ms is queue + execution`
      : `one \`blnq review ${subject ? '' : '<file>'}\` signs it forever and `
        + `drops the review to ~1ms`);
    if (payload < 4096) {
      suggestions.push(`it is ${payload} bytes — the round trip costs more than the work`);
    }
    suggestions.push(`or just run it: python3 <file>`);
  } else {
    recommendation = 'remote';
    reason = signedSafe
      ? 'already signed — the safety review is free, so remote is competitive'
      : `remote ~${remoteMs}ms vs ~${localWorkMs}ms locally: close enough that `
        + `isolation and not-burning-your-laptop win`;
    if (complexity >= 2) suggestions.push('heavy local work — remote keeps your machine cool');
  }

  // Network sanity: if the requester's uplink is slower than the payload
  // deserves, say so rather than letting the upload be the surprise.
  const netNotes = [];
  if (upMbps != null && upMbps < 2 && payload > 20000) {
    netNotes.push(`uplink ${upMbps.toFixed(1)} Mbps will take ~${uploadMs}ms to send `
      + `${payload} bytes — the transfer is most of the wait`);
  }
  if (pingMs > 400) {
    netNotes.push(`hub round trip ${Math.round(pingMs)}ms — every poll costs that much`);
  }

  res.json({
    data: {
      // the whole point, in one boolean
      dumb,
      recommendation,
      reason,
      joke: dumb
        ? `spending ${Math.round(remoteMs / 100) / 10}s to do ${Math.round(localWorkMs)}ms `
          + `of work is the dumbest thing you could do today, and we are here for it`
        : 'not dumb — send it',
      subject, bytes, loc, stdin_bytes: stdinBytes, argv: argvCount, complexity,
      estimates: {
        remote_ms: remoteMs,
        local_ms: localWorkMs,
        local_floor_ms: localMs,
        breakdown: {
          safety_ms: safetyMs, queue_ms: queueMs, exec_ms: execMs,
          ping_ms: pingMs, upload_ms: uploadMs,
        },
        basis: source,
        exact_previous_run: !!last,
      },
      network: { ping_ms: Math.round(pingMs), up_mbps: upMbps, notes: netNotes },
      signed: signedSafe || signedUnsafe ? {
        runnable: !!verified.runnable, approvals: verified.approvals,
        required: verified.required, signers: verified.signers,
        objections, signedUnsafe,
      } : null,
      // who would decide this subject right now (AI/queue/fallback state)
      safety: await _safetyPreview(subject, danger, !!req.user),
      suggestions,
      benchmark: {
        samples: Number(bench.samples) || 0,
        safety_samples: Number(bench.safety_samples) || 0,
        note: 'local_ms is a structural estimate, not a measured run',
      },
    },
    meta: { version: 'v2', timestamp: new Date().toISOString() },
  });
}

router.get('/duh', asyncHandler(_duhHandler));
router.get('/worth-it', asyncHandler(_duhHandler));   // legacy alias

// GET /run/safety/:subject — pure preflight for AI agents and UI badges:
// given ONLY a sha256 (the caller never sends code), what would decide it?
// Optional ?danger=clear|low|medium|high adds the pattern rung to the answer.
router.get('/safety/:subject', asyncHandler(async (req, res) => {
  const s = String(req.params.subject || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(s)) {
    return res.status(400).json({ error: 'subject must be a 64-char sha256 hex' });
  }
  const danger = ['clear', 'low', 'medium', 'high']
    .includes(String(req.query.danger || '').toLowerCase())
    ? String(req.query.danger).toLowerCase() : null;
  const preview = await _safetyPreview(s, danger, !!req.user);
  res.json({ subject: s, ...preview, meta: { timestamp: new Date().toISOString() } });
}));

router.get('/', listLimiter, asyncHandler(async (req, res) => {
  const { language, limit = 50, offset = 0 } = req.query;

  let sql = `
    SELECT r.id, r.language, r.status, r.exit_code, r.execution_time_ms,
           r.created_at, r.view_count,
           u.name as creator_name, u.avatar as creator_avatar
    FROM runs r
    LEFT JOIN users u ON r.created_by = u.id
    WHERE r.is_public = true
  `;
  const params = [];

  if (language && LANGUAGES[language]) {
    params.push(language);
    sql += ` AND r.language = $${params.length}`;
  }

  sql += ` ORDER BY r.created_at DESC`;

  params.push(Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200));
  sql += ` LIMIT $${params.length}`;

  params.push(Math.max(parseInt(offset, 10) || 0, 0));
  sql += ` OFFSET $${params.length}`;

  const result = await query(sql, params);

  const countResult = await query(
    'SELECT COUNT(*) FROM runs WHERE is_public = true'
  );

  res.json({
    runs: result.rows,
    total: parseInt(countResult.rows[0].count),
    limit: parseInt(limit),
    offset: parseInt(offset)
  });
}));

router.get('/languages', (req, res) => {
  res.json({
    languages: Object.entries(LANGUAGES).map(([name, config]) => ({
      name,
      image: config.image
    }))
  });
});

router.get('/:id', validRunId, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const run = await loadVisibleRun(req, res);
  if (!run) return;

  await query('UPDATE runs SET view_count = view_count + 1 WHERE id = $1', [id]);
  res.json(run);
}));

router.get('/:id/logs', validRunId, asyncHandler(async (req, res) => {
  const run = await loadVisibleRun(req, res);
  if (!run) return;

  // While a run is still going its stdout/stderr columns are NULL - return
  // the live buffer instead, so even the CLI's polling fallback streams
  // incrementally. Finished runs always come from the DB: the full,
  // authoritative copy (never the buffer, so nothing is ever printed twice).
  const buf = runStream.buffered(req.params.id);
  res.json({
    status: run.status,
    stdout: run.stdout != null ? run.stdout : buf.stdout,
    stderr: run.stderr != null ? run.stderr : buf.stderr,
    exitCode: run.exit_code
  });
}));

// SSE live stream: snapshot (status + anything already output) then live
// status/output/complete events.
router.get('/:id/stream', validRunId, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const visible = await loadVisibleRun(req, res);
  if (!visible) return;

  const doneStatuses = ['completed', 'failed', 'timeout', 'rejected'];
  sseStream(req, res, 'run', id, (write) => {
    const cur = visible;
    write({ type: 'status', status: cur.status, exit_code: cur.exit_code });
    const snap = runStream.snapshot(id, cur, doneStatuses);
    if (snap.final) {
      write({ type: 'complete', status: snap.final.status,
              exit_code: snap.final.exit_code,
              stdout: snap.final.stdout || '', stderr: snap.final.stderr || '' });
      return { final: true };
    }
    // Still running: replay the output produced before this client arrived,
    // so a late connector sees the whole run, not just its tail.
    if (snap.stdout) write({ type: 'output', text: snap.stdout, stream: 'stdout' });
    if (snap.stderr) write({ type: 'output', text: snap.stderr, stream: 'stderr' });
  });
}));

// Re-execute an existing run. Owner-only, credit-charged, and a run that was
// REJECTED by the safety review can never be revived through this back door.
router.post('/:id/execute', validRunId, runLimiter, requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;

  const result = await query('SELECT * FROM runs WHERE id = $1', [id]);
  if (!result.rows[0]) {
    return res.status(404).json({ error: 'Run not found' });
  }

  const run = result.rows[0];
  if (run.created_by !== req.user.id) {
    return res.status(403).json({ error: 'Only the owner can re-execute a run' });
  }
  if (run.status === 'rejected') {
    return res.status(403).json({ error: 'This run was rejected by the safety review', status: run.status });
  }
  if (run.status === 'running' || run.status === 'completed') {
    return res.status(400).json({ error: 'Run already executed', status: run.status });
  }

  const executor = req.app.get('executor');
  if (!executor) {
    return res.status(503).json({ error: 'Executor unavailable' });
  }

  const charge = await credits.chargeUser(req.user.id, credits.RUN_COST, 'run',
                                          { refType: 'run', refId: `${id}:re` });
  if (!charge.ok) {
    return res.status(charge.code || 402).json({ error: charge.error, credits: charge.credits });
  }

  await query(
    "UPDATE runs SET status = 'running', started_at = NOW() WHERE id = $1",
    [id]
  );
  emit('run', id, { type: 'status', status: 'running' });
  // A re-execution starts from a clean slate: output from the previous
  // attempt must never replay into this one.
  runStream.begin(id);

  executor.execute(run.language, run.code, run.stdin, _runArgs(run),
                   { network: !!run.want_network,
                     onOutput: (text, name) => {
                       runStream.append(id, text, name);
                       emit('run', id, { type: 'output', text, stream: name });
                     } }).then(async (result) => {
    await query(
      `UPDATE runs SET 
         status = $1,
         completed_at = NOW(),
         execution_time_ms = $2,
         exit_code = $3,
         stdout = $4,
         stderr = $5,
         error_message = $6
       WHERE id = $7`,
      [
        result.timedOut ? 'timeout' : (result.error ? 'failed' : 'completed'),
        result.executionTime,
        result.exitCode,
        result.stdout,
        result.stderr,
        result.error,
        id
      ]
    );
    if (result.error && /image pull failed|connect|EACCES|ENOENT|docker|egress/i.test(result.error)) {
      credits.refundUser(req.user.id, credits.RUN_COST, { refType: 'run', refId: `${id}:re` });
    }
    runStream.finish(id, {
      status: result.timedOut ? 'timeout' : (result.error ? 'failed' : 'completed'),
      exit_code: result.exitCode, stdout: result.stdout, stderr: result.stderr
    });
    emit('run', id, {
      type: 'complete',
      status: result.timedOut ? 'timeout' : (result.error ? 'failed' : 'completed'),
      exit_code: result.exitCode, stdout: result.stdout, stderr: result.stderr
    });
  });

  res.json({ 
    id, 
    status: 'running',
    message: 'Execution started',
    credits_left: charge.credits ?? null
  });
}));

async function initRunsTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS runs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      language VARCHAR(20) NOT NULL,
      code TEXT NOT NULL,
      stdin TEXT DEFAULT '',
      status VARCHAR(20) DEFAULT 'queued',
      started_at TIMESTAMP,
      completed_at TIMESTAMP,
      execution_time_ms INTEGER,
      exit_code INTEGER,
      stdout TEXT,
      stderr TEXT,
      error_message TEXT,
      created_by VARCHAR(100),
      is_public BOOLEAN DEFAULT true,
      view_count INTEGER DEFAULT 0,
      read_token_hash VARCHAR(64),
      created_at TIMESTAMP DEFAULT now()
    )
  `);

  // Private runs need a read capability: the CLI creates runs with no session,
  // so created_by is NULL and an owner-only check would make the creator unable
  // to read back the very output it asked for. Hashed at rest so a database
  // leak does not hand out every private run.
  await query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS read_token_hash VARCHAR(64)`);

  // Gated egress: whether this run asked for (and was granted) the network.
  // Persisted so a re-execute takes the same path the original did — a run
  // must never come back with MORE network than it was reviewed with.
  await query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS want_network BOOLEAN NOT NULL DEFAULT false`);

  // Which rung of the safety ladder decided each run ('ai' | 'attestation' |
  // 'cached-verdict' | 'static-fallback' | 'fail-open' | NULL for pre-ladder
  // rows). The outage post-mortem depends on this: a fallback-heavy week
  // must be VISIBLE in /api/stats, not buried in journal warnings.
  await query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS safety_source TEXT`);

  // Durable per-subject safety verdicts (the "already known good" rung of
  // the safety ladder). subject = sha256 of the EXACT code bytes, so a cache
  // hit can only ever bless the identical payload that was reviewed — this
  // is what keeps previously-approved code runnable while the AI reviewer
  // is down (and instant when it is up). See run.js safety ladder.
  await query(`
    CREATE TABLE IF NOT EXISTS subject_verdicts (
      subject TEXT PRIMARY KEY,
      safe BOOLEAN NOT NULL,
      risk_level TEXT,
      reason TEXT,
      source TEXT,
      endpoint TEXT,          -- WHICH AI endpoint judged this (recheck picks another)
      model TEXT,
      want_network BOOLEAN NOT NULL DEFAULT false,  -- was a network grant in force?
      created_at TIMESTAMP DEFAULT now()
    )
  `);
  await query(`ALTER TABLE subject_verdicts ADD COLUMN IF NOT EXISTS endpoint TEXT`);
  await query(`ALTER TABLE subject_verdicts ADD COLUMN IF NOT EXISTS model TEXT`);
  await query(`ALTER TABLE subject_verdicts ADD COLUMN IF NOT EXISTS want_network BOOLEAN NOT NULL DEFAULT false`);

  // Every actual MODEL CALL for a subject, who answered — the flood guard
  // (≥ BLNQ_AI_MAX_ATTEMPTS within the window → 429 REVIEW_LIMIT, "rethink
  // it") and the per-AI audit: which crypto identity evaluated this exact
  // code, how many times, when. Cache hits never touch this table.
  await query(`
    CREATE TABLE IF NOT EXISTS review_attempts (
      subject TEXT NOT NULL,
      endpoint TEXT,
      model TEXT,
      at TIMESTAMP DEFAULT now()
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_review_attempts_sub
               ON review_attempts(subject, at DESC)`);

  // Client-reported NUMBERS attached to each submission (claims, cross-checked):
  // local pre-scan counts + diff-vs-last-submitter numbers.
  await query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS prescan JSONB`);
  await query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS evolution JSONB`);

  await query(`
    CREATE INDEX IF NOT EXISTS idx_runs_public 
    ON runs(is_public, created_at DESC)
  `);

  await query(`
    CREATE INDEX IF NOT EXISTS idx_runs_language 
    ON runs(language, created_at DESC)
  `);

  await query(`
    CREATE INDEX IF NOT EXISTS idx_runs_status 
    ON runs(status, created_at DESC)
  `);

  console.log('[runs] Database initialized');
}

module.exports = { router, initRunsTable };