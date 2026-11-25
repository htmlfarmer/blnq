// api/routes/attest.js — HTTP surface for the trust layer.
//
// The verification logic lives in lib/trust.js and lib/attest.js so it can be
// reused by jobs.js and by the leaderboard without going through HTTP.

const crypto = require('crypto');
const express = require('express');
const { asyncHandler, ApiError, query } = require('../lib/config');
const attest = require('../lib/attest');
const trust = require('../lib/trust');

const router = express.Router();

function sameSecret(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function requireAdmin(req, _res, next) {
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!process.env.BLNQ_ADMIN_TOKEN || !sameSecret(bearer, process.env.BLNQ_ADMIN_TOKEN)) {
    return next(new ApiError(403, 'admin token required'));
  }
  next();
}

// Publish a public key. principal_id is derived FROM the key, so registration is
// self-certifying: you cannot claim an id without holding the matching key.
//
// WHICH ROLES MAY BE SELF-SERVED, AND WHY:
//
//   requester / runner — open. These are just "a machine that talks to us" and
//     "a machine that runs jobs". They carry no authority: nothing is trusted
//     because a runner said so. The CLI must be able to mint one on first run
//     with no account, or P2P never starts.
//
//   validator / hub — REQUIRES A SIGNED-IN HUMAN. A validator's word IS the
//     safety gate: quorumFor() counts distinct active validators, run.js fails
//     closed on a single objection and skips the AI review entirely once
//     quorum says safe. So a validator is not an identity, it is a vote.
//
//     This endpoint was open to the internet, and that was a full bypass —
//     measured, not theorised:
//       · two unauthenticated POSTs minted two validators,
//       · each signed a source.review "safe" over arbitrary bytes,
//       · quorumFor returned {approvals:2, required:2, runnable:true},
//       · run.js would then skip the AI safety review for those bytes.
//     One further mint signed "unsafe" and made that subject permanently
//     unrunnable — a one-request denial of service on any public script.
//
//     The hub's own validators never used this path: they are derived from
//     hubSeed() and registered server-side by trustScan. Closing it to them
//     costs nothing, and it is the only path an attacker had.
//
//     Requiring req.user makes a validator vote attributable to an account
//     rather than to a fresh keypair, which is the minimum needed for a vote
//     to mean anything.
router.post('/principal', asyncHandler(async (req, res) => {
  const { public_key, role, name, source, p2p_public_key } = req.body || {};
  if (!public_key || !role) throw new ApiError(400, 'public_key and role required');
  if (!['requester', 'validator', 'runner', 'hub'].includes(role)) {
    throw new ApiError(400, 'role must be requester|validator|runner|hub');
  }
  if ((role === 'validator' || role === 'hub') && !req.user) {
    throw new ApiError(401, 'validator and hub roles require a signed-in account — '
      + 'a validator vote gates execution for everyone');
  }
  let raw;
  try { raw = Buffer.from(String(public_key), 'base64'); } catch { raw = null; }
  if (!raw || raw.length !== 32) throw new ApiError(400, 'public_key must decode to 32 bytes');

  const principalId = attest.principalIdFromRaw(raw);
  // A current `hivv_` principal is self-certifying. Legacy `pri_` principals
  // remain readable for historical verification but are never issued anew.
  // Registration therefore derives the current ID from the supplied key.

  // ONE ACCOUNT, ONE VOTE. Requiring a login stops anonymous minting, but an
  // attacker who can make N accounts would otherwise hold N votes — which is
  // the same bypass wearing a costume. A second validator principal for the
  // same user is refused, so the cost of a vote is a real account.
  if (role === 'validator' && req.user) {
    const dup = await query(
      `SELECT principal_id FROM principals
        WHERE role = 'validator' AND is_active = TRUE AND user_id = $1
          AND principal_id <> $2`,
      [req.user.id, principalId]);
    if (dup.rows.length > 0) {
      throw new ApiError(409, 'this account already holds an active validator — '
        + `one vote per account (${dup.rows[0].principal_id})`);
    }
  }

  // Optional X25519 key for the P2P relay. Validated hard: a malformed value
  // here would make this peer permanently undecryptable-to, and the failure
  // would only surface much later as a message that silently will not decrypt.
  let p2pKey = null;
  if (p2p_public_key) {
    let p2pRaw;
    try { p2pRaw = Buffer.from(String(p2p_public_key), 'base64'); } catch { p2pRaw = null; }
    if (!p2pRaw || p2pRaw.length !== 32) {
      throw new ApiError(400, 'p2p_public_key must decode to 32 bytes');
    }
    p2pKey = p2pRaw.toString('base64');
  }

  try {
    await trust.upsertPrincipal({
      principalId,
      publicKey: raw.toString('base64'),
      p2pPublicKey: p2pKey,
      role,
      name,
      source,
      userId: (req.user && req.user.id) || null,
    });
  } catch (e) {
    // The table also carries UNIQUE (public_key) WHERE is_active — a second
    // unique index that ON CONFLICT (principal_id) cannot catch. This fired
    // whenever the SAME key was re-registered under a different historical id
    // (legacy pri_ rows, pre-hivv nodes): `blnq speed` then died with
    // "principal registration failed: http 409" forever. Holding the private
    // key IS the proof of identity, so re-registration of the same key is
    // idempotent — return the existing principal. A key bound to ANOTHER
    // signed-in account still gets a real 409.
    if (e && e.code === '23505') {
      const dupKey = await query(
        `SELECT principal_id, role, name, source, p2p_public_key, user_id, created_at
           FROM principals WHERE public_key = $1 AND is_active = TRUE LIMIT 1`,
        [raw.toString('base64')]);
      const row = dupKey.rows[0];
      if (row && req.user && row.user_id && row.user_id !== req.user.id) {
        throw new ApiError(409, 'this key is already registered to another account');
      }
      if (row) {
        return res.status(200).json({
          data: {
            principal_id: row.principal_id,
            role: row.role,
            name: row.name,
            source: row.source,
            p2p_enabled: !!row.p2p_public_key,
            created_at: row.created_at,
            existing: true,
          },
          meta: { version: 'v1', timestamp: new Date().toISOString() },
        });
      }
    }
    throw e;   // anything else → the shared handler (409/400/500 as before)
  }
  const row = await trust.getPrincipal(principalId);
  res.status(201).json({
    data: {
      principal_id: row.principal_id,
      role: row.role,
      name: row.name,
      source: row.source,
      p2p_enabled: !!row.p2p_public_key,
      created_at: row.created_at,
    },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

// Submit a signed attestation.
router.post('/', asyncHandler(async (req, res) => {
  const { envelope, signature, script_id, run_id } = req.body || {};
  const saved = await trust.submitAttestation({
    envelope, signature, scriptId: script_id, runId: run_id,
  });
  res.status(201).json({
    data: {
      attestation_id: saved.attestation_id,
      created_at: saved.created_at,
      kind: envelope.kind,
      subject: envelope.subject,
      issuer: envelope.issuer,
      // Present only for run.record — the metered compute + payout it booked.
      ledger: saved.ledger || null,
      quorum: await trust.quorumFor(envelope.subject),
    },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

// Stateless verify — check an envelope without storing it. This is what an
// auditor or another site calls before trusting a claim.
router.post('/verify', asyncHandler(async (req, res) => {
  const { envelope, signature, public_key } = req.body || {};
  if (!envelope || !signature) throw new ApiError(400, 'envelope and signature required');
  if (public_key) {
    let raw;
    try { raw = Buffer.from(String(public_key), 'base64'); } catch { raw = null; }
    if (!raw || raw.length !== 32) throw new ApiError(400, 'public_key must decode to 32 bytes');
    const check = attest.verifyEnvelope(envelope, signature, raw);
    return res.json({ data: { valid: check.ok, problems: check.problems } });
  }
  const principal = await trust.getPrincipal(envelope.issuer);
  if (!principal) return res.json({ data: { valid: false, problems: ['unknown issuer'] } });
  const check = attest.verifyEnvelope(envelope, signature, principal.public_key);
  res.json({
    data: {
      valid: check.ok,
      problems: check.problems,
      fresh: attest.checkFreshness(envelope, { windowS: trust.FRESHNESS_S }),
      issuer: {
        principal_id: principal.principal_id,
        role: principal.role,
        name: principal.name,
        source: principal.source,
      },
    },
  });
}));

// Hub-held validator identities, published so anyone can pre-check a verdict
// signature before it is ever submitted.
router.get('/validators', asyncHandler(async (_req, res) => {
  const r = await require('../lib/config').query(
    `SELECT principal_id, name, source, role, is_active, created_at, replaced_by
       FROM principals WHERE role = 'validator' ORDER BY name`
  );
  res.json({
    data: {
      validators: r.rows.map((v) => ({
        ...v,
        key_state: v.is_active ? (v.replaced_by ? 'active-successor' : 'active')
          : (v.replaced_by ? 'replaced' : 'suspended'),
      })),
      threshold: trust.SIGN_THRESHOLD,
      require_quorum: trust.REQUIRE_QUORUM,
    },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

// Leaderboard of contribution — who ran work, who validated it, what it earned.
// Everything shown here is derived from signed run.record / source.review rows,
// so the ranking cannot be inflated without producing a signature that fails
// verification.
router.get('/leaderboard/compute', asyncHandler(async (req, res) => {
  const cfg = require('../lib/config');
  const sort = String(req.query.sort || 'lyrz');
  const allowed = {
    lyrz: 'lyrz_earned DESC, cpu_seconds DESC',
    cpu: 'cpu_seconds DESC',
    runs: 'runs DESC',
    attestations: 'attestations DESC',
    help: 'help_score DESC',
    // "runs mostly signed code": ratio first, so a node running 5/5 signed beats
    // one running 500 unsigned; volume only breaks the tie.
    safe: 'safety_ratio DESC NULLS LAST, safe_scripts DESC, lyrz_earned DESC',
  };
  const orderBy = allowed[sort] || allowed.lyrz;
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);

  const r = await cfg.query(
    `WITH run AS (
        SELECT principal_id,
               COUNT(*)::int AS runs,
               SUM(cpu_ms)::bigint AS cpu_ms,
               SUM(gpu_ms)::bigint AS gpu_ms,
               SUM(duration_ms)::bigint AS duration_ms,
               SUM(lyrz_delta)::numeric AS lyrz_earned,
               MAX(created_at) AS last_run
          FROM compute_ledger GROUP BY principal_id
      ), sig AS (
        SELECT issuer AS principal_id,
               COUNT(*)::int AS attestations,
               COUNT(*) FILTER (WHERE body->>'verdict' = 'safe')::int AS approvals,
               COUNT(DISTINCT subject)::int AS distinct_subjects,
               MAX(created_at) AS last_attestation
          FROM attestations GROUP BY issuer
      ), sigs AS (
        -- Quorum-qualified subjects: >= THRESHOLD distinct active validators, all
        -- of them saying "safe". One validator's signature is NOT "safe".
        SELECT a.subject
          FROM attestations a
          JOIN principals p ON p.principal_id = a.issuer
         WHERE a.kind = 'source.review'
           AND p.role = 'validator'
           AND p.is_active = TRUE
           AND a.body->>'verdict' = 'safe'
         GROUP BY a.subject
        HAVING COUNT(DISTINCT a.issuer) >= $2
      ), safe AS (
        SELECT cl.principal_id,
               COUNT(DISTINCT cl.source_subject)::int AS safe_scripts
          FROM compute_ledger cl
          JOIN sigs ON sigs.subject = cl.source_subject
         GROUP BY cl.principal_id
      ), scr AS (
        SELECT cl.principal_id,
               COUNT(DISTINCT cl.source_subject)::int AS distinct_scripts
          FROM compute_ledger cl
         WHERE cl.source_subject IS NOT NULL
         GROUP BY cl.principal_id
      ), agg AS (
        SELECT p.principal_id, p.role, p.name, p.source, p.is_active,
               COALESCE(r.runs, 0) AS runs,
               COALESCE(r.cpu_ms, 0) / 1000.0 AS cpu_seconds,
               COALESCE(r.gpu_ms, 0) / 1000.0 AS gpu_seconds,
               COALESCE(r.duration_ms, 0) / 1000.0 AS wall_seconds,
               COALESCE(r.lyrz_earned, 0) AS lyrz_earned,
               COALESCE(s.attestations, 0) AS attestations,
               COALESCE(s.approvals, 0) AS approvals,
               COALESCE(s.distinct_subjects, 0) AS distinct_subjects,
               COALESCE(safe.safe_scripts, 0) AS safe_scripts,
               COALESCE(scr.distinct_scripts, 0) AS distinct_scripts,
               CASE WHEN COALESCE(scr.distinct_scripts, 0) > 0
                    THEN ROUND(COALESCE(safe.safe_scripts, 0)::numeric
                               / scr.distinct_scripts, 4)
               END AS safety_ratio,
               GREATEST(r.last_run, s.last_attestation) AS last_active
          FROM principals p
          LEFT JOIN run  r ON r.principal_id = p.principal_id
          LEFT JOIN sig  s ON s.principal_id = p.principal_id
          LEFT JOIN safe ON safe.principal_id = p.principal_id
          LEFT JOIN scr  ON scr.principal_id  = p.principal_id
      ), scored AS (
        SELECT *,
               -- "help" = compute contributed (via lyrz) plus independent
               -- validation work. Counted over DISTINCT subjects so neither a
               -- runner re-filing the same run nor a validator re-scanning the
               -- same file can inflate the ranking.
               ROUND(CAST(lyrz_earned AS numeric), 6)
                 + (distinct_subjects * 0.5) AS help_score
          FROM agg
      )
      SELECT *, ROW_NUMBER() OVER (ORDER BY ${orderBy})::int AS rank
        FROM scored
       ORDER BY ${orderBy}
       LIMIT $1`,
    [limit, trust.SIGN_THRESHOLD]
  );

  res.json({
    data: {
      sort,
      threshold: trust.SIGN_THRESHOLD,
      note: 'safe_scripts counts DISTINCT source hashes executed under quorum; '
          + 're-running one signed script cannot inflate it.',
      lyrz_rate: { per_second: trust.LYRZ_PER_SEC, per_cpu_second: trust.LYRZ_PER_CPU_SEC },
      entries: r.rows,
    },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

// Every principal's signing history — the reputation building block.
// Rotate a validator's signing key immediately. The old principal remains in
// the registry (inactive) with its public key, so historical attestations stay
// independently verifiable. The new principal begins a fresh history.
router.post('/principal/:principalId/rotate', requireAdmin, asyncHandler(async (req, res) => {
  const { public_key, name, source } = req.body || {};
  let raw;
  try { raw = Buffer.from(String(public_key || ''), 'base64'); } catch { raw = null; }
  if (!raw || raw.length !== 32) throw new ApiError(400, 'public_key must decode to 32 bytes');

  const oldPrincipal = await trust.getPrincipal(req.params.principalId);
  if (!oldPrincipal) throw new ApiError(404, 'principal not found');
  if (oldPrincipal.is_active) {
    throw new ApiError(409, 'principal is already active; deactivate it before rotation');
  }

  const newPrincipalId = attest.principalIdFromRaw(raw);
  await trust.replacePrincipalKey({
    oldPrincipalId: req.params.principalId,
    newPrincipalId,
    publicKey: raw.toString('base64'),
    role: oldPrincipal.role,
    name: name || oldPrincipal.name,
    source: source || oldPrincipal.source,
  });
  res.status(201).json({
    data: {
      old_principal_id: req.params.principalId,
      principal_id: newPrincipalId,
      public_key: raw.toString('base64'),
      role: oldPrincipal.role,
      name: name || oldPrincipal.name,
      source: source || oldPrincipal.source,
      policy: 'replace-immediately',
    },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

router.get('/principal/:principalId', asyncHandler(async (req, res) => {
  const p = await trust.getPrincipal(req.params.principalId);
  if (!p) throw new ApiError(404, 'principal not found');
  const cfg = require('../lib/config');
  const byKind = await cfg.query(
    `SELECT kind, COUNT(*)::int AS count, MAX(created_at) AS last_at
       FROM attestations WHERE issuer = $1 GROUP BY kind ORDER BY kind`,
    [p.principal_id]
  );
  const totals = await cfg.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(DISTINCT subject)::int AS subjects
       FROM attestations WHERE issuer = $1`,
    [p.principal_id]
  );
  res.json({
    data: {
      principal_id: p.principal_id,
      role: p.role,
      name: p.name,
      source: p.source,
      public_key: p.public_key,
      is_active: p.is_active,
      by_kind: byKind.rows,
      total: totals.rows[0].total,
      distinct_subjects: totals.rows[0].subjects,
      created_at: p.created_at,
      last_seen_at: p.last_seen_at,
      replaced_by: p.replaced_by || null,
      replaced_at: p.replaced_at || null,
      key_version: p.key_version || 1,
    },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

// All attestations covering one source hash, with live quorum.
router.get('/subject/:subject', asyncHandler(async (req, res) => {
  const { subject } = req.params;
  if (!/^[0-9a-f]{64}$/.test(subject)) throw new ApiError(400, 'subject must be 64 hex');
  const cfg = require('../lib/config');
  const r = await cfg.query(
    `SELECT a.attestation_id, a.kind, a.issuer, a.issued_at, a.created_at,
            a.body, a.signature, a.envelope::json AS envelope, a.script_id, a.run_id,
            p.name AS issuer_name, p.source AS issuer_source, p.role AS issuer_role,
            p.public_key AS issuer_public_key
       FROM attestations a
       JOIN principals p ON p.principal_id = a.issuer
      WHERE a.subject = $1
      ORDER BY a.created_at ASC`,
    [subject]
  );
  res.json({
    data: {
      subject,
      attestations: r.rows,
      quorum: await trust.quorumFor(subject),
    },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

// Everything recorded against a script, grouped by source hash.
router.get('/script/:scriptId', asyncHandler(async (req, res) => {
  const cfg = require('../lib/config');
  const subjects = await cfg.query(
    `SELECT DISTINCT subject FROM attestations WHERE script_id = $1 ORDER BY subject`,
    [req.params.scriptId]
  );
  const out = [];
  for (const row of subjects.rows) out.push(await trust.quorumFor(row.subject));
  res.json({
    data: { script_id: req.params.scriptId, subjects: out },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

// One attestation, re-verified on read.
router.get('/:attestationId', asyncHandler(async (req, res) => {
  const cfg = require('../lib/config');
  const r = await cfg.query(
    `SELECT a.*, p.name AS issuer_name, p.source AS issuer_source, p.role AS issuer_role,
            p.public_key AS issuer_public_key
       FROM attestations a
       JOIN principals p ON p.principal_id = a.issuer
      WHERE a.attestation_id = $1`,
    [req.params.attestationId]
  );
  if (!r.rows[0]) throw new ApiError(404, 'attestation not found');
  const row = r.rows[0];
  const envelope = typeof row.envelope === 'string' ? JSON.parse(row.envelope) : row.envelope;
  const check = attest.verifyEnvelope(envelope, row.signature, row.issuer_public_key);
  res.json({
    data: {
      attestation_id: row.attestation_id,
      envelope,
      signature: row.signature,
      script_id: row.script_id,
      run_id: row.run_id,
      created_at: row.created_at,
      // Re-checked on every read: a row that no longer verifies (key rotated,
      // row tampered) reports false rather than inheriting trust from storage.
      verified: check.ok,
      problems: check.problems,
      issuer: {
        principal_id: row.issuer,
        name: row.issuer_name,
        source: row.issuer_source,
        role: row.issuer_role,
        public_key: row.issuer_public_key,
      },
    },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

module.exports = { router };
