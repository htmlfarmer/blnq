const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { query, asyncHandler } = require('../lib/config');
const { getWorker, verifySignature, requireWorkerSignature } = require('../lib/workerAuth');

const router = express.Router();

const registerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.BLNQ_REGISTER_RATE || '120', 10),
  standardHeaders: true, legacyHeaders: false,
  message: { error: 'too many worker registrations from this IP' }
});

async function initWorkerTables() {
  await query(`
    CREATE TABLE IF NOT EXISTS workers (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      worker_id VARCHAR(100) UNIQUE NOT NULL,
      hostname VARCHAR(255) NOT NULL,
      ip_address VARCHAR(45),
      last_seen TIMESTAMP DEFAULT NOW(),
      max_parallel INTEGER DEFAULT 2,
      current_load INTEGER DEFAULT 0,
      is_active BOOLEAN DEFAULT true,
      tags TEXT[] DEFAULT '{}',
      version VARCHAR(32),
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  // Idempotent migration for existing installs (pre-version-column).
  await query(`ALTER TABLE workers ADD COLUMN IF NOT EXISTS version VARCHAR(32)`);
  // Distributed-compute security + capability surface (idempotent).
  await query(`ALTER TABLE workers ADD COLUMN IF NOT EXISTS auth_token TEXT`);
  await query(`ALTER TABLE workers ADD COLUMN IF NOT EXISTS hw_id VARCHAR(120)`);
  await query(`ALTER TABLE workers ADD COLUMN IF NOT EXISTS client VARCHAR(120)`);
  await query(`ALTER TABLE workers ADD COLUMN IF NOT EXISTS platform VARCHAR(20)`);
  await query(`ALTER TABLE workers ADD COLUMN IF NOT EXISTS os_user VARCHAR(120)`);
  await query(`ALTER TABLE workers ADD COLUMN IF NOT EXISTS capabilities TEXT[] DEFAULT '{}'`);
  await query(`ALTER TABLE workers ADD COLUMN IF NOT EXISTS languages TEXT[] DEFAULT '{}'`);
  await query(`ALTER TABLE workers ADD COLUMN IF NOT EXISTS metrics JSONB`);
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_workers_auth_token ON workers(auth_token) WHERE auth_token IS NOT NULL`);
  await query(`
    CREATE TABLE IF NOT EXISTS jobs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      job_id VARCHAR(100) UNIQUE NOT NULL,
      username VARCHAR(100) NOT NULL,
      script_name VARCHAR(255) NOT NULL,
      script_content TEXT NOT NULL,
      stdin_data TEXT,
      created_at TIMESTAMP DEFAULT NOW(),
      claimed_by VARCHAR(100),
      claimed_at TIMESTAMP,
      started_at TIMESTAMP,
      finished_at TIMESTAMP,
      status VARCHAR(50) DEFAULT 'pending',
      exit_code INTEGER,
      output_text TEXT,
      output_error TEXT,
      duration_ms INTEGER,
      priority INTEGER DEFAULT 0,
      timeout_seconds INTEGER DEFAULT 30,
      heartbeat_at TIMESTAMP
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS job_output (
      id SERIAL PRIMARY KEY,
      job_id VARCHAR(100) NOT NULL,
      line_number INTEGER DEFAULT 0,
      line_text TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  // jobs: language + link to the source scripts row (approved-script enforcement)
  await query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS language VARCHAR(32) DEFAULT 'python'`);
  await query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS script_id VARCHAR(32)`);
  await query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS interactive BOOLEAN DEFAULT false`);
  // Targeted runs: `blnq jobs submit --node yalla` → only that hostname may
  // claim (NULL = any worker, the default). Requested 2026-11-19 so an
  // operator can say "run THIS on MY machine" instead of shouting into the
  // queue and hoping.
  await query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS target_worker VARCHAR(160)`);
  // Security migration: jobs queued BEFORE claim-auth existed can't prove they
  // passed AI review — refuse to hand them to workers. 'running' jobs are left
  // alone so their holding worker can still report a result.
  await query(`
    UPDATE jobs
    SET status = 'cancelled', finished_at = NOW(),
        output_error = 'cancelled by 2026-09 security migration: pre-auth queued jobs are not runnable'
    WHERE status IN ('pending', 'claimed')
  `).then(r => { if (r.rowCount) console.log(`[jobs] security migration: cancelled ${r.rowCount} pre-auth queued job(s)`); })
     .catch(() => {});
  // Retirement: PERMANENT operator kill-switch (only /readmit lifts it).
  // Distinct from is_active=false, which a re-register silently undoes.
  await query(`ALTER TABLE workers ADD COLUMN IF NOT EXISTS retired_at TIMESTAMP`);
  await query(`CREATE INDEX IF NOT EXISTS idx_workers_worker_id ON workers(worker_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_jobs_pending ON jobs(status, priority DESC, created_at ASC) WHERE status = 'pending'`);
  await query(`CREATE INDEX IF NOT EXISTS idx_jobs_claimed ON jobs(claimed_by, status) WHERE status IN ('claimed', 'running')`);
  await query(`CREATE INDEX IF NOT EXISTS idx_job_output_job ON job_output(job_id, line_number)`);
}

initWorkerTables();

router.post('/register', registerLimiter, asyncHandler(async (req, res) => {
  const { hostname, ip_address, max_parallel = 2, tags = [], version = null,
          auth_token = null, hw_id = null, client = null, platform = null,
          os_user = null, capabilities = [], languages = [], metrics = null } = req.body;

  if (!hostname || typeof hostname !== 'string') {
    return res.status(400).json({ error: 'hostname required' });
  }
  if (hostname.length > 255) {
    return res.status(400).json({ error: 'hostname too long (max 255)' });
  }
  if (auth_token != null && (typeof auth_token !== 'string' || !/^[a-f0-9]{16,128}$/i.test(auth_token))) {
    return res.status(400).json({ error: 'auth_token must be 16-128 hex characters' });
  }
  if (ip_address != null && (typeof ip_address !== 'string' || ip_address.length > 45 ||
      !/^[0-9a-fA-F.:]+$/.test(ip_address))) {
    return res.status(400).json({ error: 'ip_address must be a valid IP literal' });
  }
  const asTextArray = v => Array.isArray(v)
    ? v.filter(x => typeof x === 'string').map(x => x.slice(0, 32)).slice(0, 32)
    : [];

  // Reconnect stability: a returning install (same token [+ hw_id]) keeps its
  // worker_id instead of churning out new rows on every restart.
  // If the request carries a logged-in session cookie, link this worker to the
  // account so the volunteer can EARN credits (§8 earn-while-you-volunteer).
  const userId = (req.user && req.user.id) || null;
  let workerId = null;
  if (auth_token) {
    const existing = hw_id
      ? await query('SELECT worker_id FROM workers WHERE auth_token = $1 AND hw_id = $2', [auth_token, hw_id])
      : await query('SELECT worker_id FROM workers WHERE auth_token = $1 AND hostname = $2', [auth_token, hostname]);
    if (existing.rows.length > 0) workerId = existing.rows[0].worker_id;
  }
  if (!workerId) workerId = `worker_${crypto.randomBytes(6).toString('hex')}`;

  // ── retirement gate: PERMANENT, operator-only re-admission ────────────
  // Unlike is_active=false (which a re-register silently undoes via the
  // ON CONFLICT below), a retired row refuses to come back — checked BEFORE
  // that upsert, which would otherwise flip is_active straight to true.
  // Matched on the worker row AND the machine's hw_id, because identity
  // survives a wiped state file: deleting ~/.local/share/blnq mints a fresh
  // auth_token, but the hardware id follows the silicon.
  const _retiredAt = async (cond, params) => {
    const r = await query(`SELECT retired_at FROM workers WHERE ${cond}`, params);
    return (r.rows[0] && r.rows[0].retired_at) ? r.rows[0].retired_at : null;
  };
  let retiredAt = await _retiredAt('worker_id = $1', [workerId]);
  if (!retiredAt && auth_token && hw_id)
    retiredAt = await _retiredAt('auth_token = $1 AND hw_id = $2', [auth_token, hw_id]);
  if (!retiredAt && auth_token)
    retiredAt = await _retiredAt('auth_token = $1 AND hostname = $2', [auth_token, hostname]);
  if (retiredAt) {
    return res.status(403).json({
      error: 'this node has been RETIRED by an operator — re-admission requires human action on the hub',
      code: 'NODE_RETIRED', retired_at: retiredAt,
    });
  }

  await query(`
    INSERT INTO workers (worker_id, hostname, ip_address, max_parallel, tags, version, last_seen,
                         auth_token, hw_id, client, platform, os_user, capabilities, languages, metrics, user_id)
    VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7, $8, $9, $10, $11, $12, $13, $14, $15)
    ON CONFLICT (worker_id) DO UPDATE SET
      hostname = EXCLUDED.hostname,
      ip_address = EXCLUDED.ip_address,
      max_parallel = EXCLUDED.max_parallel,
      tags = EXCLUDED.tags,
      version = EXCLUDED.version,
      last_seen = NOW(),
      is_active = true,
      auth_token = COALESCE(EXCLUDED.auth_token, workers.auth_token),
      hw_id = COALESCE(EXCLUDED.hw_id, workers.hw_id),
      client = EXCLUDED.client,
      platform = EXCLUDED.platform,
      os_user = EXCLUDED.os_user,
      capabilities = EXCLUDED.capabilities,
      languages = EXCLUDED.languages,
      metrics = EXCLUDED.metrics,
      user_id = COALESCE(EXCLUDED.user_id, workers.user_id)
  `, [workerId, hostname.slice(0, 255), ip_address || null,
      Math.max(1, Math.min(parseInt(max_parallel, 10) || 2, 64)),
      asTextArray(tags), (version == null ? null : String(version).slice(0, 32)),
      auth_token, hw_id == null ? null : String(hw_id).slice(0, 120),
      client == null ? null : String(client).slice(0, 120),
      platform == null ? null : String(platform).slice(0, 20),
      os_user == null ? null : String(os_user).slice(0, 120),
      asTextArray(capabilities), asTextArray(languages), metrics, userId]);

  res.json({ worker_id: workerId, message: 'Worker registered', signed_mode: !!auth_token });
}));

router.post('/heartbeat', asyncHandler(async (req, res) => {
  const { worker_id, current_load, version, metrics = null, capabilities = null, languages = null } = req.body;

  if (!worker_id) {
    return res.status(400).json({ error: 'worker_id required' });
  }
  const worker = await getWorker(worker_id);
  if (!worker) return res.status(404).json({ error: 'Worker not found' });
  if (worker.retired_at) {
    return res.status(403).json({ error: 'node retired by an operator — re-admission requires human action',
                                  code: 'NODE_RETIRED' });
  }
  if (process.env.BLNQ_REQUIRE_JOB_AUTH !== '0') {
    // A worker that registered without a token cannot be distinguished from an
    // impostor, so refuse to let anyone mutate its load/capabilities.
    if (!worker.auth_token) {
      return res.status(401).json({ error: 'worker has no auth token — re-register to sign requests' });
    }
    const v = verifySignature(req, worker.auth_token);
    if (!v.ok) return res.status(401).json({ error: 'signature check failed: ' + v.reason });
  }

  await query(`
    UPDATE workers SET last_seen = NOW(), current_load = $2, version = COALESCE($3, version),
                       metrics = COALESCE($4::jsonb, metrics),
                       capabilities = COALESCE($5, capabilities),
                       languages = COALESCE($6, languages)
    WHERE worker_id = $1
  `, [worker_id, current_load || 0, version ?? null,
      metrics ? JSON.stringify(metrics) : null, capabilities, languages]);

  res.json({ ok: true });
}));

router.get('/list', asyncHandler(async (req, res) => {
  const result = await query(`
    SELECT worker_id, hostname, ip_address, max_parallel, current_load,
           is_active, tags, version, platform, languages, capabilities,
           COALESCE(reputation,0) AS reputation,
           COALESCE(success_count,0) AS success_count,
           COALESCE(fail_count,0) AS fail_count,
           last_seen, created_at,
           EXTRACT(EPOCH FROM (NOW() - last_seen)) as seconds_since_seen
    FROM workers
    ORDER BY is_active DESC, last_seen DESC
  `);

  const workers = result.rows.map(w => ({
    ...w,
    // Which jail this node runs foreign code in. 'legacy' = pre-tier client
    // (unknown — it may have no jail at all); 'rlimit' = advertised no-jail.
    sandbox: (w.capabilities || []).includes('sandbox-docker-v1') ? 'docker'
      : (w.capabilities || []).includes('sandbox-bwrap-v2') ? 'bwrap'
      : (w.capabilities || []).includes('sandbox-bwrap-v1') ? 'bwrap'
      : (w.capabilities || []).some(c => String(c).startsWith('sandbox-rlimit')) ? 'rlimit'
      : 'legacy',
    // Can this node's jail hide the host filesystem from job code? docker
    // always could (read-only rootfs); bwrap only since sandbox-bwrap-v2
    // (v1 ran `--ro-bind / /` — audit 2026-11-19). 'legacy' = unknown = no.
    fs_jailed: (w.capabilities || []).includes('sandbox-docker-v1')
      || (w.capabilities || []).includes('sandbox-bwrap-v2'),
    is_online: w.seconds_since_seen < 90,   // agents heartbeat ~every 50s
                                             // (inbox long-poll between), so a
                                             // 30s window marked healthy nodes
                                             // "offline" half the time
    can_claim: w.is_active && w.current_load < w.max_parallel,
    // Derived from the register payload: the CLI advertises `exec-jobs-v1`
    // only when `blnq volunteer on` is set. Without this a visitor sees a
    // node that is online, active and idle, with no way to tell that it is
    // simply not volunteering — which looks like a broken network.
    volunteers: (w.capabilities || []).includes('exec-jobs-v1'),
  }));

  res.json({ workers });
}));

// Deregistration used to be wide open: any anonymous caller could deactivate any
// volunteer (and the worker list is public), which stops the whole collective —
// heartbeats do not re-activate a worker, only a fresh register does.
// Now: the worker itself (valid HMAC signature) or an operator token.
function requireWorkerOrAdmin(req, res, next) {
  const adminToken = process.env.BLNQ_ADMIN_TOKEN;
  const got = (req.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (adminToken && got === adminToken) return next();
  return requireWorkerSignature('workerId')(req, res, next);
}

router.delete('/:workerId', requireWorkerOrAdmin, asyncHandler(async (req, res) => {
  const { workerId } = req.params;

  const r = await query(
    `UPDATE workers SET is_active = false, current_load = 0 WHERE worker_id = $1 RETURNING worker_id`,
    [workerId]);
  if (r.rows.length === 0) return res.status(404).json({ error: 'Worker not found' });
  res.json({ ok: true });
}));

// Re-enable a node an operator deactivated (same guard as DELETE). Deactivation
// is the security kill-switch: no nudges, and every signed operation 403s via
// workerAuth's is_active check. Reactivation normally happens only when the
// node re-registers (restart) — an operator fix shouldn't require that.
router.post('/:workerId/activate', requireWorkerOrAdmin, asyncHandler(async (req, res) => {
  const { workerId } = req.params;
  const r = await query(
    `UPDATE workers SET is_active = true WHERE worker_id = $1 RETURNING worker_id`,
    [workerId]);
  if (r.rows.length === 0) return res.status(404).json({ error: 'Worker not found' });
  res.json({ ok: true, activated: true, worker_id: r.rows[0].worker_id });
}));

router.get('/:workerId/jobs', asyncHandler(async (req, res) => {
  const { workerId } = req.params;

  const result = await query(`
    SELECT * FROM jobs
    WHERE claimed_by = $1 AND status IN ('claimed', 'running')
    ORDER BY claimed_at DESC
  `, [workerId]);

  res.json({ jobs: result.rows });
}));

module.exports = { router, initWorkerTables };
