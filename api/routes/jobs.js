// api/routes/jobs.js — the distributed-compute job queue.
//
// Security model (2026-09 cleanup + collective v2):
//   * submit  → logged-in user; references an AI-APPROVED script (`script_id`)
//     or inline code that passes the strict safety scan. Charges JOB_COST credits.
//     Optional `secrets` object is AES-256-GCM encrypted at rest and only ever
//     decrypted into a SIGNED worker's claim response.
//   * claim   → valid HMAC worker signature; language match; hourly claim quota;
//     reputation gate.
//   * lifecycle → only the signed worker holding the claim. `complete` feeds
//     the worker reputation counters.
//   * artifact  → holding worker uploads a tar.gz of files the job produced
//     (≤ BLNQ_ARTIFACT_MAX_MB, default 50); download requires the job owner's session.
//   * stream    → SSE live output for terminals/dashboards.
//   * cancel    → the job owner (session user).
// Escape hatch (dev only): BLNQ_REQUIRE_JOB_AUTH=0.

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const tar = require('tar-stream');
const { Readable } = require('stream');
const { query, asyncHandler } = require('../lib/config');
const { requireWorkerSignature } = require('../lib/workerAuth');
const { safetyCheck } = require('../services/safetyCheck');
const secretsLib = require('../lib/secrets');
const credits = require('../lib/credits');
const { emit, sseStream } = require('../lib/events');
const stdinChan = require('../lib/stdinChannel');
const inbox = require('./inbox-routes');
const trust = require('../lib/trust');
const { sha256Hex } = require('../lib/attest');

const router = express.Router();

const MAX_CODE = 50 * 1024;
const JOB_LANGS = ['python', 'node', 'ruby', 'perl', 'php', 'bash', 'c', 'cpp', 'go'];
const CLAIMS_PER_HOUR = parseInt(process.env.BLNQ_WORKER_CLAIMS_PER_HOUR || '100', 10);
const MIN_REPUTATION = parseInt(process.env.BLNQ_MIN_REPUTATION || '-25', 10);
const ARTIFACT_MAX_BYTES = parseInt(process.env.BLNQ_ARTIFACT_MAX_MB || '50', 10) * 1024 * 1024;
const ARTIFACT_DIR = process.env.BLNQ_ARTIFACT_DIR || '/var/www/vhosts/blnq.org/artifacts';
try { fs.mkdirSync(ARTIFACT_DIR, { recursive: true }); } catch (_e) {}

function requireAuth(req, res, next) {
  if (req.user) return next();
  res.status(401).json({ error: 'Authentication required — log in or use `blnq login`' });
}

// users rows carry `name` (no `username` column) — normalize defensively.
const userName = u => (u && (u.name || u.username || u.email)) || String((u && u.id) || 'unknown');

function stripPrivate(job) {
  if (!job) return job;
  const { script_content, stdin_data, secrets_enc, ...rest } = job;
  return rest;
}

// Safely unpack a job's tar.gz into <destDir>/<job_id>/, returning the file
// manifest. Rejects traversal/absolute paths, non-regular members, and caps
// count/total size. Bad entries are skipped, never fatal.
function extractTarGz(buf, destDir, { maxFiles = 200, maxTotal = ARTIFACT_MAX_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const extract = tar.extract();
    const files = [];
    let total = 0;
    extract.on('entry', (header, stream, next) => {
      const raw = String(header.name || '');
      const name = raw.replace(/^\.?\/+/, '').replace(/\\/g, '/');
      const okName = name && !name.split('/').includes('..') && !path.isAbsolute(name);
      if (header.type !== 'file' || !okName || files.length >= maxFiles ||
          (header.size || 0) > maxTotal) {
        stream.resume(); stream.on('end', next); return;
      }
      const target = path.resolve(destDir, name);
      if (!target.startsWith(destDir + path.sep)) { stream.resume(); stream.on('end', next); return; }
      // Aggregate cap: a small archive may not unpack into a disk-filling bomb
      // (200 members x 50 MB each would otherwise be 10 GB).
      if (total + (header.size || 0) > maxTotal) { stream.resume(); stream.on('end', next); return; }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const ws = fs.createWriteStream(target);
      stream.pipe(ws);
      ws.on('finish', () => {
        total += header.size || 0;
        files.push({ name, size: header.size || 0 });
        next();
      });
      ws.on('error', () => { stream.resume(); stream.on('end', next); });
    });
    extract.on('finish', () => resolve(files));
    extract.on('error', reject);
    Readable.from([buf]).pipe(zlib.createGunzip()).pipe(extract);
  });
}

// ── submit ──────────────────────────────────────────────────────────────
router.post('/submit', requireAuth, asyncHandler(async (req, res) => {
  const { script_id, script_name, script_content, language = 'python',
          stdin_data, priority = 0, timeout_seconds = 30, secrets, interactive,
          node } = req.body;

  const vcheck = secretsLib.validateSecrets(secrets);
  if (!vcheck.ok) return res.status(400).json({ error: vcheck.error });

  let name = script_name, code = script_content, lang = (language || 'python').toLowerCase();
  let safetyNote = null;

  if (script_id) {
    const r = await query('SELECT id, name, code, language, ai_study_status FROM scripts WHERE id = $1', [script_id]);
    const s = r.rows[0];
    if (!s) return res.status(404).json({ error: `script ${script_id} not found` });
    if (s.ai_study_status !== 'approved') {
      return res.status(403).json({
        error: `script ${script_id} is '${s.ai_study_status || 'pending'}', not 'approved' — only AI-approved scripts may run on volunteer machines`,
        ai_study_status: s.ai_study_status
      });
    }
    name = s.name; code = s.code; lang = (s.language || 'python').toLowerCase();
  } else {
    if (!name || !code) {
      return res.status(400).json({ error: 'script_id, or script_name + script_content, required' });
    }
    if (!JOB_LANGS.includes(lang)) {
      return res.status(400).json({ error: `unsupported language '${lang}' — one of: ${JOB_LANGS.join(', ')}` });
    }
    if (code.length > MAX_CODE) {
      return res.status(400).json({ error: `code too long (${code.length} > ${MAX_CODE})` });
    }
    const verdict = safetyCheck(code, lang);
    if (!verdict.safe) {
      return res.status(422).json({
        error: 'inline code rejected by safety scan — submit it to the scripts library for full AI review instead',
        issues: verdict.issues.slice(0, 10)
      });
    }
    safetyNote = 'safetyCheck:clear';
  }

  // Quorum gate (BLNQ_REQUIRE_QUORUM=1): dispatch to volunteer machines only
  // when enough DISTINCT validators have signed this exact source as safe.
  // Off by default so the network is not fail-closed before enough validators
  // exist to reach the threshold — flip the env var to enforce.
  if (trust.REQUIRE_QUORUM) {
    const subject = sha256Hex(Buffer.from(code || '', 'utf8'));
    const q = await trust.quorumFor(subject);
    if (!q.runnable) {
      return res.status(403).json({
        error: `quorum not met: ${q.approvals}/${q.required} distinct validators signed this source`,
        code: 'QUORUM_NOT_MET',
        quorum: q,
        hint: 'run `blnq review <file>` to collect validator signatures',
      });
    }
  }

  const jobId = `job_${crypto.randomBytes(6).toString('hex')}`;
  // Targeted run (blnq jobs submit --node yalla): resolve to a REGISTERED
  // active node before charging — an unknown name must fail here, not sit
  // queued forever waiting for a worker that does not exist. Case-insensitive
  // match, canonical hostname stored (claim compares against worker's own).
  let targetWorker = null;
  if (node) {
    const wanted = String(node).trim().toLowerCase();
    if (!/^[a-z0-9._-]{1,160}$/.test(wanted)) {
      return res.status(400).json({ error: `invalid node name ${JSON.stringify(node)}` });
    }
    const wq = await query(
      `SELECT hostname FROM workers WHERE LOWER(hostname) = $1 AND is_active = true LIMIT 1`,
      [wanted]);
    if (!wq.rows[0]) {
      return res.status(404).json({
        error: `unknown active node '${wanted}' — see \`blnq nodes\` for names`,
        code: 'UNKNOWN_TARGET',
      });
    }
    targetWorker = wq.rows[0].hostname;
  }
  // Charge BEFORE the insert, keyed by the job id: the ledger row names the job it
  // paid for, refunds can find it, and a retried submit cannot charge twice.
  const charged = await credits.chargeUser(req.user.id, credits.JOB_COST, 'job-submit',
                                           { refType: 'job', refId: jobId,
                                             idempotencyKey: `job:${jobId}` });
  if (!charged.ok) return res.status(charged.code || 402).json({ error: charged.error, credits: charged.credits });
  const result = await query(`
    INSERT INTO jobs (job_id, username, user_id, script_name, script_content, stdin_data, priority,
                      timeout_seconds, status, language, script_id, secrets_enc, interactive,
                      target_worker)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10, $11, $12, $13)
    RETURNING *
  `, [jobId, userName(req.user), req.user.id, name, code, stdin_data || null, priority,
      Math.max(1, Math.min(parseInt(timeout_seconds) || 30, 300)), lang, script_id || null,
      secretsLib.encrypt(vcheck.value), !!interactive, targetWorker]);

  try {
    const workers = await query(`
      SELECT worker_id, hostname, languages, capabilities FROM workers
      WHERE is_active = true AND NOW() - last_seen < INTERVAL '5 minutes'
        AND 'exec-jobs-v1' = ANY(COALESCE(capabilities, '{}'))
      ORDER BY last_seen DESC LIMIT 25
    `);
    let nudged = 0;
    for (const w of workers.rows) {
      // Targeted job (--node yalla): ONLY that hostname is nudged — every
      // other worker must not even learn it exists (targeted means targeted).
      if (targetWorker && String(w.hostname || '').toLowerCase() !== String(targetWorker).toLowerCase()) {
        continue;
      }
      const langs = (w.languages && w.languages.length) ? w.languages : ['python'];
      if (!langs.includes(lang)) continue;
      // Sandbox gating: an updated node advertises a sandbox-* tier tag.
      // No tag = legacy client (pre-tier) → nudge anyway so the fleet keeps
      // working until every node updates; a WEAK tag (rlimit) = the node has
      // no jail and refuses foreign code itself → don't waste the nudge.
      // Operator escape hatch for knowingly-weak nodes: BLNQ_ALLOW_WEAK_SANDBOX=1.
      //
      // sandbox-bwrap-v2 = the bwrap jail also isolates the FILESYSTEM.
      // Audit 2026-11-19: v1's `--ro-bind / /` gave job code the whole home
      // directory at the agent's own uid (auth.json, worker key — no network
      // needed, stdout returns to the submitter). v1-only nodes keep passing
      // while the fleet rolls out; flip BLNQ_REQUIRE_FS_JAIL=1 to stop
      // nudging them foreign jobs once every node has updated.
      // (docker tier always had FS isolation — read-only rootfs + /job only.)
      const caps = w.capabilities || [];
      const hasTier = caps.some(c => String(c).startsWith('sandbox-'));
      const fsJailed = caps.includes('sandbox-bwrap-v2') || caps.includes('sandbox-docker-v1');
      const bwrapish = caps.some(c => String(c).startsWith('sandbox-bwrap'));
      const strong = caps.includes('sandbox-docker-v1') || caps.includes('sandbox-bwrap-v1')
        || caps.includes('sandbox-bwrap-v2');
      if (hasTier && !strong && process.env.BLNQ_ALLOW_WEAK_SANDBOX !== '1') continue;
      if (process.env.BLNQ_REQUIRE_FS_JAIL === '1' && hasTier && bwrapish && !fsJailed) continue;
      inbox.enqueue(w.worker_id, { type: 'job_available', payload: { job_id: jobId, language: lang } });
      nudged++;
    }
    if (!nudged) {
      safetyNote = (safetyNote || '') + (targetWorker
        ? ` | queued for target node '${targetWorker}' — it must be online, `
          + `volunteering and support ${lang} to claim`
        : ` | queued: no online volunteer supports ${lang}`);
    }
  } catch (e) {
    console.error('jobs/submit inbox nudge failed:', e.message);
  }

  res.status(201).json({ job: stripPrivate(result.rows[0]), safety: safetyNote,
                         secrets_stored: !!vcheck.value, credits_left: charged.credits });
}));

// ── claim (signed workers only) ─────────────────────────────────────────
router.post('/claim', requireWorkerSignature('worker_id'), asyncHandler(async (req, res) => {
  const { worker_id, max_claims = 1 } = req.body;
  const worker = req.worker;

  if ((worker.reputation || 0) < MIN_REPUTATION) {
    return res.status(403).json({ error: `worker reputation ${worker.reputation} below floor ${MIN_REPUTATION}` });
  }
  const recent = await query(
    `SELECT COUNT(*)::int AS c FROM jobs WHERE claimed_by = $1 AND claimed_at > NOW() - INTERVAL '1 hour'`,
    [worker_id]);
  if (recent.rows[0].c >= CLAIMS_PER_HOUR) {
    return res.status(429).json({ error: `hourly claim quota (${CLAIMS_PER_HOUR}) reached` });
  }

  const langs = (req.body.langs && req.body.langs.length ? req.body.langs : worker.languages) || [];
  const effLangs = langs.length ? langs : ['python'];

  const slotsAvailable = Math.max(0, worker.max_parallel - worker.current_load);
  const claimsToMake = Math.min(Math.max(1, parseInt(max_claims) || 1), slotsAvailable);
  if (claimsToMake === 0) return res.json({ job: null, message: 'Worker at max capacity' });

  const claimedJobs = [];
  for (let i = 0; i < claimsToMake; i++) {
    const result = await query(`
      UPDATE jobs
      SET claimed_by = $1, claimed_at = NOW(), status = 'claimed'
      WHERE id = (
        SELECT id FROM jobs
        WHERE status = 'pending' AND language = ANY($2)
          AND (target_worker IS NULL OR LOWER(target_worker) = LOWER($3))
        ORDER BY priority DESC, created_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING *
    `, [worker_id, effLangs, worker.hostname || null]);
    if (result.rows.length === 0) break;
    claimedJobs.push(result.rows[0]);
  }

  if (claimedJobs.length > 0) {
    await query(`UPDATE workers SET current_load = LEAST(max_parallel, current_load + $2) WHERE worker_id = $1`,
                [worker_id, claimedJobs.length]);
  }

  // secrets are decrypted ONLY here, for a verified signed worker over the claim channel
  const deliver = job => {
    if (!job) return job;
    const j = { ...job };
    const sec = secretsLib.decrypt(j.secrets_enc);
    delete j.secrets_enc;
    if (sec) j.secrets = sec;
    return j;
  };

  res.json({ job: deliver(claimedJobs[0]) || null, jobs: claimedJobs.map(deliver),
             claimed: claimedJobs.length });
}));

// ── public reads (metadata + output only) ───────────────────────────────
router.get('/list', asyncHandler(async (req, res) => {
  const { status, username, limit = 50, offset = 0 } = req.query;

  let sql = `SELECT job_id, username, script_name, language, script_id, priority,
             timeout_seconds, status, claimed_by, target_worker, created_at, claimed_at, started_at,
             finished_at, exit_code, duration_ms, heartbeat_at, interactive,
             output_error, COALESCE(artifact_bytes, 0) AS artifact_bytes
             FROM jobs WHERE 1=1`;
  const params = [];
  let paramCount = 0;

  if (status && status !== 'all') { paramCount++; sql += ` AND status = $${paramCount}`; params.push(status); }
  if (username) { paramCount++; sql += ` AND username = $${paramCount}`; params.push(username); }
  sql += ' ORDER BY created_at DESC';
  paramCount++; sql += ` LIMIT $${paramCount}`; params.push(Math.min(parseInt(limit) || 50, 200));
  paramCount++; sql += ` OFFSET $${paramCount}`; params.push(parseInt(offset) || 0);

  const result = await query(sql, params);
  const countSql = sql.slice(sql.indexOf('FROM jobs'), sql.indexOf(' ORDER BY'));
  const countResult = await query(
    `SELECT COUNT(*) ${countSql}`, params.slice(0, paramCount - 2));

  res.json({
    jobs: result.rows,
    total: parseInt(countResult.rows[0].count),
    limit: parseInt(params[params.length - 2]),
    offset: parseInt(params[params.length - 1])
  });
}));

router.get('/running', asyncHandler(async (req, res) => {
  const result = await query(`
    SELECT j.job_id, j.username, j.script_name, j.language, j.status,
           j.claimed_by, j.started_at, j.timeout_seconds,
           w.hostname AS worker_hostname, w.platform AS worker_platform
    FROM jobs j LEFT JOIN workers w ON j.claimed_by = w.worker_id
    WHERE j.status IN ('claimed','running')
    ORDER BY j.started_at NULLS LAST, j.claimed_at DESC
  `);
  res.json({ jobs: result.rows, count: result.rows.length });
}));

router.get('/:jobId', asyncHandler(async (req, res) => {
  const result = await query('SELECT * FROM jobs WHERE job_id = $1', [req.params.jobId]);
  if (result.rows.length === 0) return res.status(404).json({ error: 'Job not found' });
  res.json({ job: stripPrivate(result.rows[0]) });
}));

router.get('/:jobId/artifacts', asyncHandler(async (req, res) => {
  const result = await query('SELECT artifacts, artifact_bytes FROM jobs WHERE job_id = $1', [req.params.jobId]);
  if (result.rows.length === 0) return res.status(404).json({ error: 'Job not found' });
  res.json({ artifacts: result.rows[0].artifacts || [], artifact_bytes: result.rows[0].artifact_bytes || 0 });
}));

// ── SSE live output ──────────────────────────────────────────────────────
router.get('/:jobId/stream', asyncHandler(async (req, res) => {
  const jobId = req.params.jobId;
  const r = await query(`SELECT status, exit_code FROM jobs WHERE job_id = $1`, [jobId]);
  if (r.rows.length === 0) return res.status(404).json({ error: 'Job not found' });

  const doneStatuses = ['success', 'failed', 'timeout', 'cancelled'];
  sseStream(req, res, 'job', jobId, async write => {
    const hist = await query(`SELECT line_text FROM job_output WHERE job_id = $1 ORDER BY line_number ASC`, [jobId]);
    if (hist.rows.length) write({ type: 'output', text: hist.rows.map(h => h.line_text).join('') });
    const cur = (await query('SELECT status, exit_code, output_error FROM jobs WHERE job_id = $1', [jobId])).rows[0];
    write({ type: 'status', status: cur.status, exit_code: cur.exit_code, error: cur.output_error });
    if (doneStatuses.includes(cur.status)) {
      write({ type: 'complete', status: cur.status, exit_code: cur.exit_code });
      return { final: true };
    }
  });
}));

// ── lifecycle: only the signed worker holding the claim ─────────────────
const requireOwner = handler => [requireWorkerSignature('worker_id'), asyncHandler(async (req, res) => {
  const r = await query('SELECT claimed_by, status FROM jobs WHERE job_id = $1', [req.params.jobId]);
  const job = r.rows[0];
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (job.claimed_by !== req.worker.worker_id)
    return res.status(403).json({ error: 'not the worker holding this claim' });
  handler(req, res, job);
})];

router.post('/:jobId/start', requireOwner(async (req, res, job) => {
  await query(`UPDATE jobs SET status = 'running', started_at = NOW(), heartbeat_at = NOW()
               WHERE job_id = $1 AND status IN ('claimed', 'running')`, [req.params.jobId]);
  emit('job', req.params.jobId, { type: 'status', status: 'running' });
  res.json({ ok: true });
}));

router.post('/:jobId/heartbeat', requireOwner(async (req, res, job) => {
  await query(`UPDATE jobs SET heartbeat_at = NOW() WHERE job_id = $1 AND status = 'running'`, [req.params.jobId]);
  res.json({ ok: true });
}));

router.post('/:jobId/output', requireOwner(async (req, res, job) => {
  if (job.status === 'cancelled') return res.status(409).json({ error: 'job cancelled' });
  const { line, line_number } = req.body;
  if (line === undefined) return res.status(400).json({ error: 'line required' });
  const text = String(line).slice(0, 200000);
  await query(`
    INSERT INTO job_output (job_id, line_number, line_text)
    VALUES ($1, $2, $3)
  `, [req.params.jobId, line_number || 0, text]);
  emit('job', req.params.jobId, { type: 'output', text });
  res.json({ ok: true });
}));

router.get('/:jobId/output', asyncHandler(async (req, res) => {
  const result = await query(`
    SELECT line_number, line_text FROM job_output
    WHERE job_id = $1
    ORDER BY line_number ASC
  `, [req.params.jobId]);
  res.json({ output: result.rows.map(r => r.line_text).join('') });
}));

router.post('/:jobId/complete', requireOwner(async (req, res, job) => {
  const { status, output, exit_code, duration_ms, error } = req.body;
  const validStatuses = ['success', 'failed', 'timeout', 'cancelled'];
  const jobStatus = validStatuses.includes(status) ? status : 'failed';

  // Only a job that is still claimed/running may complete, and only once: the
  // conditional UPDATE is the guard that stops a replayed /complete from paying
  // the worker twice or moving its reputation twice.
  const done = await query(`
    UPDATE jobs SET status = $2, finished_at = NOW(), output_text = $3,
                    output_error = $4, exit_code = $5, duration_ms = $6
    WHERE job_id = $1 AND status IN ('claimed', 'running')
    RETURNING job_id
  `, [req.params.jobId, jobStatus,
      output ? String(output).slice(0, 1_000_000) : null,
      error ? String(error).slice(0, 20000) : null,
      exit_code ?? null, duration_ms || null]);

  if (done.rows.length === 0) {
    return res.status(409).json({ error: 'job already completed', ok: false });
  }

  // reputation: successes +1, timeouts/real failures -1, benign skips (missing
  // toolchain — the hub routed it here because languages[] lied) don't count.
  const toolchainSkip = jobStatus === 'failed' && /toolchain not installed/i.test(String(error || ''));
  if (!toolchainSkip && job.claimed_by) {
    const dSuccess = jobStatus === 'success' ? 1 : 0;
    const dFail    = jobStatus === 'success' ? 0 : 1;
    const dRep     = jobStatus === 'success' ? 1 : -1;
    await query(`
      UPDATE workers SET success_count = success_count + $2,
                         fail_count = fail_count + $3,
                         reputation = reputation + $4,
                         current_load = GREATEST(0, current_load - 1)
      WHERE worker_id = $1
    `, [job.claimed_by, dSuccess, dFail, dRep]);
  } else if (job.claimed_by) {
    await query(`UPDATE workers SET current_load = GREATEST(0, current_load - 1) WHERE worker_id = $1`,
                [job.claimed_by]);
  }

  // earn-while-you-volunteer: a linked account gets credits for real successes
  let earned = 0;
  if (jobStatus === 'success' && req.worker && req.worker.user_id) {
    try {
      earned = await credits.earnCredits(req.worker, undefined, undefined,
                                         { refId: req.params.jobId });
    } catch (e) { console.error('[jobs] earn failed:', e.message); }
  }

  emit('job', req.params.jobId, { type: 'complete', status: jobStatus, exit_code: exit_code ?? null });
  stdinChan.close(req.params.jobId);
  res.json({ ok: true, earned });
}));

// ── interactive stdin (typed terminal input) ───────────────────────────
// Owner types into a running job → chunk buffered; worker drains it into the child.
router.post('/:jobId/stdin', requireAuth, asyncHandler(async (req, res) => {
  const r = await query('SELECT username, user_id, status FROM jobs WHERE job_id = $1', [req.params.jobId]);
  const job = r.rows[0];
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (!isOwner(job, req.user))
    return res.status(403).json({ error: 'only the job owner can send input' });
  if (['success', 'failed', 'timeout', 'cancelled'].includes(job.status))
    return res.status(409).json({ error: 'job already finished' });
  const { data, eof } = req.body || {};
  if (!data && !eof) return res.status(400).json({ error: 'data or eof required' });
  const okPush = stdinChan.push(req.params.jobId, { data: String(data || '').slice(0, 65536), eof: !!eof });
  res.json({ ok: okPush });
}));

// Worker long-polls for typed input while the job runs.
router.get('/:jobId/stdin', requireOwner(async (req, res, job) => {
  const wait = Math.min(parseInt(req.query.wait) || 3000, 15000);
  const result = await stdinChan.waitFor(req.params.jobId, wait);
  res.json(result);
}));

// ── artifacts: worker uploads the job dir tar.gz (raw body) ─────────────
// NOTE order: the raw parser MUST run before signature verification so the
// HMAC covers the exact gzip bytes; worker_id arrives via X-Worker-Id header.
router.post('/:jobId/artifact',
  express.raw({ type: ['application/gzip', 'application/octet-stream'], limit: `${ARTIFACT_MAX_BYTES + 1024}b` }),
  requireWorkerSignature('worker_id'),
  asyncHandler(async (req, res) => {
    const buf = req.body; // RawBodyParser gives Buffer
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return res.status(400).json({ error: 'empty artifact body (send raw tar.gz bytes)' });
    }
    if (buf.length > ARTIFACT_MAX_BYTES) {
      return res.status(413).json({ error: `artifact too large (${buf.length} > ${ARTIFACT_MAX_BYTES})` });
    }
    const r = await query('SELECT claimed_by FROM jobs WHERE job_id = $1', [req.params.jobId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Job not found' });
    if (r.rows[0].claimed_by !== req.worker.worker_id) {
      return res.status(403).json({ error: 'not the worker holding this claim' });
    }
    const file = path.join(ARTIFACT_DIR, `${req.params.jobId}.tar.gz`);
    await fs.promises.writeFile(file, buf);
    // unpack per-file so the UI/CLI can grab one member without the whole blob
    const destDir = path.join(ARTIFACT_DIR, req.params.jobId);
    let files = [];
    try {
      await fs.promises.rm(destDir, { recursive: true, force: true });
      await fs.promises.mkdir(destDir, { recursive: true });
      files = await extractTarGz(buf, destDir);
    } catch (e) {
      console.warn(`[artifacts] ${req.params.jobId}: unpack failed (${e.message}) — archive only`);
    }
    const manifest = files.map(f => ({
      name: f.name, size: f.size,
      url: `/api/jobs/${req.params.jobId}/artifact/${f.name.split('/').map(encodeURIComponent).join('/')}`
    }));
    manifest.push({
      name: 'files.tar.gz', size: buf.length, archive: true,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      url: `/api/jobs/${req.params.jobId}/artifact`
    });
    await query(`UPDATE jobs SET artifacts = $2, artifact_bytes = $3 WHERE job_id = $1`,
                [req.params.jobId, JSON.stringify(manifest), buf.length]);
    emit('job', req.params.jobId, { type: 'artifact', size: buf.length, files: files.length });
    res.json({ ok: true, size: buf.length, files: files.length });
  }));

// Ownership is the immutable user id. (It used to be the display name, which is
// neither unique nor immutable: anyone could register the same name and then
// cancel, type into, or download the artifacts of somebody else's job.)
function isOwner(job, user) {
  return !!(job && user && job.user_id && job.user_id === user.id);
}

// owner check shared by archive + member downloads
async function artifactOwnerOk(req, res) {
  const r = await query('SELECT job_id, username, user_id FROM jobs WHERE job_id = $1', [req.params.jobId]);
  const job = r.rows[0];
  if (!job) { res.status(404).json({ error: 'Job not found' }); return null; }
  if (!isOwner(job, req.user)) {
    res.status(403).json({ error: 'only the job owner can download artifacts' }); return null;
  }
  return job;
}

// download the whole archive — job owner's session only
router.get('/:jobId/artifact', requireAuth, asyncHandler(async (req, res) => {
  if (!await artifactOwnerOk(req, res)) return;
  const file = path.join(ARTIFACT_DIR, `${req.params.jobId}.tar.gz`);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'no artifacts for this job' });
  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Content-Disposition', `attachment; filename="${req.params.jobId}-artifacts.tar.gz"`);
  fs.createReadStream(file).pipe(res);
}));

// download a single member (path-traversal-proofed on both sides)
router.get('/:jobId/artifact/:relpath+', requireAuth, asyncHandler(async (req, res) => {
  if (!await artifactOwnerOk(req, res)) return;
  const rel = String(req.params.relpath || '');
  const parts = rel.split('/');
  if (!rel || parts.includes('..') || parts.includes('') || path.isAbsolute(rel)) {
    return res.status(400).json({ error: 'bad artifact path' });
  }
  const root = path.join(ARTIFACT_DIR, req.params.jobId);
  const target = path.resolve(root, rel);
  if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) {
    return res.status(404).json({ error: 'artifact member not found' });
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${path.basename(rel).replace(/[^\w.\-]/g, '_')}"`);
  fs.createReadStream(target).pipe(res);
}));

router.post('/:jobId/cancel', requireAuth, asyncHandler(async (req, res) => {
  const r = await query('SELECT claimed_by, username, user_id, status FROM jobs WHERE job_id = $1',
                        [req.params.jobId]);
  const job = r.rows[0];
  if (!job) return res.status(404).json({ error: 'Job not found' });
  if (!isOwner(job, req.user))
    return res.status(403).json({ error: 'only the job owner can cancel' });

  // Conditional update: a concurrent cancel/complete cannot both win.
  const upd = await query(`UPDATE jobs SET status = 'cancelled', finished_at = NOW()
               WHERE job_id = $1 AND status IN ('pending', 'claimed', 'running')
               RETURNING job_id`, [req.params.jobId]);
  if (upd.rows.length === 0) {
    return res.status(409).json({ error: 'job already finished' });
  }
  // Cancelled work is not delivered, so give the submitter their credits back.
  if (job.user_id) {
    await credits.refundUser(job.user_id, credits.JOB_COST, { refType: 'job', refId: req.params.jobId })
      .catch(() => {});
  }
  if (job.claimed_by && ['claimed', 'running'].includes(job.status)) {
    await query(`UPDATE workers SET current_load = GREATEST(0, current_load - 1) WHERE worker_id = $1`,
                [job.claimed_by]);
    inbox.enqueue(job.claimed_by, { type: 'job_cancel', payload: { job_id: req.params.jobId } });
  }
  emit('job', req.params.jobId, { type: 'complete', status: 'cancelled', exit_code: null });
  res.json({ ok: true });
}));

module.exports = { router };
