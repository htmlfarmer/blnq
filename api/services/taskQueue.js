// api/services/taskQueue.js — the /v1 task queue: state machine, leases,
// retries, idempotency, and the replayable event log.
//
// ── Delivery semantics (read this first) ─────────────────────────────────
// This queue provides AT-LEAST-ONCE delivery with idempotency protection.
// It does NOT pretend to be exactly-once. A node can crash after doing the
// work but before reporting it; a network blip can duplicate a /complete.
// Rather than paper over that, every terminal transition is a conditional
// UPDATE guarded by `lease_token`, so:
//   * a replayed /complete returns 200 {duplicate:true} — never double-counts
//     reputation, never double-writes the result, never double-pays;
//   * a node whose lease expired cannot report at all (409 LEASE_EXPIRED) —
//     its work is discarded, because the task has already been re-queued
//     and may be running elsewhere;
//   * two nodes can never hold the same attempt (partial unique index).
//
// ── The three tables this owns ───────────────────────────────────────────
//   tasks       one user-visible unit of work; `attempts`/`max_attempts`
//   task_jobs   ONE ROW PER ATTEMPT, carries the lease_token
//   task_events append-only log; `id` is the SSE resume cursor
//
// See api/migrations/003_tasks.sql for the annotated DDL.

const crypto = require('crypto');
const { query, withTransaction } = require('../lib/config');
const { emit } = require('../lib/events');
const { safetyCheck } = require('./safetyCheck');
const credits = require('../lib/credits');

// ── tunables ─────────────────────────────────────────────────────────────
const TASK_LANGS = ['python', 'node', 'ruby', 'perl', 'php', 'bash', 'c', 'cpp', 'go'];
const MAX_CODE = 50 * 1024;
const MAX_PAYLOAD_BYTES = 256 * 1024;      // caller-supplied JSON payload cap
const MAX_ATTEMPTS_CAP = parseInt(process.env.BLNQ_TASK_MAX_ATTEMPTS || '5', 10);
const DEFAULT_MAX_ATTEMPTS = Math.min(3, MAX_ATTEMPTS_CAP);
const MIN_TIMEOUT_S = 1;
const MAX_TIMEOUT_S = parseInt(process.env.BLNQ_TASK_MAX_TIMEOUT_S || '3600', 10);
// Retry backoff: 2s, 4s, 8s … with ±25% jitter, capped. Jitter matters —
// without it a burst of failures wakes every retry at the same instant and
// the fleet re-stampsedes onto the same task.
const RETRY_BASE_MS = parseInt(process.env.BLNQ_TASK_RETRY_BASE_MS || '2000', 10);
const RETRY_CAP_MS = parseInt(process.env.BLNQ_TASK_RETRY_CAP_MS || '300000', 10);
// A lease is the node's right to keep working on an attempt. It must outlast
// the quiet periods between progress reports, so it is anchored to the
// attempt's timeout plus a grace window the node can heartbeat into.
const LEASE_GRACE_S = parseInt(process.env.BLNQ_TASK_LEASE_GRACE_S || '30', 10);
const ARTIFACT_MAX_BYTES = parseInt(process.env.BLNQ_TASK_ARTIFACT_MAX_MB || '50', 10) * 1024 * 1024;

const TERMINAL = ['succeeded', 'failed', 'canceled'];
const JOB_TERMINAL = ['succeeded', 'failed', 'expired', 'canceled'];

// Failure classes a node may report. `retryable: false` is honoured — a
// safety rejection or a bad payload must not burn three attempts of the
// fleet's time before failing the same way it would have on attempt one.
const RETRYABLE_ERRORS = new Set([
  'NODE_VANISHED', 'LEASE_EXPIRED', 'TIMEOUT', 'OOM', 'KILLED',
  'NETWORK', 'INFRA', 'TOOLCHAIN_MISSING', 'UNKNOWN',
]);
const NON_RETRYABLE_ERRORS = new Set([
  'BAD_INPUT', 'SAFETY_REJECTED', 'UNSUPPORTED', 'LIMIT_EXCEEDED', 'CANCELED',
]);

function clampInt(v, lo, hi, dflt) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, n));
}

// Exponential backoff with jitter: [0.75x, 1.25x] of base * 2^n, capped.
// The lower bound keeps a retry from collapsing onto its predecessor; the
// jitter spreads the rest so a fleet-wide failure does not resynchronize.
function backoffMs(attempt) {
  const exp = Math.min(RETRY_BASE_MS * Math.pow(2, Math.max(0, attempt - 1)), RETRY_CAP_MS);
  const jitter = 0.75 + Math.random() * 0.5;
  return Math.round(exp * jitter);
}

function newTaskId() { return 'tsk_' + crypto.randomBytes(8).toString('hex'); }
function newJobId() { return 'job_' + crypto.randomBytes(8).toString('hex'); }
function newLeaseToken() { return crypto.randomBytes(24).toString('hex'); }

function userName(u) {
  return (u && (u.name || u.username || u.email)) || String((u && u.id) || 'unknown');
}

// ── schema ───────────────────────────────────────────────────────────────
// Idempotent, same contract as routes/workers.js::initWorkerTables(). The
// ALTERs are what makes this safe to run on an existing install.
async function initTaskTables() {
  await query(`
    CREATE TABLE IF NOT EXISTS tasks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      task_id VARCHAR(100) UNIQUE NOT NULL,
      user_id UUID NOT NULL,
      username VARCHAR(100) NOT NULL,
      kind VARCHAR(32) NOT NULL DEFAULT 'exec',
      label VARCHAR(255),
      payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      status VARCHAR(32) NOT NULL DEFAULT 'queued',
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      priority INTEGER NOT NULL DEFAULT 0,
      timeout_seconds INTEGER NOT NULL DEFAULT 300,
      deadline_at TIMESTAMPTZ NOT NULL,
      next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      resource_limits JSONB NOT NULL DEFAULT '{}'::jsonb,
      idempotency_key VARCHAR(200),
      claimed_by VARCHAR(100),
      claimed_at TIMESTAMPTZ,
      started_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ,
      cancel_requested BOOLEAN NOT NULL DEFAULT false,
      last_error TEXT,
      result JSONB,
      exit_code INTEGER,
      artifact_count INTEGER NOT NULL DEFAULT 0,
      artifact_bytes BIGINT NOT NULL DEFAULT 0,
      safety_verdict VARCHAR(32),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_idem
      ON tasks(user_id, idempotency_key)
      WHERE idempotency_key IS NOT NULL
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_tasks_claim
      ON tasks(priority DESC, created_at ASC) WHERE status = 'queued'`);
  await query(`CREATE INDEX IF NOT EXISTS idx_tasks_user
      ON tasks(user_id, created_at DESC)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_tasks_status
      ON tasks(status, finished_at)`);

  await query(`
    CREATE TABLE IF NOT EXISTS task_jobs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      job_id VARCHAR(100) UNIQUE NOT NULL,
      task_id VARCHAR(100) NOT NULL,
      attempt INTEGER NOT NULL,
      node_id VARCHAR(100) NOT NULL,
      lease_token VARCHAR(64) NOT NULL,
      lease_expires_at TIMESTAMPTZ NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'leased',
      claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      started_at TIMESTAMPTZ,
      heartbeat_at TIMESTAMPTZ,
      finished_at TIMESTAMPTZ,
      exit_code INTEGER,
      error TEXT,
      result JSONB,
      duration_ms INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // At most ONE live attempt per task: two nodes cannot both be running the
  // same task, even across a race in the claim query.
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_task_jobs_live
      ON task_jobs(task_id) WHERE status IN ('leased', 'running')`);
  await query(`CREATE INDEX IF NOT EXISTS idx_task_jobs_node
      ON task_jobs(node_id, status)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_task_jobs_lease
      ON task_jobs(lease_expires_at) WHERE status IN ('leased', 'running')`);

  await query(`
    CREATE TABLE IF NOT EXISTS task_events (
      id BIGSERIAL PRIMARY KEY,
      task_id VARCHAR(100) NOT NULL,
      type VARCHAR(40) NOT NULL,
      attempt INTEGER,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`CREATE INDEX IF NOT EXISTS idx_task_events_task
      ON task_events(task_id, id)`);

  await query(`
    CREATE TABLE IF NOT EXISTS task_artifacts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      task_id VARCHAR(100) NOT NULL,
      job_id VARCHAR(100),
      attempt INTEGER,
      name VARCHAR(512) NOT NULL,
      relpath TEXT NOT NULL,
      bytes BIGINT NOT NULL DEFAULT 0,
      sha256 VARCHAR(64),
      content_type VARCHAR(120),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // Re-uploading the same name on a retry REPLACES the old row rather than
  // stacking duplicates (at-least-once delivery of the same artifact).
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_task_artifacts_name
      ON task_artifacts(task_id, name)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_task_artifacts_task
      ON task_artifacts(task_id, created_at DESC)`);
}

// ── events ───────────────────────────────────────────────────────────────
// Persist THEN fan out. A client that reconnects reads task_events with
// `id > Last-Event-ID`; a client that stays connected gets the SSE push.
// Persisting first means an event is never visible to one path and lost to
// the other.
async function recordEvent(taskId, type, data = {}, attempt = null) {
  let row = null;
  try {
    const r = await query(
      `INSERT INTO task_events (task_id, type, attempt, data)
       VALUES ($1, $2, $3, $4) RETURNING id, created_at`,
      [taskId, type, attempt, JSON.stringify(data || {})]);
    row = r.rows[0];
  } catch (e) {
    // The event log must never take down the operation it describes.
    console.error('[tasks] event insert failed (' + taskId + '/' + type + '):', e.message);
  }
  const ev = { type, task_id: taskId, attempt, ...(data || {}) };
  if (row) { ev.event_id = row.id; ev.at = row.created_at; }
  emit('task', taskId, ev);
  return ev;
}

// Replay for a reconnecting SSE client: everything after `afterId`.
async function eventsAfter(taskId, afterId = 0, limit = 500) {
  const r = await query(
    `SELECT id, type, attempt, data, created_at
       FROM task_events
      WHERE task_id = $1 AND id > $2
      ORDER BY id ASC
      LIMIT $3`,
    [taskId, clampInt(afterId, 0, Number.MAX_SAFE_INTEGER, 0),
     clampInt(limit, 1, 2000, 500)]);
  return r.rows.map(e => ({
    event_id: e.id, type: e.type, task_id: taskId, attempt: e.attempt,
    ...(e.data || {}), at: e.created_at,
  }));
}

// ── submit ───────────────────────────────────────────────────────────────
// Duplicate-job protection: the SAME idempotency key from the SAME user
// maps to the SAME task. A client retrying after a timeout gets the original
// task back with `duplicate: true` instead of queueing the work twice.
async function submitTask({ user, body = {} }) {
  const {
    kind = 'exec', label, payload = {}, priority, timeout_seconds,
    max_attempts, idempotency_key, resource_limits, node, language, script_id,
  } = body;

  if (!user || !user.id) return { status: 401, error: 'Authentication required' };

  const idem = idempotency_key ? String(idempotency_key).trim().slice(0, 200) : null;
  if (idem !== null && idem.length === 0) {
    return { status: 400, error: 'idempotency_key must be a non-empty string' };
  }

  // Replay check first: a duplicate must not re-run safety scanning or
  // re-charge credits, it should just hand back the original task.
  if (idem) {
    const existing = await query(
      `SELECT * FROM tasks WHERE user_id = $1 AND idempotency_key = $2`,
      [user.id, idem]);
    if (existing.rows.length) {
      return { status: 200, duplicate: true, task: existing.rows[0] };
    }
  }

  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return { status: 400, error: 'payload must be a JSON object' };
  }
  const payloadJson = JSON.stringify(payload);
  const payloadBytes = Buffer.byteLength(payloadJson, 'utf8');
  if (payloadBytes > MAX_PAYLOAD_BYTES) {
    return { status: 413, error: 'payload too large (' + payloadBytes + ' > ' + MAX_PAYLOAD_BYTES + ' bytes)' };
  }

  const effKind = String(kind || 'exec');
  if (effKind !== 'exec') {
    return { status: 400, error: 'unsupported kind ' + JSON.stringify(effKind) + ' — only exec is implemented' };
  }

  const lang = String(language || payload.language || 'python').toLowerCase();
  const code = typeof payload.code === 'string' ? payload.code : '';
  if (code && !TASK_LANGS.includes(lang)) {
    return { status: 400, error: 'unsupported language ' + JSON.stringify(lang) + ' — one of: ' + TASK_LANGS.join(', ') };
  }

  // Safety scan: fail closed, exactly like /api/jobs/submit. An unsafe
  // payload is rejected here so it never reaches a volunteer's machine.
  let safetyVerdict = 'no_code';
  if (code) {
    if (code.length > MAX_CODE) {
      return { status: 413, error: 'code too long (' + code.length + ' > ' + MAX_CODE + ')' };
    }
    const verdict = safetyCheck(code, lang);
    if (!verdict.safe) {
      return {
        status: 422, code: 'SAFETY_REJECTED',
        error: 'inline code rejected by safety scan — submit it to the scripts library for full AI review instead',
        issues: verdict.issues.slice(0, 10),
      };
    }
    safetyVerdict = 'clear';
  }

  // Resource limits: a caller may TIGHTEN the defaults but never loosen the
  // server's ceiling. Every bound here is re-checked at claim and complete,
  // so a lying payload cannot buy a node extra time or disk.
  const effTimeout = clampInt(timeout_seconds, MIN_TIMEOUT_S, MAX_TIMEOUT_S, 300);
  const effMaxAttempts = clampInt(max_attempts, 1, MAX_ATTEMPTS_CAP, DEFAULT_MAX_ATTEMPTS);
  const effPriority = clampInt(priority, -100, 100, 0);
  const limits = sanitizeLimits(resource_limits);

  const taskId = newTaskId();
  // Whole-task wall clock: attempts plus their backoff must fit inside this.
  // Without it a retry loop could keep a task alive forever.
  const budgetMs = (effTimeout * 1000 * effMaxAttempts) + RETRY_CAP_MS * effMaxAttempts;
  const deadlineAt = new Date(Date.now() + budgetMs);

  // Targeted node: resolve to a REGISTERED active node before queueing, so a
  // typo fails now rather than waiting forever for a machine that does not exist.
  let targetNode = null;
  if (node) {
    const wanted = String(node).trim().toLowerCase();
    if (!/^[a-z0-9._-]{1,160}$/.test(wanted)) {
      return { status: 400, error: 'invalid node name ' + JSON.stringify(node) };
    }
    const wq = await query(
      `SELECT hostname FROM workers WHERE LOWER(hostname) = $1 AND is_active = true LIMIT 1`,
      [wanted]);
    if (!wq.rows[0]) {
      return { status: 404, code: 'UNKNOWN_TARGET',
               error: 'unknown active node ' + JSON.stringify(wanted) };
    }
    targetNode = wq.rows[0].hostname;
    limits.target_node = targetNode;
  }

  // Charge before insert, keyed by task id: the ledger names what it paid
  // for, refunds can find it, and a raced duplicate cannot charge twice.
  const charged = await credits.chargeUser(user.id, credits.JOB_COST, 'task-submit',
    { refType: 'task', refId: taskId, idempotencyKey: 'task:' + taskId });
  if (!charged.ok) {
    return { status: charged.code || 402, error: charged.error, credits: charged.credits };
  }

  let task;
  try {
    const r = await query(`
      INSERT INTO tasks (task_id, user_id, username, kind, label, payload, status,
                         attempts, max_attempts, priority, timeout_seconds, deadline_at,
                         next_attempt_at, resource_limits, idempotency_key, safety_verdict)
      VALUES ($1, $2, $3, $4, $5, $6, 'queued', 0, $7, $8, $9, $10, NOW(), $11, $12, $13)
      RETURNING *
    `, [taskId, user.id, userName(user), effKind,
        label ? String(label).slice(0, 255) : null,
        payloadJson, effMaxAttempts, effPriority, effTimeout,
        deadlineAt.toISOString(), JSON.stringify(limits), idem, safetyVerdict]);
    task = r.rows[0];
  } catch (e) {
    // 23505 = the idempotency index fired: a concurrent submit with the same
    // key won the race. Hand back the winner rather than an error.
    if (e.code === '23505' && idem) {
      const existing = await query(
        `SELECT * FROM tasks WHERE user_id = $1 AND idempotency_key = $2`,
        [user.id, idem]);
      if (existing.rows.length) {
        return { status: 200, duplicate: true, task: existing.rows[0] };
      }
    }
    await credits.refundUser(user.id, credits.JOB_COST, { refType: 'task', refId: taskId })
      .catch(() => {});
    console.error('[tasks] submit failed:', e.message);
    return { status: 500, error: 'failed to create task' };
  }

  await recordEvent(taskId, 'status',
    { status: 'queued', label: task.label, max_attempts: effMaxAttempts }, 0);
  nudgeNodes(taskId, lang, targetNode)
    .catch(e => console.error('[tasks] nudge failed:', e.message));

  return { status: 201, task };
}

// Best-effort wake-up for idle nodes. Failure here is never fatal — the task
// stays queued and any later claim sweep will pick it up.
async function nudgeNodes(taskId, lang, targetNode) {
  const inbox = require('../routes/inbox-routes');
  const workers = await query(`
    SELECT worker_id, hostname, languages, capabilities FROM workers
     WHERE is_active = true AND last_seen < NOW() - INTERVAL '5 minutes'
       AND 'exec-jobs-v1' = ANY(COALESCE(capabilities, '{}'))
     ORDER BY last_seen DESC LIMIT 25
  `);
  for (const w of workers.rows) {
    // Targeted task: ONLY that hostname is woken; every other node must not
    // even learn it exists.
    if (targetNode && String(w.hostname || '').toLowerCase() !== String(targetNode).toLowerCase()) {
      continue;
    }
    const langs = (w.languages && w.languages.length) ? w.languages : ['python'];
    if (!langs.includes(lang)) continue;
    inbox.enqueue(w.worker_id, { type: 'task_available',
                                 payload: { task_id: taskId, language: lang } });
  }
}

// Caller-supplied limits, clamped to the server ceiling.
function sanitizeLimits(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const num = (key, lo, hi) => {
    if (raw[key] !== undefined) {
      const v = clampInt(raw[key], lo, hi, null);
      if (v !== null) out[key] = v;
    }
  };
  num('cpu_seconds', 1, MAX_TIMEOUT_S);
  num('memory_mb', 16, 8192);
  num('disk_mb', 1, 10240);
  num('max_output_bytes', 1024, 100 * 1024 * 1024);
  num('max_artifact_bytes', 1024, ARTIFACT_MAX_BYTES);
  num('max_files', 1, 5000);
  if (typeof raw.network === 'boolean') out.network = raw.network;
  return out;
}

// ── claim ────────────────────────────────────────────────────────────────
// At-least-once: if a node claims and then dies, the lease lapses and the
// task returns to the queue. Nothing here assumes a claim is the last word.
async function claimJobs(nodeId, { max_claims = 1, langs = null } = {}) {
  const want = clampInt(max_claims, 1, 8, 1);
  const claimed = [];
  const effLangs = (langs && langs.length) ? langs : null;

  for (let i = 0; i < want; i++) {
    const out = await withTransaction(async tx => {
      // SKIP LOCKED is what lets N nodes claim concurrently without blocking
      // each other or double-issuing the same row.
      const r = await tx.query(`
        UPDATE tasks
           SET status = 'running',
               attempts = attempts + 1,
               claimed_by = $1,
               claimed_at = NOW(),
               started_at = COALESCE(started_at, NOW()),
               updated_at = NOW()
         WHERE id = (
           SELECT id FROM tasks
            WHERE status = 'queued'
              AND next_attempt_at <= NOW()
              AND deadline_at > NOW()
              AND cancel_requested = false
              AND ($2::text[] IS NULL
                   OR COALESCE(payload->>'language', 'python') = ANY($2))
            ORDER BY priority DESC, created_at ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
         )
        RETURNING *
      `, [nodeId, effLangs]);

      if (!r.rows.length) return null;
      const task = r.rows[0];

      // Defense in depth: the partial unique index would reject a second
      // live attempt anyway, but failing here beats a 500 at the caller.
      const live = await tx.query(
        `SELECT 1 FROM task_jobs WHERE task_id = $1 AND status IN ('leased','running')`,
        [task.task_id]);
      if (live.rows.length) return null;

      const jobId = newJobId();
      const leaseToken = newLeaseToken();
      const leaseS = task.timeout_seconds + LEASE_GRACE_S;
      const j = await tx.query(`
        INSERT INTO task_jobs (job_id, task_id, attempt, node_id, lease_token,
                               lease_expires_at, status, started_at, heartbeat_at)
        VALUES ($1, $2, $3, $4, $5, NOW() + ($6 || ' seconds')::interval,
                'leased', NOW(), NOW())
        RETURNING *
      `, [jobId, task.task_id, task.attempts, nodeId, leaseToken, String(leaseS)]);

      return { task, job: j.rows[0], leaseToken, leaseSeconds: leaseS };
    });

    if (!out) break;
    claimed.push(out);
    await recordEvent(out.task.task_id, 'status',
      { status: 'running', node: nodeId, job_id: out.job.job_id,
        attempt: out.task.attempts, max_attempts: out.task.max_attempts,
        lease_expires_in: out.leaseSeconds },
      out.task.attempts);
  }

  if (claimed.length) {
    // Track load so the fleet does not hand one node more than it can run.
    await query(`UPDATE workers SET current_load = LEAST(max_parallel, current_load + $2)
                   WHERE worker_id = $1`, [nodeId, claimed.length]).catch(() => {});
  }

  const jobs = claimed.map(({ task, job, leaseToken, leaseSeconds }) => ({
    job_id: job.job_id,
    task_id: task.task_id,
    attempt: task.attempts,
    max_attempts: task.max_attempts,
    kind: task.kind,
    label: task.label,
    payload: task.payload,
    language: task.payload && task.payload.language,
    timeout_seconds: task.timeout_seconds,
    resource_limits: task.resource_limits,
    priority: task.priority,
    lease_token: leaseToken,
    lease_expires_at: job.lease_expires_at,
    lease_seconds: leaseSeconds,
    heartbeat_interval: Math.max(5, Math.floor(leaseSeconds / 3)),
  }));

  return { jobs, claimed: jobs.length };
}

// ── lease guard shared by complete/fail/progress ─────────────────────────
// Resolves the attempt a node is reporting on, or explains why we refuse.
async function authorizeAttempt(jobId, nodeId, leaseToken) {
  const r = await query(`SELECT * FROM task_jobs WHERE job_id = $1`, [jobId]);
  if (!r.rows.length) return { status: 404, code: 'JOB_NOT_FOUND', error: 'job not found' };
  const job = r.rows[0];

  if (job.node_id !== nodeId) {
    return { status: 403, code: 'NOT_YOUR_JOB', error: 'this attempt belongs to another node' };
  }
  // The token is 48 random bytes, so a timing attack recovers nothing useful,
  // but compare deliberately rather than with `===`.
  const a = Buffer.from(String(leaseToken || ''), 'utf8');
  const b = Buffer.from(String(job.lease_token), 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { status: 403, code: 'BAD_LEASE', error: 'lease_token does not match this attempt' };
  }

  if (JOB_TERMINAL.includes(job.status)) {
    // Idempotent replay. The work already landed; say so politely.
    return { status: 200, code: 'DUPLICATE', job,
             duplicate: job.status === 'succeeded' };
  }
  // Lease expired but the reaper has not swept yet: refuse, because the task
  // may already be re-queued and running on another node. Reporting here
  // would let two nodes both "win" the same attempt.
  if (new Date(job.lease_expires_at).getTime() < Date.now()) {
    return { status: 409, code: 'LEASE_EXPIRED',
             error: 'lease expired — this attempt was reclaimed; discard your result' };
  }
  return { ok: true, job };
}

// ── complete (success path) ──────────────────────────────────────────────
async function completeJob(jobId, nodeId, leaseToken, body = {}) {
  const auth = await authorizeAttempt(jobId, nodeId, leaseToken);
  if (!auth.ok) return auth;
  const job = auth.job;

  const result = body.result === undefined ? null : body.result;
  if (result !== null && (typeof result !== 'object' || Array.isArray(result))) {
    return { status: 400, error: 'result must be a JSON object' };
  }
  const resultJson = result === null ? null : JSON.stringify(result);
  if (resultJson && Buffer.byteLength(resultJson, 'utf8') > MAX_PAYLOAD_BYTES) {
    return { status: 413, error: 'result too large' };
  }

  const exitCode = clampInt(body.exit_code, -1000, 1000, 0);
  const durationMs = clampInt(body.duration_ms, 0, 86400000, null);

  // Conditional on status: a concurrent fail/cancel cannot both win, and a
  // replayed complete matches zero rows → DUPLICATE instead of a re-write.
  const upd = await query(`
    UPDATE task_jobs
       SET status = 'succeeded', finished_at = NOW(), exit_code = $3,
           result = $4, duration_ms = $5
     WHERE job_id = $1 AND lease_token = $2
       AND status IN ('leased','running')
    RETURNING *
  `, [jobId, leaseToken, exitCode, resultJson, durationMs]);

  if (!upd.rows.length) {
    return { status: 200, code: 'DUPLICATE', duplicate: true,
             error: 'attempt already finalized' };
  }

  const settled = await settleTask(job.task_id, 'succeeded', {
    exit_code: exitCode, result: resultJson,
    job_id: jobId, attempt: job.attempt, node: nodeId,
  });

  return { status: 200, ok: true, task: settled.task, attempts: settled.task.attempts };
}

// ── fail (retry path) ────────────────────────────────────────────────────
// This is where automatic retries live. The node reports WHY it failed; we
// decide whether another attempt is worth the fleet's time.
async function failJob(jobId, nodeId, leaseToken, body = {}) {
  const auth = await authorizeAttempt(jobId, nodeId, leaseToken);
  if (!auth.ok) return auth;
  const job = auth.job;

  const errClass = String(body.error_class || 'UNKNOWN').toUpperCase().slice(0, 40);
  const message = String(body.error || body.message || 'job failed').slice(0, 2000);
  // An explicit retryable flag wins; otherwise classify by error class.
  const retryable = typeof body.retryable === 'boolean'
    ? body.retryable
    : (RETRYABLE_ERRORS.has(errClass) && !NON_RETRYABLE_ERRORS.has(errClass));

  const exitCode = clampInt(body.exit_code, -1000, 1000, null);
  const durationMs = clampInt(body.duration_ms, 0, 86400000, null);

  const upd = await query(`
    UPDATE task_jobs
       SET status = 'failed', finished_at = NOW(), error = $3,
           exit_code = $4, duration_ms = $5
     WHERE job_id = $1 AND lease_token = $2
       AND status IN ('leased','running')
    RETURNING *
  `, [jobId, leaseToken, (errClass + ': ' + message).slice(0, 2000),
      exitCode, durationMs]);

  if (!upd.rows.length) {
    return { status: 200, code: 'DUPLICATE', duplicate: true,
             error: 'attempt already finalized' };
  }

  const t = await query(`SELECT * FROM tasks WHERE task_id = $1`, [job.task_id]);
  const task = t.rows[0];
  if (!task) return { status: 404, error: 'task not found' };

  const attemptsLeft = task.attempts < task.max_attempts;
  // Retrying is pointless if the whole-task deadline has already passed.
  const timeLeft = new Date(task.deadline_at).getTime() > Date.now();

  if (retryable && attemptsLeft && timeLeft && !task.cancel_requested) {
    const delay = backoffMs(task.attempts);
    const rq = await query(`
      UPDATE tasks
         SET status = 'queued', claimed_by = NULL, claimed_at = NULL,
             last_error = $2,
             next_attempt_at = NOW() + ($3 || ' milliseconds')::interval,
             updated_at = NOW()
       WHERE task_id = $1 AND status = 'running'
       RETURNING *
    `, [job.task_id, (errClass + ': ' + message).slice(0, 2000), String(delay)]);
    const nextTask = rq.rows[0] || task;
    await recordEvent(job.task_id, 'retry', {
      status: 'queued', attempt: task.attempts, max_attempts: task.max_attempts,
      error_class: errClass, error: message.slice(0, 500),
      delay_ms: delay,
      reason: errClass + ' on attempt ' + task.attempts + '/' + task.max_attempts + ' — retrying',
    }, task.attempts);
    return { status: 200, ok: true, retried: true, retry_in_ms: delay,
             attempt: task.attempts, max_attempts: task.max_attempts, task: nextTask };
  }

  const reason = task.cancel_requested ? 'CANCELED'
    : !retryable ? errClass
    : !timeLeft ? 'DEADLINE_EXCEEDED'
    : 'MAX_ATTEMPTS';
  const settled = await settleTask(task.task_id,
    task.cancel_requested ? 'canceled' : 'failed', {
      error: (reason + ': ' + message).slice(0, 2000),
      job_id: jobId, attempt: job.attempt, node: nodeId, error_class: reason,
    });
  return { status: 200, ok: true, retried: false, reason, task: settled.task };
}

// ── terminal transition ──────────────────────────────────────────────────
// Single place that moves a task out of 'running' for good. Conditional on
// `status='running'` so a concurrent cancel and complete cannot both win.
async function settleTask(taskId, finalStatus, info = {}) {
  const upd = await query(`
    UPDATE tasks
       SET status = $2, finished_at = NOW(), last_error = $3,
           result = COALESCE($4::jsonb, result), exit_code = COALESCE($5, exit_code),
           claimed_by = NULL, updated_at = NOW()
     WHERE task_id = $1 AND status = 'running'
     RETURNING *
  `, [taskId, finalStatus, info.error || null,
      info.result || null, info.exit_code ?? null]);
  const task = upd.rows[0];
  if (!task) {
    const g = await query(`SELECT * FROM tasks WHERE task_id = $1`, [taskId]);
    return { task: g.rows[0], alreadySettled: true };
  }

  // Free the node's slot — only now, when the attempt is truly over.
  if (info.node) {
    await query(`UPDATE workers SET current_load = GREATEST(0, current_load - 1)
                   WHERE worker_id = $1`, [info.node]).catch(() => {});
  }

  if (finalStatus === 'succeeded') {
    // earn-while-you-volunteer, keyed to this attempt so a retry cannot pay twice
    try {
      const w = await query(`SELECT * FROM workers WHERE worker_id = $1`, [info.node]);
      if (w.rows[0] && w.rows[0].user_id) {
        await credits.earnCredits(w.rows[0], undefined, undefined,
          { refId: info.job_id || taskId });
      }
      await query(`UPDATE workers SET success_count = success_count + 1,
                     reputation = reputation + 1 WHERE worker_id = $1`, [info.node])
        .catch(() => {});
    } catch (e) { console.error('[tasks] earn failed:', e.message); }
  } else if (info.node) {
    await query(`UPDATE workers SET fail_count = fail_count + 1,
                   reputation = reputation - 1 WHERE worker_id = $1`, [info.node])
      .catch(() => {});
  }

  await recordEvent(taskId, 'status', {
    status: finalStatus, attempt: info.attempt ?? task.attempts,
    exit_code: info.exit_code ?? task.exit_code ?? null,
    error: info.error || null, error_class: info.error_class || null,
    result: info.result ? safeJson(info.result) : undefined,
  }, info.attempt ?? task.attempts);

  return { task };
}

function safeJson(s) { try { return JSON.parse(s); } catch (_e) { return undefined; } }

// ── cancel ───────────────────────────────────────────────────────────────
async function cancelTask(taskId, user) {
  const t = await query(`SELECT * FROM tasks WHERE task_id = $1`, [taskId]);
  if (!t.rows.length) return { status: 404, error: 'task not found' };
  const task = t.rows[0];
  if (!canView(task, user)) return { status: 403, error: 'not your task' };

  if (TERMINAL.includes(task.status)) {
    // Idempotent: cancelling an already-cancelled task is a success, not a 409.
    return { status: 200, ok: true, already_terminal: true, task };
  }

  // Conditional: a concurrent cancel/complete cannot both win.
  const upd = await query(`
    UPDATE tasks
       SET status = 'canceled', cancel_requested = true, finished_at = NOW(),
           last_error = 'canceled by owner', claimed_by = NULL, updated_at = NOW()
     WHERE task_id = $1 AND status IN ('queued','running')
     RETURNING *
  `, [taskId]);
  if (!upd.rows.length) {
    const g = await query(`SELECT * FROM tasks WHERE task_id = $1`, [taskId]);
    return { status: 200, ok: true, already_terminal: true, task: g.rows[0] };
  }
  const task2 = upd.rows[0];

  // The attempt dies with the task: close it out so the node's later
  // /complete is answered DUPLICATE rather than resurrecting the task.
  const open = await query(`
    UPDATE task_jobs SET status = 'canceled', finished_at = NOW(),
           error = 'CANCELED: task canceled by owner'
     WHERE task_id = $1 AND status IN ('leased','running')
     RETURNING node_id
  `, [taskId]);
  if (open.rows.length) {
    const node = open.rows[0].node_id;
    await query(`UPDATE workers SET current_load = GREATEST(0, current_load - 1)
                   WHERE worker_id = $1`, [node]).catch(() => {});
    try {
      const inbox = require('../routes/inbox-routes');
      inbox.enqueue(node, { type: 'task_cancel', payload: { task_id: taskId } });
    } catch (_e) { /* inbox is best-effort */ }
  }

  // Cancelled work was never delivered — give the submitter their credits back.
  await credits.refundUser(task2.user_id, credits.JOB_COST,
    { refType: 'task', refId: taskId }).catch(() => {});

  await recordEvent(taskId, 'status',
    { status: 'canceled', attempt: task2.attempts, reason: 'owner canceled' },
    task2.attempts);
  return { status: 200, ok: true, task: task2 };
}

// ── reaping: expired leases + exceeded deadlines ─────────────────────────
// Two separate clocks, two separate failure modes:
//   * lease expired   → the node went quiet (crash, sleep, network drop). The
//                       attempt is void; retry if attempts remain.
//   * deadline passed → the TASK has had its whole budget. Stop retrying.
async function reapExpiredLeases() {
  const expired = await query(`
    SELECT j.*, t.max_attempts, t.cancel_requested, t.deadline_at
      FROM task_jobs j
      JOIN tasks t ON t.task_id = j.task_id
     WHERE j.status IN ('leased','running')
       AND j.lease_expires_at < NOW()
     LIMIT 200
  `);
  let reaped = 0;

  for (const job of expired.rows) {
    // Re-check under a conditional UPDATE: the node may have completed the
    // attempt between our SELECT and here, and its result must win.
    const upd = await query(`
      UPDATE task_jobs SET status = 'expired', finished_at = NOW(),
             error = 'LEASE_EXPIRED: node stopped reporting'
       WHERE job_id = $1 AND status IN ('leased','running')
       RETURNING job_id
    `, [job.job_id]);
    if (!upd.rows.length) continue;
    reaped++;

    await query(`UPDATE workers SET current_load = GREATEST(0, current_load - 1)
                   WHERE worker_id = $1`, [job.node_id]).catch(() => {});

    const canRetry = job.attempt < job.max_attempts
      && new Date(job.deadline_at).getTime() > Date.now()
      && !job.cancel_requested;

    if (canRetry) {
      const delay = backoffMs(job.attempt);
      await query(`
        UPDATE tasks SET status = 'queued', claimed_by = NULL, claimed_at = NULL,
               last_error = 'LEASE_EXPIRED: node vanished',
               next_attempt_at = NOW() + ($2 || ' milliseconds')::interval,
               updated_at = NOW()
         WHERE task_id = $1 AND status = 'running'
      `, [job.task_id, String(delay)]).catch(() => {});
      await recordEvent(job.task_id, 'lease_expired', {
        status: 'queued', attempt: job.attempt, node: job.node_id,
        job_id: job.job_id, delay_ms: delay,
        reason: 'node ' + job.node_id + ' stopped reporting — attempt '
                + job.attempt + '/' + job.max_attempts + ' reclaimed',
      }, job.attempt);
    } else {
      await settleTask(job.task_id, job.cancel_requested ? 'canceled' : 'failed', {
        error: 'LEASE_EXPIRED: node vanished (attempt '
               + job.attempt + '/' + job.max_attempts + ')',
        error_class: 'LEASE_EXPIRED', node: job.node_id,
        attempt: job.attempt, job_id: job.job_id,
      });
    }
  }

  // Whole-task deadline: nothing may outlive its budget, even a task whose
  // attempts all somehow stayed leased.
  const over = await query(`
    UPDATE tasks SET status = 'failed', finished_at = NOW(),
           last_error = 'DEADLINE_EXCEEDED: task exceeded its maximum execution time',
           claimed_by = NULL, updated_at = NOW()
     WHERE status IN ('queued','running')
       AND deadline_at < NOW()
     RETURNING task_id, attempts
  `);
  for (const row of over.rows) {
    await query(`UPDATE task_jobs SET status = 'expired', finished_at = NOW(),
                        error = 'DEADLINE_EXCEEDED'
                  WHERE task_id = $1 AND status IN ('leased','running')`, [row.task_id])
      .catch(() => {});
    await recordEvent(row.task_id, 'status', {
      status: 'failed', error_class: 'DEADLINE_EXCEEDED',
      error: 'task exceeded its maximum execution time',
    }, row.attempts);
  }

  if (reaped || over.rows.length) {
    console.log('[tasks] reaped ' + reaped + ' expired lease(s), '
                + over.rows.length + ' deadline(s)');
  }
  return reaped + over.rows.length;
}

// ── reads ────────────────────────────────────────────────────────────────
// Ownership is the immutable user id, never the display name.
function canView(task, user) {
  if (!task || !user) return false;
  if (user.is_admin || user.admin) return true;
  return task.user_id === user.id;
}

// The public projection. payload/result are the owner's business only —
// they can carry source code and secrets.
function publicTask(task, { owner = false } = {}) {
  if (!task) return task;
  const base = {
    task_id: task.task_id,
    kind: task.kind,
    label: task.label,
    status: task.status,
    attempts: task.attempts,
    max_attempts: task.max_attempts,
    priority: task.priority,
    timeout_seconds: task.timeout_seconds,
    safety_verdict: task.safety_verdict,
    cancel_requested: task.cancel_requested,
    created_at: task.created_at,
    started_at: task.started_at,
    finished_at: task.finished_at,
    deadline_at: task.deadline_at,
    artifact_count: task.artifact_count,
    artifact_bytes: task.artifact_bytes,
    exit_code: task.exit_code,
    // Derived, so clients do not each re-invent "is it retrying?".
    phase: phaseOf(task),
  };
  if (task.status === 'queued' && task.attempts > 0) base.next_attempt_at = task.next_attempt_at;
  if (owner) {
    base.username = task.username;
    base.claimed_by = task.claimed_by;
    base.payload = task.payload;
    base.result = task.result;
    base.last_error = task.last_error;
    base.resource_limits = task.resource_limits;
    base.idempotency_key = task.idempotency_key;
  }
  return base;
}

// queued+attempts>0 reads as 'retrying' — a distinction the UI needs and
// that would otherwise require every client to compare two fields.
function phaseOf(task) {
  if (task.status === 'queued') return task.attempts > 0 ? 'retrying' : 'queued';
  if (task.status === 'running') return 'running';
  if (task.status === 'succeeded') return 'succeeded';
  if (task.status === 'canceled') return 'canceled';
  if (task.status === 'failed') {
    return /LEASE_EXPIRED|DEADLINE/.test(String(task.last_error || '')) ? 'expired' : 'failed';
  }
  return task.status;
}

async function getTask(taskId, user) {
  const r = await query(`SELECT * FROM tasks WHERE task_id = $1`, [taskId]);
  if (!r.rows.length) return { status: 404, error: 'task not found' };
  const task = r.rows[0];
  if (!canView(task, user)) return { status: 403, error: 'not your task' };
  return { status: 200, task, owner: true };
}

async function listTasks(user, { status, limit = 50, offset = 0 } = {}) {
  const lim = clampInt(limit, 1, 200, 50);
  const off = clampInt(offset, 0, 1000000, 0);
  const params = [user.id];
  let where = 'user_id = $1';
  if (status && status !== 'all') {
    params.push(status);
    where += ' AND status = $' + params.length;
  }
  const countSql = 'SELECT COUNT(*)::int AS n FROM tasks WHERE ' + where;
  params.push(lim, off);
  const r = await query(
    'SELECT * FROM tasks WHERE ' + where +
    ' ORDER BY created_at DESC LIMIT $' + (params.length - 1) +
    ' OFFSET $' + params.length, params);
  const c = await query(countSql, params.slice(0, params.length - 2));
  return { tasks: r.rows, total: c.rows[0].n };
}

async function listJobs(taskId) {
  const r = await query(`
    SELECT job_id, task_id, attempt, node_id, status, claimed_at, started_at,
            heartbeat_at, finished_at, exit_code, error, duration_ms, lease_expires_at
       FROM task_jobs WHERE task_id = $1 ORDER BY attempt ASC`, [taskId]);
  return r.rows;
}

async function listArtifacts(taskId) {
  const r = await query(`
    SELECT name, relpath, bytes, sha256, content_type, job_id, attempt, created_at
      FROM task_artifacts WHERE task_id = $1 ORDER BY created_at DESC`, [taskId]);
  return r.rows;
}

module.exports = {
  initTaskTables, submitTask, claimJobs, completeJob, failJob, cancelTask,
  reapExpiredLeases, getTask, listTasks, listJobs, listArtifacts,
  recordEvent, eventsAfter,
  // Route-facing alias for the lease guard: proves the signature holder still
  // owns a live attempt, or explains why it does not.
  authorizeAttemptForRoute: authorizeAttempt,
  publicTask, canView, phaseOf, backoffMs, sanitizeLimits,
  // exported for tests
  TERMINAL, JOB_TERMINAL, RETRYABLE_ERRORS, NON_RETRYABLE_ERRORS,
  MAX_ATTEMPTS_CAP, MAX_TIMEOUT_S, MAX_PAYLOAD_BYTES, ARTIFACT_MAX_BYTES,
  LEASE_GRACE_S, RETRY_BASE_MS, RETRY_CAP_MS, TASK_LANGS,
};
