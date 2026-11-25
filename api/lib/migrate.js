// api/lib/migrate.js — idempotent schema migrations for the collective v2 features
// (secrets, artifacts, reputation, credits). Safe to run on every boot.
// Mirror: migrations/002_collective_v2.sql for fresh installs.

const { query } = require('./config');

const STARTING_CREDITS = parseInt(process.env.BLNQ_STARTING_CREDITS || '500', 10);

async function migrateCollectiveV2() {
  const steps = [
    // jobs: per-job secrets (AES-GCM) + artifact manifest
    [`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS secrets_enc TEXT`, 'jobs.secrets_enc'],
    [`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS artifacts JSONB DEFAULT '[]'::jsonb`, 'jobs.artifacts'],
    [`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS artifact_bytes INTEGER DEFAULT 0`, 'jobs.artifact_bytes'],
    // jobs: hourly claim quota lookups
    [`CREATE INDEX IF NOT EXISTS idx_jobs_claimed_time ON jobs(claimed_by, claimed_at)`, 'idx_jobs_claimed_time'],
    // workers: reputation + outcome counters + sandbox info
    [`ALTER TABLE workers ADD COLUMN IF NOT EXISTS success_count INTEGER DEFAULT 0`, 'workers.success_count'],
    [`ALTER TABLE workers ADD COLUMN IF NOT EXISTS fail_count INTEGER DEFAULT 0`, 'workers.fail_count'],
    [`ALTER TABLE workers ADD COLUMN IF NOT EXISTS reputation INTEGER DEFAULT 0`, 'workers.reputation'],
    // users: container/compute credits
    [`ALTER TABLE users ADD COLUMN IF NOT EXISTS credits INTEGER DEFAULT ${STARTING_CREDITS}`, 'users.credits'],
    // workers: account link (earn-while-you-volunteer) + rolling earnings window
    [`ALTER TABLE workers ADD COLUMN IF NOT EXISTS user_id VARCHAR(100)`, 'workers.user_id'],
    [`ALTER TABLE workers ADD COLUMN IF NOT EXISTS earned_credits INTEGER DEFAULT 0`, 'workers.earned_credits'],
    [`ALTER TABLE workers ADD COLUMN IF NOT EXISTS earned_window_start TIMESTAMP`, 'workers.earned_window_start'],
    // anonymous hub-run daily quota per IP
    [`CREATE TABLE IF NOT EXISTS run_ip_usage (
       ip VARCHAR(45) NOT NULL,
       day DATE NOT NULL DEFAULT CURRENT_DATE,
       count INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY (ip, day)
     )`, 'run_ip_usage'],
    // love/appreciation for scripts (one heart per user per script)
    [`CREATE TABLE IF NOT EXISTS script_loves (
       script_id VARCHAR(32) NOT NULL REFERENCES scripts(id) ON DELETE CASCADE,
       user_id VARCHAR(100) NOT NULL,
       created_at TIMESTAMP DEFAULT NOW(),
       PRIMARY KEY (script_id, user_id)
     )`, 'script_loves'],
    [`ALTER TABLE scripts ADD COLUMN IF NOT EXISTS love_count INTEGER DEFAULT 0`, 'scripts.love_count'],
    [`CREATE INDEX IF NOT EXISTS idx_script_loves_user ON script_loves(user_id)`, 'idx_script_loves_user'],
    [`CREATE INDEX IF NOT EXISTS idx_script_loves_time ON script_loves(created_at)`, 'idx_script_loves_time'],

    // ── audit fixes (2026-09) ─────────────────────────────────────────────
    // edits: the approve/reject handlers UPDATE these columns; without them every
    // moderation action 500s.
    [`ALTER TABLE edits ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP`, 'edits.reviewed_at'],
    [`ALTER TABLE edits ADD COLUMN IF NOT EXISTS reviewer_id VARCHAR(100)`, 'edits.reviewer_id'],
    [`ALTER TABLE edits ADD COLUMN IF NOT EXISTS reviewer_note TEXT`, 'edits.reviewer_note'],

    // jobs: ownership must be a stable user id, not a display name (names are
    // neither unique nor immutable, so name-based checks are impersonable).
    [`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS user_id VARCHAR(100)`, 'jobs.user_id'],
    [`CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs(user_id)`, 'idx_jobs_user'],
    [`CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at DESC)`, 'idx_jobs_created'],

    // credits ledger: every balance mutation writes exactly one row. The UNIQUE
    // idempotency_key is what makes "award the same reward twice" impossible at
    // the database level, and balance_after makes the ledger independently
    // reconcilable against users.credits.
    [`CREATE TABLE IF NOT EXISTS credit_events (
       id BIGSERIAL PRIMARY KEY,
       user_id VARCHAR(100) NOT NULL,
       delta INTEGER NOT NULL,
       balance_after INTEGER,
       reason VARCHAR(64) NOT NULL,
       ref_type VARCHAR(32),
       ref_id VARCHAR(128),
       idempotency_key VARCHAR(191) UNIQUE,
       actor VARCHAR(128),
       created_at TIMESTAMP DEFAULT NOW()
     )`, 'credit_events'],
    [`CREATE INDEX IF NOT EXISTS idx_credit_events_user ON credit_events(user_id, created_at DESC)`,
     'idx_credit_events_user'],
    [`CREATE INDEX IF NOT EXISTS idx_credit_events_reason ON credit_events(reason, created_at DESC)`,
     'idx_credit_events_reason'],

    // user_files: 5 GB per file is allowed by the uploader but INT caps at ~2.1 GB.
    [`ALTER TABLE user_files ALTER COLUMN size_bytes TYPE BIGINT`, 'user_files.size_bytes'],
    [`ALTER TABLE quick_uploads ALTER COLUMN file_size TYPE BIGINT`, 'quick_uploads.file_size'],
    [`CREATE INDEX IF NOT EXISTS idx_user_files_lookup ON user_files(username, filename)`,
     'idx_user_files_lookup'],

    // users: registration enforces uniqueness in app code only, which races.
    [`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique ON users(LOWER(email)) WHERE email IS NOT NULL`,
     'idx_users_email_unique'],

    // Seed an opening-balance ledger row for every pre-existing account so that
    // sum(credit_events.delta) === users.credits from this point forward.
    [`INSERT INTO credit_events (user_id, delta, balance_after, reason, ref_type, idempotency_key)
      SELECT u.id, COALESCE(u.credits, 0), COALESCE(u.credits, 0), 'opening-balance', 'migration',
             'opening:' || u.id
        FROM users u
       WHERE NOT EXISTS (SELECT 1 FROM credit_events e WHERE e.user_id = u.id)`,
     'credit_events.opening_balances'],
  ];
  for (const [sql, label] of steps) {
    try {
      await query(sql);
    } catch (err) {
      console.error(`[migrate] ${label} failed: ${err.message}`);
    }
  }
  console.log('[migrate] collective v2 schema ready');
}

// ── trust layer ────────────────────────────────────────────────────────────
// Signed attestations: who scanned it, who ran it, what happened. See
// docs/TRUST-PLAN.md. Idempotent, safe to run every boot.
async function migrateTrustLayer() {
  const steps = [
    // principal registry — principal_id is derived from the public key, so the
    // id column is self-certifying and cannot be claimed without the key.
    [`CREATE TABLE IF NOT EXISTS principals (
       principal_id VARCHAR(40) PRIMARY KEY,
       public_key TEXT NOT NULL,
       role VARCHAR(16) NOT NULL CHECK (role IN ('requester','validator','runner','hub')),
       name VARCHAR(128),
       source VARCHAR(64),
       user_id VARCHAR(100),
       is_active BOOLEAN NOT NULL DEFAULT TRUE,
       created_at TIMESTAMP DEFAULT NOW(),
       last_seen_at TIMESTAMP
     )`, 'principals'],
    [`CREATE UNIQUE INDEX IF NOT EXISTS idx_principals_pubkey ON principals(public_key)
     WHERE is_active = TRUE`, 'idx_principals_pubkey'],
    // Separate X25519 encryption key for the P2P relay. Kept apart from the
    // Ed25519 signing key on purpose: one key material used for both signing and
    // key agreement is a cross-protocol hazard.
    [`ALTER TABLE principals ADD COLUMN IF NOT EXISTS p2p_public_key TEXT`,
     'principals.p2p_public_key'],
    [`CREATE INDEX IF NOT EXISTS idx_principals_role ON principals(role, is_active)`,
     'idx_principals_role'],
    // Key replacement history. The active principal owns the current key;
    // retired principals keep their public key so old attestations remain
    // independently verifiable after an immediate replacement.
    [`ALTER TABLE principals ADD COLUMN IF NOT EXISTS replaced_by VARCHAR(40)`,
     'principals.replaced_by'],
    [`ALTER TABLE principals ADD COLUMN IF NOT EXISTS replaced_at TIMESTAMP`,
     'principals.replaced_at'],
    [`ALTER TABLE principals ADD COLUMN IF NOT EXISTS key_version INTEGER NOT NULL DEFAULT 2`,
     'principals.key_version'],
    [`CREATE INDEX IF NOT EXISTS idx_principals_replaced_by ON principals(replaced_by)
     WHERE replaced_by IS NOT NULL`, 'idx_principals_replaced_by'],

    [`CREATE TABLE IF NOT EXISTS attestations (
       id BIGSERIAL PRIMARY KEY,
       attestation_id VARCHAR(80) NOT NULL UNIQUE,
       kind VARCHAR(24) NOT NULL,
       subject VARCHAR(64) NOT NULL,
       issuer VARCHAR(40) NOT NULL REFERENCES principals(principal_id),
       issued_at BIGINT NOT NULL,
       nonce VARCHAR(32) NOT NULL,
       body JSONB NOT NULL,
       signature TEXT NOT NULL,
       envelope TEXT NOT NULL,
       script_id VARCHAR(32),
       run_id VARCHAR(100),
       created_at TIMESTAMP DEFAULT NOW()
     )`, 'attestations'],

    // Replay guard: an envelope is (issuer, nonce). UNIQUE here means a captured
    // signature can never be recorded twice, which is what stops replay.
    [`CREATE UNIQUE INDEX IF NOT EXISTS idx_attestations_replay
        ON attestations(issuer, nonce)`, 'idx_attestations_replay'],
    [`CREATE INDEX IF NOT EXISTS idx_attestations_subject
        ON attestations(subject, kind)`, 'idx_attestations_subject'],
    [`CREATE INDEX IF NOT EXISTS idx_attestations_issuer
        ON attestations(issuer, created_at DESC)`, 'idx_attestations_issuer'],
    [`CREATE INDEX IF NOT EXISTS idx_attestations_script
        ON attestations(script_id) WHERE script_id IS NOT NULL`,
     'idx_attestations_script'],
    [`CREATE INDEX IF NOT EXISTS idx_attestations_run
        ON attestations(run_id) WHERE run_id IS NOT NULL`,
     'idx_attestations_run'],

    // One run.record per (runner, run). Without this a runner could re-file the
    // same completed job with a fresh nonce forever — the ledger is protected by
    // idempotency_key, but the attestation count feeding help_score would not be,
    // so the leaderboard could be inflated without doing any work.
    [`CREATE UNIQUE INDEX IF NOT EXISTS idx_attestations_run_once
        ON attestations(issuer, run_id)
        WHERE kind = 'run.record' AND run_id IS NOT NULL`,
     'idx_attestations_run_once'],

    // Compute ledger — one row per completed run, for the leaderboard and the
    // lyrz.org payout. idempotency_key mirrors credit_events so a redelivered
    // run.record can never pay twice.
    [`CREATE TABLE IF NOT EXISTS compute_ledger (
       id BIGSERIAL PRIMARY KEY,
       principal_id VARCHAR(40) NOT NULL REFERENCES principals(principal_id),
       run_id VARCHAR(100) NOT NULL,
       cpu_ms BIGINT NOT NULL DEFAULT 0,
       peak_rss_kb BIGINT NOT NULL DEFAULT 0,
       gpu_ms BIGINT NOT NULL DEFAULT 0,
       bytes_in BIGINT NOT NULL DEFAULT 0,
       bytes_out BIGINT NOT NULL DEFAULT 0,
       duration_ms BIGINT NOT NULL DEFAULT 0,
       exit_code INTEGER,
       status VARCHAR(24),
       lyrz_delta NUMERIC(18,6) NOT NULL DEFAULT 0,
       idempotency_key VARCHAR(191) NOT NULL UNIQUE,
       created_at TIMESTAMP DEFAULT NOW()
     )`, 'compute_ledger'],
    [`CREATE INDEX IF NOT EXISTS idx_compute_ledger_principal
        ON compute_ledger(principal_id, created_at DESC)`, 'idx_compute_ledger_principal'],
    [`CREATE INDEX IF NOT EXISTS idx_compute_ledger_created
        ON compute_ledger(created_at DESC)`, 'idx_compute_ledger_created'],
    // The sha256 of the code that was actually executed. Join it against
    // attestations to answer "did this runner mostly run SIGNED code?" — which is
    // the ranking the leaderboard needs. Without it, ranking safe runners is
    // guesswork.
    [`ALTER TABLE compute_ledger ADD COLUMN IF NOT EXISTS source_subject VARCHAR(64)`,
     'compute_ledger.source_subject'],
    [`CREATE INDEX IF NOT EXISTS idx_compute_ledger_source
        ON compute_ledger(source_subject) WHERE source_subject IS NOT NULL`,
     'idx_compute_ledger_source'],

    // ── node speed registry ───────────────────────────────────────────────
    // Self-reported, but each report is Ed25519-signed by the node's principal,
    // so machine A cannot publish numbers on machine B's behalf. Numbers only —
    // no IP is stored here beyond what rate limiting already sees.
    [`CREATE TABLE IF NOT EXISTS node_profiles (
       node_id     VARCHAR(120) PRIMARY KEY,
       principal_id VARCHAR(40),
       hardware    JSONB NOT NULL DEFAULT '{}'::jsonb,
       bench       JSONB NOT NULL DEFAULT '{}'::jsonb,
       bandwidth   JSONB NOT NULL DEFAULT '{}'::jsonb,
       latency     JSONB NOT NULL DEFAULT '{}'::jsonb,
       peers       JSONB NOT NULL DEFAULT '[]'::jsonb,
       updated_at  TIMESTAMP NOT NULL DEFAULT NOW(),
       created_at  TIMESTAMP NOT NULL DEFAULT NOW()
     )`, 'node_profiles'],
    [`CREATE INDEX IF NOT EXISTS idx_node_profiles_updated
        ON node_profiles(updated_at DESC)`, 'idx_node_profiles_updated'],
    // Coordinates rounded to ~1.1 km with the answering source recorded, and the
    // raw IP deliberately NOT stored here — this table backs a public map, so it
    // must never leak an address. See api/lib/geo.js for the source chain.
    [`ALTER TABLE node_profiles ADD COLUMN IF NOT EXISTS geo JSONB`, 'node_profiles.geo'],

    // What a run cost, and which code it was.
    // safety_ms: the AI review is 15-120s against ~2s of queue+execution, and
    //            it used to be invisible — it happened before created_at.
    // subject:   sha256 of the source, so a later pre-flight decision can find
    //            the EXACT historical cost of this exact script instead of a
    //            global median.
    [`ALTER TABLE runs ADD COLUMN IF NOT EXISTS safety_ms INTEGER`, 'runs.safety_ms'],
    [`ALTER TABLE runs ADD COLUMN IF NOT EXISTS subject VARCHAR(64)`, 'runs.subject'],

    // ── run idempotency (agents retry) ───────────────────────────────────
    // Credits were ALREADY idempotent in their own ledger, but every request
    // minted a fresh run UUID — so a flaky network still produced two runs and
    // two charges. The scope is part of the key: without it, two anonymous
    // callers picking the same key would see each other's runs (and PostgreSQL
    // ignores NULLs in unique indexes, so bare-NULL scoping would silently give
    // no protection at all).
    [`ALTER TABLE runs ADD COLUMN IF NOT EXISTS idem_scope VARCHAR(64) NOT NULL DEFAULT ''`,
     'runs.idem_scope'],
    [`ALTER TABLE runs ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(191) NOT NULL DEFAULT ''`,
     'runs.idempotency_key'],
    // read_token is returned exactly once, so a REPLAYED request needs it back —
    // stored encrypted rather than in the clear.
    [`ALTER TABLE runs ADD COLUMN IF NOT EXISTS read_token_enc TEXT`, 'runs.read_token_enc'],
    [`CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_idem
        ON runs(idem_scope, idempotency_key) WHERE idempotency_key <> ''`,
     'idx_runs_idem'],

    // ── run arguments ─────────────────────────────────────────────────────
    // `blnq script.py --json data.csv` needs two distinct channels:
    //   args  -> argv, so flags are flags (not stdin text)
    //   stdin -> the file's CONTENTS, not its path (passing the path handed
    //            the script a filename that does not exist in the sandbox)
    // Persisted because the re-run path (/api/run/:id/re) rebuilds the job
    // from the row alone — anything only held in req.body would vanish there.
    [`ALTER TABLE runs ADD COLUMN IF NOT EXISTS args JSONB`, 'runs.args'],
    [`CREATE INDEX IF NOT EXISTS idx_runs_subject ON runs(subject, created_at DESC)
        WHERE subject IS NOT NULL`, 'idx_runs_subject'],

    // ── P2P relay ────────────────────────────────────────────────────────
    // The hub stores CIPHERTEXT ONLY. `payload` is the signed envelope whose
    // `ct` field is AEAD-encrypted to the recipient's key — a database or
    // memory disclosure yields no readable message bodies, and `sender`/
    // `recipient` are the only metadata the hub learns (plus size and time).
    [`CREATE TABLE IF NOT EXISTS p2p_messages (
       id BIGSERIAL PRIMARY KEY,
       msg_id VARCHAR(80) NOT NULL UNIQUE,
       sender VARCHAR(40) NOT NULL,
       recipient VARCHAR(40) NOT NULL,
       type VARCHAR(24) NOT NULL,
       payload TEXT NOT NULL,
       bytes INTEGER NOT NULL DEFAULT 0,
       delivered_at TIMESTAMP,
       created_at TIMESTAMP DEFAULT NOW(),
       expires_at TIMESTAMP NOT NULL
     )`, 'p2p_messages'],
    // No NOW() in the predicate: index predicates must be IMMUTABLE and NOW()
    // is STABLE, so the partial index above was silently never created.
    [`CREATE INDEX IF NOT EXISTS idx_p2p_inbox
        ON p2p_messages(recipient, id)`,
     'idx_p2p_inbox'],
    [`CREATE INDEX IF NOT EXISTS idx_p2p_sender ON p2p_messages(sender, created_at DESC)`,
     'idx_p2p_sender'],
    [`CREATE INDEX IF NOT EXISTS idx_p2p_expiry ON p2p_messages(expires_at)`,
     'idx_p2p_expiry'],

    // ── script catalog: what the network actually runs ────────────────────
    // One row per DISTINCT piece of code, keyed by subject (= sha256 of the
    // source). Because the key is a hash of the bytes, a row can never go
    // stale: identical code always maps to the same row, and the stored code
    // can be re-hashed to prove it matches its own key.
    //
    // PRIVACY CONTRACT: this table holds CODE and counters only. stdin/stdout
    // — the data a script ran on — are never copied here, so a public
    // leaderboard can show what people run without exposing what they ran it
    // on. That is the whole point: share the code, keep the data private.
    [`CREATE EXTENSION IF NOT EXISTS pg_trgm`, 'pg_trgm'],
    [`CREATE TABLE IF NOT EXISTS script_catalog (
        subject       VARCHAR(64) PRIMARY KEY,
        language      VARCHAR(20) NOT NULL DEFAULT 'python',
        name          VARCHAR(255),
        summary       TEXT,
        category      VARCHAR(40) NOT NULL DEFAULT 'other',
        -- Space-separated, NOT TEXT[]: array_to_string/array::text are both
        -- STABLE, and a GENERATED column requires an IMMUTABLE expression.
        -- A plain string keeps tags searchable through the vector below.
        tags          TEXT NOT NULL DEFAULT '',
        code          TEXT NOT NULL,
        code_source   VARCHAR(20) NOT NULL DEFAULT 'run',
        run_count     BIGINT NOT NULL DEFAULT 0,
        runner_count  INTEGER NOT NULL DEFAULT 0,
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
        -- Weighted so a NAME match outranks a match buried in the source.
        -- Every function used here must be IMMUTABLE (concat, to_tsvector
        -- with a literal regconfig, setweight) — array_to_string is STABLE
        -- and silently rejected the whole column until it was removed.
        search_vector TSVECTOR GENERATED ALWAYS AS (
            setweight(to_tsvector('english', coalesce(name, '')), 'A') ||
            setweight(to_tsvector('english', coalesce(summary, '')), 'B') ||
            setweight(to_tsvector('english',
                category || ' ' || coalesce(tags, '')), 'C') ||
            setweight(to_tsvector('english', code), 'D')
        ) STORED
     )`, 'script_catalog'],
    [`CREATE INDEX IF NOT EXISTS idx_catalog_fts
        ON script_catalog USING GIN (search_vector)`, 'idx_catalog_fts'],
    // trigram index = typo-tolerant match on the name ("wordfrq" -> wordfreq)
    [`CREATE INDEX IF NOT EXISTS idx_catalog_name_trgm
        ON script_catalog USING GIN (name gin_trgm_ops)`, 'idx_catalog_name_trgm'],
    [`CREATE INDEX IF NOT EXISTS idx_catalog_runs
        ON script_catalog (run_count DESC, last_seen_at DESC)`, 'idx_catalog_runs'],
    [`CREATE INDEX IF NOT EXISTS idx_catalog_category
        ON script_catalog (category, run_count DESC)`, 'idx_catalog_category'],
    [`CREATE INDEX IF NOT EXISTS idx_catalog_lang
        ON script_catalog (language, run_count DESC)`, 'idx_catalog_lang'],
  ];

  for (const [sql, label] of steps) {
    try {
      await query(sql);
    } catch (err) {
      console.error(`[migrate] trust layer ${label} failed: ${err.message}`);
    }
  }

  // ── LYRz settlement bridge ────────────────────────────────────────────────
  // Links a local principal to their LYRz global_user_id so compute work can
  // be paid out in LYRz, and parks unsettled payouts in a retry queue.
  const lyrzSteps = [
    [`ALTER TABLE users ADD COLUMN IF NOT EXISTS lyrz_global_user_id VARCHAR(64)`,
      'users.lyrz_global_user_id'],
    [`CREATE INDEX IF NOT EXISTS idx_users_lyrz ON users(lyrz_global_user_id)
       WHERE lyrz_global_user_id IS NOT NULL`, 'idx_users_lyrz'],
    [`ALTER TABLE principals ADD COLUMN IF NOT EXISTS lyrz_global_user_id VARCHAR(64)`,
      'principals.lyrz_global_user_id'],
    [`CREATE INDEX IF NOT EXISTS idx_principals_lyrz ON principals(lyrz_global_user_id)
       WHERE lyrz_global_user_id IS NOT NULL`, 'idx_principals_lyrz'],
  ];

  for (const [sql, label] of lyrzSteps) {
    try {
      await query(sql);
    } catch (err) {
      console.error(`[migrate] lyrz bridge ${label} failed: ${err.message}`);
    }
  }
  console.log('[migrate] trust layer schema ready');
}

module.exports = { migrateCollectiveV2, migrateTrustLayer, STARTING_CREDITS };
