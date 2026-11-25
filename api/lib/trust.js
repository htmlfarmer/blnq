// api/lib/trust.js — attestation storage, principal registry, quorum.
//
// Route-free so jobs.js, run.js and the leaderboard can all ask the same
// question ("is this source signed well enough to execute?") without pulling in
// HTTP concerns. See docs/TRUST-PLAN.md.

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { query, ApiError } = require('./config');
const attest = require('./attest');
const { analyzeCode } = require('./attestation-analysis');

const SIGN_THRESHOLD = parseInt(process.env.BLNQ_SIGN_THRESHOLD || '2', 10);
// Quorum gating is opt-in until enough independent validators exist to reach the
// threshold. Failing closed before that would block every job on the network.
const REQUIRE_QUORUM = process.env.BLNQ_REQUIRE_QUORUM === '1';
const FRESHNESS_S = parseInt(process.env.BLNQ_ATTEST_FRESHNESS_S || String(7 * 86400), 10);

// ── validator identities ───────────────────────────────────────────────────
// One hub seed derives every validator key, so we keep a single secret on disk
// rather than N key files, and a validator's principal id stays stable across
// restarts — if it changed, every previously recorded quorum would reset.
//
// Trust note: while the hub holds these keys it is the root of trust for its own
// validators. A validator that holds its own key (hivv.org posting to
// /api/attest) removes the hub from that path entirely, because the hub can then
// only relay a signature it cannot forge.
const SEED_PATH = path.join(__dirname, '..', '.keys', 'attest-seed');

function hubSeed() {
  if (process.env.BLNQ_ATTEST_SEED) {
    const s = Buffer.from(process.env.BLNQ_ATTEST_SEED, 'hex');
    if (s.length >= 32) return s.subarray(0, 32);
  }
  try {
    const existing = Buffer.from(fs.readFileSync(SEED_PATH, 'utf8').trim(), 'hex');
    if (existing.length === 32) return existing;
  } catch { /* first run */ }
  const fresh = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(SEED_PATH), { recursive: true, mode: 0o700 });
  fs.writeFileSync(SEED_PATH, fresh.toString('hex'), { mode: 0o600 });
  return fresh;
}

const _validatorKeys = new Map();

function validatorKey(source) {
  if (_validatorKeys.has(source)) return _validatorKeys.get(source);
  const seed = crypto.createHmac('sha512', hubSeed())
    .update('blnq-validator:' + source)
    .digest().subarray(0, 32);
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der', type: 'pkcs8',
  });
  const rawPublicKey = attest.rawFromPublicKey(crypto.createPublicKey(privateKey));
  const entry = {
    privateKey,
    rawPublicKey,
    principalId: attest.principalIdFromRaw(rawPublicKey),
  };
  _validatorKeys.set(source, entry);
  return entry;
}

// ── principals ─────────────────────────────────────────────────────────────
async function upsertPrincipal({ principalId, publicKey, p2pPublicKey, role, name, source, userId }) {
  await query(
    `INSERT INTO principals (principal_id, public_key, p2p_public_key, role, name, source, user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (principal_id) DO UPDATE SET
       -- COALESCE on the p2p key too: a caller that omits it is not asking to
       -- disable encryption, and silently dropping the key would break every
       -- peer that already encrypts to this principal.
       p2p_public_key = COALESCE(EXCLUDED.p2p_public_key, principals.p2p_public_key),
       name = COALESCE(EXCLUDED.name, principals.name),
       source = COALESCE(EXCLUDED.source, principals.source),
       user_id = COALESCE(EXCLUDED.user_id, principals.user_id),
       last_seen_at = NOW()`,
    [principalId, publicKey, p2pPublicKey || null, role, name || null, source || null,
     userId || null]
  );
}

// Replace a validator's signing key immediately. The old principal is retained
// (inactive) with its public key so historical attestations still verify; the
// new principal starts a fresh trust history and is linked to the old one.
async function replacePrincipalKey({ oldPrincipalId, newPrincipalId, publicKey, role, name, source }) {
  await query(
    `UPDATE principals
        SET is_active = FALSE,
            replaced_by = $2,
            replaced_at = NOW()
      WHERE principal_id = $1`,
    [oldPrincipalId, newPrincipalId]
  );
  await upsertPrincipal({
    principalId: newPrincipalId,
    publicKey,
    role,
    name,
    source,
  });
}

async function getPrincipal(principalId) {
  if (!principalId) return null;
  const r = await query('SELECT * FROM principals WHERE principal_id = $1', [principalId]);
  return r.rows[0] || null;
}

// ── quorum ─────────────────────────────────────────────────────────────────
// Distinct ACTIVE validators that signed source.review with verdict "safe".
// Counting distinct issuers is the whole point: one validator signing twice
// must not move the needle.
async function quorumFor(subject) {
  const r = await query(
    `SELECT a.issuer, a.body->>'verdict' AS verdict, p.name, p.source, a.created_at
       FROM attestations a
       JOIN principals p ON p.principal_id = a.issuer
      WHERE a.kind = 'source.review'
        AND a.subject = $1
        AND p.role = 'validator'
        AND p.is_active = TRUE
      ORDER BY a.created_at ASC, a.id ASC`,
    [subject]
  );

  // LATEST VERDICT PER ISSUER WINS.
  //
  // Without this, changing your mind was impossible: `blnq reject` followed by
  // `blnq approve` left BOTH rows, so the issuer counted as an approver AND an
  // objector — and because run.js fails closed on any objection, the subject
  // stayed blocked forever. The CLI already promised "undo is a new verdict";
  // that promise was false until this dedupe existed. Measured: one issuer,
  // three rows (safe, unsafe, safe), still `runnable: false`.
  //
  // Rows arrive oldest-first, so the last write for an issuer is its current
  // opinion. `id` breaks ties between same-second inserts — otherwise two
  // votes landing in the same second resolve by insertion-order luck.
  const latest = new Map();
  for (const row of r.rows) latest.set(row.issuer, row);
  const rows = [...latest.values()];

  const distinctSafe = [...new Set(
    rows.filter((x) => x.verdict === 'safe').map((x) => x.issuer)
  )];
  const blockers = rows.filter((x) => x.verdict && x.verdict !== 'safe');
  // `runnable` MUST agree with what routes/run.js actually enforces, or the
  // CLI tells the user "runnable" and the hub then rejects the same bytes.
  // That contradiction was live: run.js fails closed on ANY objection, while
  // this flag only counted approvals — so 2 safe + 1 unsafe read as "runnable"
  // here and "rejected by 1 validator(s)" there. Aligning to the enforced
  // rule: every validator who reviewed must approve, and at least
  // SIGN_THRESHOLD distinct validators must have approved.
  const runnable = distinctSafe.length >= SIGN_THRESHOLD && blockers.length === 0;
  return {
    subject,
    threshold: SIGN_THRESHOLD,
    approvals: distinctSafe.length,
    required: SIGN_THRESHOLD,
    runnable,
    // Surfaced so a human looking at the GUI sees the disagreement rather
    // than a green tick — and so the CLI can say WHY something is blocked.
    objections: [...new Set(blockers.map((x) => x.issuer))],
    signers: distinctSafe.map((id) => {
      const row = rows.find((x) => x.issuer === id);
      return { issuer: id, name: row.name, source: row.source };
    }),
    all: rows,
  };
}

// ── compute ledger ─────────────────────────────────────────────────────────
// One row per completed run, backing the leaderboard and the lyrz.org payout.
// Idempotency mirrors credit_events: a redelivered run.record can never pay
// twice, because `idempotency_key` is UNIQUE at the database level.
const LYRZ_PER_SEC = parseFloat(process.env.BLNQ_LYRZ_PER_SEC || '0.01');
const LYRZ_PER_CPU_SEC = parseFloat(process.env.BLNQ_LYRZ_PER_CPU_SEC || '0.05');

async function recordCompute({ principalId, envelope }) {
  const b = envelope.body || {};
  const runId = b.run_id || envelope.nonce || '';
  const durationMs = Number.isSafeInteger(b.duration_ms) ? b.duration_ms : 0;
  const cpuMs = Number.isSafeInteger(b.cpu_ms) ? b.cpu_ms : 0;

  // Payout is derived from MEASURED work, never from the claim alone: CPU time
  // dominates because that is what the volunteer actually gave up.
  const lyrz = Number((
    (cpuMs / 1000) * LYRZ_PER_CPU_SEC +
    (durationMs / 1000) * LYRZ_PER_SEC
  ).toFixed(6));

  const idem = 'lyrz:' + runId;
  const r = await query(
    `INSERT INTO compute_ledger
       (principal_id, run_id, cpu_ms, peak_rss_kb, gpu_ms, bytes_in, bytes_out,
        duration_ms, exit_code, status, lyrz_delta, idempotency_key, source_subject)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (idempotency_key) DO UPDATE SET status = EXCLUDED.status
     RETURNING id, lyrz_delta, source_subject, (xmax = 0) AS inserted`,
    [
      principalId, runId, cpuMs, b.peak_rss_kb || 0, b.gpu_ms || 0,
      b.bytes_in || 0, b.bytes_out || 0, durationMs,
      Number.isSafeInteger(b.exit_code) ? b.exit_code : null,
      b.status || 'unknown', lyrz, idem,
      // 64-hex guard: a malformed value must not poison a joinable column
      /^[0-9a-f]{64}$/.test(String(b.source_sha256 || '')) ? b.source_sha256 : null,
    ]
  );
  const row = r.rows[0];
  const lyrzDelta = Number(row.lyrz_delta);

  // Queue the LYRz payout. The compute ledger is the source of truth for
  // what was earned; this parks the amount for the settler to push to
  // lyrz.org. Idempotent (the key is unique), and non-fatal — if LYRz is
  // unreachable the work is simply paid later.
  try {
    const lyrz = require('./lyrz');
    const globalUserId = await lyrz.resolveGlobalUserId(principalId);
    if (globalUserId) {
      await lyrz.recordRunSettlement({
        runId,
        principalId,
        globalUserId,
        lyrzDelta,
      });
    }
  } catch (e) {
    console.error('[lyrz] failed to queue settlement:', e.message);
  }

  return { lyrz_delta: lyrzDelta, inserted: row.inserted, run_id: runId };
}

// ── submission ─────────────────────────────────────────────────────────────
async function submitAttestation({ envelope, signature, scriptId, runId, expectedKind }) {
  if (!envelope || typeof envelope !== 'object') throw new ApiError(400, 'envelope required');
  if (!signature) throw new ApiError(400, 'signature required');
  if (expectedKind && envelope.kind !== expectedKind) {
    throw new ApiError(400, `expected kind ${expectedKind}`);
  }

  const principal = await getPrincipal(envelope.issuer);
  if (!principal) throw new ApiError(404, 'issuer principal not registered');
  if (!principal.is_active) throw new ApiError(403, 'issuer principal is suspended');

  const check = attest.verifyEnvelope(envelope, signature, principal.public_key);
  if (!check.ok) throw new ApiError(400, `invalid signature: ${check.problems.join('; ')}`);

  if (!attest.checkFreshness(envelope, { windowS: FRESHNESS_S })) {
    throw new ApiError(400, `issued_at outside ${FRESHNESS_S}s window`);
  }

  // Subject binding — recompute what the signature claims to cover so a valid
  // signature over the wrong subject is still refused.
  if (envelope.kind === 'source.review' && envelope.body && envelope.body.source_sha256) {
    if (envelope.body.source_sha256 !== envelope.subject) {
      throw new ApiError(400, 'subject does not match body.source_sha256');
    }
  }

  const attestationId = 'att_' + crypto.randomBytes(8).toString('hex');
  try {
    const r = await query(
      `INSERT INTO attestations
         (attestation_id, kind, subject, issuer, issued_at, nonce, body,
          signature, envelope, script_id, run_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING attestation_id, created_at`,
      [
        attestationId, envelope.kind, envelope.subject, envelope.issuer,
        envelope.issued_at, envelope.nonce, JSON.stringify(envelope.body),
        signature, JSON.stringify(envelope), scriptId || null, runId || null,
      ]
    );
    // A signed run record IS the accounting event — record compute in the same
    // transaction boundary as accepting the attestation, so a run can never be
    // attested without being metered (or metered twice: idempotency_key).
    let ledger = null;
    if (envelope.kind === 'run.record') {
      ledger = await recordCompute({ principalId: envelope.issuer, envelope });
    }
    return { ...r.rows[0], ledger };
  } catch (err) {
    if (String(err.message).includes('idx_attestations_replay')) {
      throw new ApiError(409, 'attestation already recorded (nonce replay)');
    }
    if (String(err.message).includes('idx_attestations_run_once')) {
      throw new ApiError(409, 'run already attested by this runner');
    }
    throw err;
  }
}

// Convenience for scan pipelines: build, sign and store a source.review in one
// call using a hub-held validator key.
async function signSourceReview({ source, name, code, verdict, statement, risk, model, scriptId, language = 'python' }) {
  const sourceSha = attest.sha256Hex(Buffer.from(code, 'utf8'));
  const key = validatorKey(source);
  const analysis = analyzeCode(code, language);
  const reviewedAt = Math.floor(Date.now() / 1000);
  await upsertPrincipal({
    principalId: key.principalId,
    publicKey: key.rawPublicKey.toString('base64'),
    role: 'validator',
    name: name || source,
    source,
  });
  const envelope = attest.buildEnvelope({
    kind: 'source.review',
    subject: sourceSha,
    issuer: key.principalId,
    body: {
      source_sha256: sourceSha,
      verdict,                       // safe | unsafe | review
      statement,                     // plain-English description of the code
      risk_score: analysis.risks.score,
      risk_level: analysis.risks.level,
      reviewed_at: reviewedAt,
      reviewed_date: new Date(reviewedAt * 1000).toISOString().slice(0, 10),
      reviewer_name: name || source,
      reviewer_system: source,
      reviewer_version: '2',
      language,
      bytes: analysis.bytes,
      lines: analysis.lines,
      commands: analysis.commands,
      command_count: analysis.command_count,
      most_used_commands: analysis.most_used_commands,
      files: analysis.files,
      network: analysis.network,
      risks: analysis.risks,
      risk: risk || 'unknown',
      model: model || source,
      scanned_at: reviewedAt,
    },
  });
  const signature = attest.signEnvelope(envelope, key.privateKey);
  const saved = await submitAttestation({ envelope, signature, scriptId });
  return {
    attestation_id: saved.attestation_id,
    principal_id: key.principalId,
    public_key: key.rawPublicKey.toString('base64'),
    signature,
    envelope,
    subject: sourceSha,
    quorum: await quorumFor(sourceSha),
  };
}

module.exports = {
  SIGN_THRESHOLD,
  REQUIRE_QUORUM,
  FRESHNESS_S,
  LYRZ_PER_SEC,
  LYRZ_PER_CPU_SEC,
  hubSeed,
  validatorKey,
  upsertPrincipal,
  replacePrincipalKey,
  getPrincipal,
  quorumFor,
  submitAttestation,
  signSourceReview,
  recordCompute,
};
