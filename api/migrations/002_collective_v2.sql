-- 002_collective_v2.sql — mirrors api/lib/migrate.js for fresh installs.
-- (The server also runs these idempotently at boot, so this file is optional.)

ALTER TABLE jobs   ADD COLUMN IF NOT EXISTS secrets_enc TEXT;
ALTER TABLE jobs   ADD COLUMN IF NOT EXISTS artifacts JSONB DEFAULT '[]'::jsonb;
ALTER TABLE jobs   ADD COLUMN IF NOT EXISTS artifact_bytes INTEGER DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_jobs_claimed_time ON jobs(claimed_by, claimed_at);

ALTER TABLE workers ADD COLUMN IF NOT EXISTS success_count INTEGER DEFAULT 0;
ALTER TABLE workers ADD COLUMN IF NOT EXISTS fail_count INTEGER DEFAULT 0;
ALTER TABLE workers ADD COLUMN IF NOT EXISTS reputation INTEGER DEFAULT 0;

ALTER TABLE users  ADD COLUMN IF NOT EXISTS credits INTEGER DEFAULT 500;

CREATE TABLE IF NOT EXISTS run_ip_usage (
  ip VARCHAR(45) NOT NULL,
  day DATE NOT NULL DEFAULT CURRENT_DATE,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ip, day)
);
