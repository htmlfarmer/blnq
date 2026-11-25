-- 003_tasks.sql — the /v1 task queue (tasks, attempts, event log, artifacts).
--
-- This file is the READABLE copy of the DDL. The authoritative, idempotent
-- version lives in api/services/taskQueue.js::initTaskTables() and runs at
-- boot (same pattern as routes/workers.js::initWorkerTables). Keep both in
-- sync — tests/test_task_queue.js asserts they agree on column names.
--
-- Design notes (why this is not just the old `jobs` table):
--   * A TASK is the user-visible unit of work; a JOB is one ATTEMPT at it.
--     Retries therefore create a new job row instead of overwriting history.
--   * Leases are explicit (task_jobs.lease_expires_at) rather than inferred
--     from heartbeat_at, so an expired lease can be reaped without guessing.
--   * task_events is a persistent, replayable log: SSE clients that connect
--     late (or reconnect) resume from `id > Last-Event-ID` instead of losing
--     everything produced before they arrived.
--   * At-least-once delivery: a node may deliver the same completion twice.
--     Every terminal transition is a conditional UPDATE guarded by
--     lease_token, so the second delivery is a no-op that returns 200 with
--     `duplicate: true` — never a double-count, never a double-pay.

-- ── tasks: the user-visible unit ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS tasks (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Public handle. `tsk_` prefix + 12 random bytes, so an id is obviously
    -- a task and is unguessable (same reasoning as jobs.job_id).
    task_id VARCHAR(100) UNIQUE NOT NULL,
    user_id UUID NOT NULL,
    username VARCHAR(100) NOT NULL,
    -- What the task does. 'exec' runs code on a volunteer node; the column is
    -- free-form so a future 'http'/'render' kind does not need a migration.
    kind VARCHAR(32) NOT NULL DEFAULT 'exec',
    label VARCHAR(255),
    -- Caller-supplied input. Stripped from every public response.
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(32) NOT NULL DEFAULT 'queued',
    -- attempts counts STARTED attempts; a task is done when attempts =
    -- max_attempts and the last one failed. Incremented at claim time, so a
    -- crashed claim still consumed its attempt (it had its chance to run).
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    priority INTEGER NOT NULL DEFAULT 0,
    -- Per-attempt wall clock cap, enforced by the node AND by lease expiry.
    timeout_seconds INTEGER NOT NULL DEFAULT 300,
    -- Whole-task wall clock cap from submit. Enforced by the reaper: a task
    -- that somehow stays alive past deadline_at is failed, not retried.
    deadline_at TIMESTAMPTZ NOT NULL,
    -- Earliest time the next attempt may be claimed (retry backoff).
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resource_limits JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- Server-assigned, not caller-assigned: the caller only supplies the
    -- KEY. See the partial unique index below.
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
    -- Only meaningful for 'exec': the AI safety verdict recorded at submit.
    safety_verdict VARCHAR(32),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Duplicate-job protection. The SAME key from the SAME user always maps to
-- the SAME task: a retried POST (network blip, client timeout) must not queue
-- a second copy of the work. Scoped per user so two users may both use "nightly".
CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_idem
    ON tasks(user_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- The claim query: queued, ready now, not past its deadline.
CREATE INDEX IF NOT EXISTS idx_tasks_claim
    ON tasks(priority DESC, created_at ASC)
    WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS idx_tasks_user
    ON tasks(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_status
    ON tasks(status, finished_at);

-- ── task_jobs: one row per ATTEMPT ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS task_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id VARCHAR(100) UNIQUE NOT NULL,
    task_id VARCHAR(100) NOT NULL,
    attempt INTEGER NOT NULL,
    -- The node that holds this attempt.
    node_id VARCHAR(100) NOT NULL,
    -- HMAC-signed capability: completing/failing requires presenting it, so a
    -- node that lost the claim (lease expired, task re-queued) cannot report
    -- a result for work it no longer owns. This is the at-least-once guard.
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
);

-- At most ONE live attempt per task: two nodes cannot both be running the
-- same task, even across a race in the claim query.
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_jobs_live
    ON task_jobs(task_id)
    WHERE status IN ('leased', 'running');
CREATE INDEX IF NOT EXISTS idx_task_jobs_node
    ON task_jobs(node_id, status);
CREATE INDEX IF NOT EXISTS idx_task_jobs_lease
    ON task_jobs(lease_expires_at)
    WHERE status IN ('leased', 'running');

-- ── task_events: replayable progress log ─────────────────────────────────
-- Append-only. `id` doubles as the SSE cursor: clients send Last-Event-ID
-- (or ?after=) and get everything they missed.
CREATE TABLE IF NOT EXISTS task_events (
    id BIGSERIAL PRIMARY KEY,
    task_id VARCHAR(100) NOT NULL,
    -- status | progress | output | retry | artifact | lease_expired | canceled
    type VARCHAR(40) NOT NULL,
    attempt INTEGER,
    data JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_task_events_task
    ON task_events(task_id, id);

-- ── task_artifacts: results the node produced ────────────────────────────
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
);
-- Re-uploading the same name on a retry REPLACES the old row rather than
-- stacking duplicates (at-least-once delivery of the same artifact).
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_artifacts_name
    ON task_artifacts(task_id, name);
CREATE INDEX IF NOT EXISTS idx_task_artifacts_task
    ON task_artifacts(task_id, created_at DESC);
