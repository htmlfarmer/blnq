const express = require('express');
const session = require('express-session');
const passport = require('passport');
const LocalStrategy = require('passport-local').Strategy;
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const GitHubStrategy = require('passport-github2').Strategy;
const FacebookStrategy = require('passport-facebook').Strategy;
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const RateLimit = require('express-rate-limit');
const compression = require('compression');
const cookieParser = require('cookie-parser');

// Optional local secrets (BLNQ_ADMIN_TOKEN, SESSION_SECRET, …). A missing
// .env is normal — dotenv is a no-op then. Loaded before anything reads env.
try { require('dotenv').config({ path: path.join(__dirname, '.env') }); } catch (_e) {}
// Single source of truth for the admin token = api/.env (AGENTS.md says so,
// and scripts/update-blnq-api.sh reads it from there). The systemd unit also
// has EnvironmentFile=/etc/default/blnq-api which may define a DIFFERENT
// BLNQ_ADMIN_TOKEN — and dotenv never overrides existing env, so .env's
// token silently became a dead letter (every documented curl got 401 while
// the process happily used the other value). Let .env win for THIS key and
// say so when the two disagree, so a mismatch is never invisible again.
try {
  const _envParsed = require('dotenv').parse(
    require('fs').readFileSync(path.join(__dirname, '.env')));
  if (_envParsed.BLNQ_ADMIN_TOKEN) {
    if (process.env.BLNQ_ADMIN_TOKEN
        && process.env.BLNQ_ADMIN_TOKEN !== _envParsed.BLNQ_ADMIN_TOKEN) {
      console.warn('[config] BLNQ_ADMIN_TOKEN differs between EnvironmentFile and '
        + 'api/.env — using api/.env (the documented source)');
    }
    process.env.BLNQ_ADMIN_TOKEN = _envParsed.BLNQ_ADMIN_TOKEN;
  }
} catch (_e) { /* no .env → EnvironmentFile value (if any) stands */ }

// Simple in-memory circuit breaker for AI endpoints
class CircuitBreaker {
  constructor(options = {}) {
    this.failureThreshold = options.failureThreshold || 5;
    this.resetTimeout = options.resetTimeout || 60000;
    this.state = 'CLOSED';
    this.failures = 0;
    this.lastFailureTime = null;
  }

  async execute(fn) {
    if (this.state === 'OPEN') {
      if (Date.now() - this.lastFailureTime > this.resetTimeout) {
        this.state = 'HALF_OPEN';
        console.log('[circuit-breaker] Moving to HALF_OPEN state');
      } else {
        throw new Error('Circuit breaker is OPEN - AI service temporarily unavailable');
      }
    }

    try {
      const result = await fn();
      this.onSuccess();
      return result;
    } catch (err) {
      this.onFailure();
      throw err;
    }
  }

  onSuccess() {
    if (this.state === 'HALF_OPEN') {
      console.log('[circuit-breaker] HALF_OPEN success - closing circuit');
    }
    this.failures = 0;
    this.state = 'CLOSED';
  }

  onFailure() {
    this.failures++;
    this.lastFailureTime = Date.now();
    if (this.failures >= this.failureThreshold) {
      this.state = 'OPEN';
      console.warn(`[circuit-breaker] Circuit OPENED after ${this.failures} failures`);
    }
  }
}

const aiCircuitBreaker = new CircuitBreaker({
  failureThreshold: 3,
  resetTimeout: 30000
});

const {
  validateEnvironment,
  query,
  isProduction,
  isSecureCookie,
  getTrustProxy,
  clientIp,
  getAllowedOrigin,
  getSessionSecret,
  AI_STUDY_URL,
  AI_STUDY_MODEL,
  AI_STUDY_TIMEOUT,
  SPACE_DIR,
  ApiError,
  errorHandler,
  asyncHandler,
  MAX_BODY_SIZE
} = require('./lib/config');

const features = require('./lib/features');
const aiClient = require('./lib/aiClient');
const { responseWrapper, paginatedResponse } = require('./lib/apiVersion');
const { cache, cached, invalidate } = require('./lib/cache');
const { registerComponent, checkAll, middleware: healthMiddleware } = require('./lib/health');

const quickUploadRouter = require('./routes/quick-upload');
const userSpaceRouter = require('./routes/user-space');
const { router: graphRouter, findFileConnections } = require('./routes/graph');
const triplesRouter = require('./routes/triples');
const scriptsRouter = require('./routes/scripts');
const catalogRouter = require('./routes/catalog');
const visualizeRouter = require('./routes/visualize');
const inspectRouter = require('./routes/inspect');
const { router: runRouter, initRunsTable } = require('./routes/run');
const { router: workersRouter } = require('./routes/workers');
const { router: jobsRouter } = require('./routes/jobs');
const { router: attestRouter } = require('./routes/attest');
const { router: p2pRouter } = require('./routes/p2p');
const { router: nodesRouter } = require('./routes/nodes');
const { router: egressRouter } = require('./routes/egress');
const { router: tasksRouter } = require('./routes/tasks');
const { Executor } = require('./services/executor');

validateEnvironment();

const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT || 3099;
const HOST = process.env.HOST || '0.0.0.0';

// TLS terminates upstream (Cloudflare -> Caddy -> node). Express must be told to
// honour X-Forwarded-Proto, otherwise req.protocol is always 'http' and
// express-session silently refuses to emit the `Secure` session cookie — login
// would return 200 while creating no session at all.
app.set('trust proxy', getTrustProxy());

// Rate limits must key on the real client, not on the reverse proxy's address
// (otherwise every visitor on the internet shares one 20-per-15-min bucket).
const limiterOptions = {
  keyGenerator: clientIp,
  validate: { trustProxy: false, xForwardedForHeader: false }
};

const authRateLimiter = RateLimit({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.BLNQ_AUTH_RATE_MAX || '20', 10),
  message: { error: 'Too many attempts, please try again later' },
  standardHeaders: true,
  legacyHeaders: false,
  ...limiterOptions
});

const apiRateLimiter = RateLimit({
  windowMs: 60 * 1000,
  max: 100,
  message: { error: 'Too many requests, please slow down' },
  standardHeaders: true,
  legacyHeaders: false,
  ...limiterOptions
});

app.use((req, res, next) => {
  req.startTime = Date.now();
  next();
});

// Compression middleware for API responses
app.use(compression());

// Cookie parser for CSRF
app.use(cookieParser());

async function initDb() {
  await query(`
    CREATE TABLE IF NOT EXISTS users (
      id VARCHAR(100) PRIMARY KEY,
      provider VARCHAR(50) NOT NULL,
      email TEXT,
      name TEXT,
      avatar TEXT,
      password_hash TEXT,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  // Add password_hash column if it doesn't exist (migration from before it was added)
  try {
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT`);
  } catch (e) {
    // ignore if already exists
  }
  // User files table for 1GB space
  await query(`
    CREATE TABLE IF NOT EXISTS user_files (
      id VARCHAR(100) PRIMARY KEY,
      user_id VARCHAR(100) NOT NULL,
      username VARCHAR(100) NOT NULL,
      filename VARCHAR(255) NOT NULL,
      original_name VARCHAR(255) NOT NULL,
      path VARCHAR(500) NOT NULL,
      size_bytes INT NOT NULL,
      mime_type VARCHAR(100),
      is_public BOOLEAN DEFAULT false,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP
    )
  `);
  // Add indexes if they don't exist
  try {
    await query(`CREATE INDEX IF NOT EXISTS idx_user_files_user ON user_files(user_id)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_user_files_public ON user_files(is_public)`);
  } catch (e) { /* ignore */ }

  // Submissions table
  await query(`
    CREATE TABLE IF NOT EXISTS submissions (
      id VARCHAR(100) PRIMARY KEY,
      user_id VARCHAR(100) NOT NULL,
      user_name VARCHAR(100),
      user_avatar TEXT,
      name VARCHAR(255) NOT NULL,
      url VARCHAR(500) NOT NULL,
      tagline VARCHAR(255),
      category VARCHAR(100),
      description TEXT,
      status VARCHAR(50) DEFAULT 'pending',
      upvotes INT DEFAULT 0,
      downvotes INT DEFAULT 0,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  // Votes table
  await query(`
    CREATE TABLE IF NOT EXISTS votes (
      user_id VARCHAR(100) NOT NULL,
      submission_id VARCHAR(100) NOT NULL,
      type VARCHAR(10) NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (user_id, submission_id)
    )
  `);

  // Edits table
  await query(`
    CREATE TABLE IF NOT EXISTS edits (
      id VARCHAR(100) PRIMARY KEY,
      tool_id VARCHAR(100) NOT NULL,
      user_id VARCHAR(100) NOT NULL,
      user_name VARCHAR(100),
      changes TEXT,
      previous_values TEXT,
      new_values TEXT,
      reason TEXT,
      status VARCHAR(50) DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  // Edit history table
  await query(`
    CREATE TABLE IF NOT EXISTS edit_history (
      id VARCHAR(100) PRIMARY KEY,
      tool_id VARCHAR(100) NOT NULL,
      edit_id VARCHAR(100),
      user_id VARCHAR(100) NOT NULL,
      user_name VARCHAR(100),
      action VARCHAR(50) NOT NULL,
      changes TEXT,
      previous_values TEXT,
      new_values TEXT,
      approved_by VARCHAR(100),
      approved_by_name VARCHAR(100),
      rejected_by VARCHAR(100),
      rejected_by_name VARCHAR(100),
      rolled_back_to VARCHAR(100),
      note TEXT,
      timestamp TIMESTAMP DEFAULT NOW()
    )
  `);

  // Quick uploads table (IP-based anonymous uploads)
  await query(`
    CREATE TABLE IF NOT EXISTS quick_uploads (
      id VARCHAR(100) PRIMARY KEY,
      ip_address VARCHAR(100) NOT NULL,
      filename VARCHAR(255) NOT NULL,
      original_name VARCHAR(255) NOT NULL,
      file_size INT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      expires_at TIMESTAMP NOT NULL
    )
  `);

  // User quota tracking
  try {
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS quota_used_bytes BIGINT DEFAULT 0`);
  } catch (e) { /* ignore if already exists */ }

  // Study posts/comments table
  await query(`
    CREATE TABLE IF NOT EXISTS study_posts (
      id VARCHAR(100) PRIMARY KEY,
      study_key VARCHAR(255) NOT NULL,
      parent_id VARCHAR(100),
      author VARCHAR(100),
      content TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  try {
    await query(`CREATE INDEX IF NOT EXISTS idx_study_posts_key ON study_posts(study_key)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_study_posts_parent ON study_posts(parent_id)`);
  } catch (e) { /* ignore */ }

  // Study votes table
  await query(`
    CREATE TABLE IF NOT EXISTS study_votes (
      post_id VARCHAR(100) NOT NULL,
      ip VARCHAR(100) NOT NULL,
      type VARCHAR(10) NOT NULL,
      created_at TIMESTAMP DEFAULT NOW(),
      PRIMARY KEY (post_id, ip)
    )
  `);

  // Custom graph relationships table
  await query(`
    CREATE TABLE IF NOT EXISTS graph_relations (
      id VARCHAR(100) PRIMARY KEY,
      source_id VARCHAR(255) NOT NULL,
      target_id VARCHAR(255) NOT NULL,
      relationship_type VARCHAR(50) NOT NULL,
      created_by VARCHAR(255),
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(source_id, target_id, relationship_type)
    )
  `);

  // Semantic triples table for file facts
  await query(`
    CREATE TABLE IF NOT EXISTS semantic_triples (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      file_id VARCHAR(255) NOT NULL,
      file_type VARCHAR(50) NOT NULL,
      subject TEXT NOT NULL,
      predicate TEXT NOT NULL,
      object TEXT NOT NULL,
      source VARCHAR(20) NOT NULL,
      confidence FLOAT,
      triple_type VARCHAR(50),
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(file_id, subject, predicate, object, source)
    )
  `);

  // Add indexes if they don't exist
  try {
    await query(`CREATE INDEX IF NOT EXISTS idx_triples_file_id ON semantic_triples(file_id)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_triples_subject ON semantic_triples(subject)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_triples_object ON semantic_triples(object)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_triples_type ON semantic_triples(triple_type)`);
  } catch (e) { /* ignore */ }

  console.log('Database initialized');
}

initDb()
  .then(() => require('./routes/workers').initWorkerTables())
  .then(() => require('./services/taskQueue').initTaskTables())
  .then(() => require('./lib/migrate').migrateCollectiveV2())
  .then(() => require('./lib/migrate').migrateTrustLayer())
  .then(() => {
    // Relay housekeeping: expired ciphertext is unreadable anyway, but it must
    // not accumulate. .unref() so it never keeps the process alive.
    const p2pStore = require('./lib/p2pStore');
    setInterval(() => p2pStore.sweep().catch(() => {}), 15 * 60 * 1000).unref();
    p2pStore.sweep().catch(() => {});
    // Direct transport signalling. Failure here is non-fatal by design: peers
    // simply fall back to the E2E relay, so the transport degrades rather than
    // taking the hub down with it.
    try { require('./lib/p2pRendezvous').start(); }
    catch (e) { console.error('[p2p-rendezvous] not started:', e.message); }
  })
  .then(() => {
    // LYRz settlement: push the compute ledger's LYRz-denominated earnings
    // to lyrz.org. Non-fatal by design — if LYRz is down the work stays
    // queued locally and is retried.
    try { require('./lib/lyrz').startSettlementLoop(); }
    catch (e) { console.error('[lyrz] settlement loop not started:', e.message); }
  })
  .catch(e => console.error('[boot] schema/migration chain failed:', e.message));

app.use(express.json({
  limit: MAX_BODY_SIZE,
  verify: (req, _res, buf) => { req.rawBody = buf; }   // for HMAC worker signatures
}));
app.use(express.urlencoded({ extended: true, limit: MAX_BODY_SIZE,
  verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(session({
  secret: getSessionSecret(),
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: isSecureCookie(),
    httpOnly: true,
    sameSite: 'strict',
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
}));
app.use(passport.initialize());
app.use(passport.session());

app.use(features.middleware);
app.use(healthMiddleware);

// Baseline security headers (helmet is not a dependency, so set them explicitly).
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  if (isProduction()) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  // User-authored content (runs, studies, graph labels) is rendered by the frontend;
  // a restrictive default CSP limits the blast radius of any stored-XSS that slips through.
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; " +
    "font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; " +
    "connect-src 'self' https://get.geojs.io; worker-src 'self' blob:; " +
    "frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  res.removeHeader('X-Powered-By');
  next();
});

app.use((req, res, next) => {
  const origin = getAllowedOrigin(req.headers.origin);
  if (origin) {
    res.header('Access-Control-Allow-Origin', origin);
    res.header('Access-Control-Allow-Credentials', 'true');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-CSRF-Token, X-Worker-Id, X-Auth-Timestamp, X-Auth-Nonce, X-Auth-Signature');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.header('Access-Control-Max-Age', '600');
    res.header('Vary', 'Origin');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// CSRF token endpoint
app.get('/api/auth/csrf-token', (req, res) => {
  const token = crypto.randomBytes(32).toString('hex');
  req.session.csrfToken = token;
  res.json({ csrfToken: token });
});

// CSRF validation middleware for state-changing requests
function validateCsrf(req, res, next) {
  const safeMethods = ['GET', 'HEAD', 'OPTIONS'];
  if (safeMethods.includes(req.method)) {
    return next();
  }

  const token = req.headers['x-csrf-token'] || req.body._csrf;
  const sessionToken = req.session.csrfToken;

  if (!token || !sessionToken) {
    return res.status(403).json({ error: 'CSRF token missing', code: 'CSRF_ERROR' });
  }

  if (!crypto.timingSafeEqual(Buffer.from(token), Buffer.from(sessionToken))) {
    return res.status(403).json({ error: 'Invalid CSRF token', code: 'CSRF_ERROR' });
  }

  next();
}

// Browser-facing CSRF defence that does not require every client to pre-fetch a
// token: a cross-site form/fetch always carries an Origin (or Referer) header, and
// non-browser clients (the `blnq` CLI, curl, workers) carry neither. Session cookies
// are additionally SameSite=strict.
function sameOriginGuard(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin || (req.headers.referer || '').split('/').slice(0, 3).join('/');
  if (!origin) return next();                       // non-browser client
  const host = req.headers.host;
  const sameOrigin = origin === `https://${host}` || origin === `http://${host}`;
  if (sameOrigin || getAllowedOrigin(origin)) return next();
  return res.status(403).json({ error: 'Cross-origin request blocked', code: 'CSRF_ERROR' });
}

app.use('/api', sameOriginGuard);

app.use((req, res, next) => {
  res.success = (data, meta = {}) => {
    const duration = Date.now() - req.startTime;
    res.json(responseWrapper(data, { ...meta, responseTime: duration }));
  };
  res.error = (message, code = 'ERROR') => {
    res.status(400).json({ error: message, code });
  };
  next();
});

app.use('/api/space', userSpaceRouter);
app.use('/api/graph', graphRouter);
app.use('/api/triples', triplesRouter);
app.use('/api/scripts', scriptsRouter);
// what the network runs — categorised, searchable, code-only (never data)
app.use('/api/catalog', catalogRouter);
// one payload of pre-aggregated numbers for the public dashboard
app.use('/api/visualize', visualizeRouter);
// what code ran where, who signed it, and what they said it does
app.use('/api/inspect', inspectRouter);
app.use('/api/run', runRouter);
app.use('/api/workers', workersRouter);
app.use('/api/jobs', jobsRouter);
app.use('/api/attest', attestRouter);
app.use('/api/p2p', p2pRouter);
app.use('/api/nodes', nodesRouter);
app.use('/api/egress', egressRouter);

// ── versioned task API ───────────────────────────────────────────────────
// Mounted at BOTH prefixes on purpose:
//   /v1/...    the canonical documented path (direct to :3099)
//   /api/v1/.. the publicly reachable path — Caddy only reverse-proxies
//              /api/* to this process, so without the second mount the
//              versioned API would be unreachable from the internet.
// sameOriginGuard must cover both, or the /v1 mount is a CSRF hole the /api
// mount does not have.
app.use('/v1', sameOriginGuard);
app.use('/v1', tasksRouter);
app.use('/api/v1', sameOriginGuard);
app.use('/api/v1', tasksRouter);
// LYRz settlement: link a volunteer to their LYRz identity and settle the
// compute ledger's LYRz-denominated earnings out to lyrz.org.
app.use('/api/lyrz', require('./routes/lyrz'));

// Inbox routes for blnq agents (long-poll push channel). Mirror of hivv.
const InboxRoutes = require('./routes/inbox-routes');
InboxRoutes.inject({});
app.use('/api/agents', InboxRoutes);

// Read the CLI's VERSION line so /api/version stays in sync with what we ship.
function _cliVersion() {
  try {
    const fs = require('fs');
    const cliPath = path.join(__dirname, '..', 'blnq-cli.py');
    const src = fs.readFileSync(cliPath, 'utf8');
    const m = src.match(/^VERSION\s*=\s*["']([^"']+)["']/m);
    return m ? m[1] : '0.0.0';
  } catch (_e) { return '0.0.0'; }
}

// Is the RUNNING process older than the code on disk? Code written is not
// code live: on 2026-11-19 this API served 18h-stale routes/run.js — the
// `staleNetReject` fix sat on disk while the old process kept answering, so
// `blnq test network` kept failing for a bug that had already been fixed.
// Surfacing it turns a silent "my fix did nothing" into a visible one.
// Cheap: a directory walk of api/**/*.js, cached for 30s.
const _PROCESS_START_MS = Date.now() - process.uptime() * 1000;
let _freshCache = { at: 0, behind: null, newest: null };
function codeFreshness() {
  const now = Date.now();
  if (_freshCache.behind !== null && now - _freshCache.at < 30000) return _freshCache;
  try {
    let newest = 0;
    const walk = (dir) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_e) { return; }
      for (const e of entries) {
        if (e.name === 'node_modules' || e.name === '.keys' || e.name === '.keepalive') continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.js')) {
          let m; try { m = fs.statSync(p).mtimeMs; } catch (_e) { continue; }
          if (m > newest) newest = m;
        }
      }
    };
    walk(__dirname);
    _freshCache = { at: now, behind: newest > _PROCESS_START_MS, newest };
  } catch (_e) {
    _freshCache = { at: now, behind: null, newest: null };
  }
  return _freshCache;
}

// GET /api/version — public, used by `blnq update` + the version nag.
// Carries the SHA256 AND an Ed25519 signature over the exact bytes served at
// /blnq-cli.py, so a client can verify what it downloaded instead of blindly
// executing it. Everything here is one request the updater already makes — the
// pretty receipt costs no extra round trip.
app.get('/api/version', (req, res) => {
  let sha256 = null, signature = null, signer = null, signer_public_key = null;
  let signed_at = null;
  try {
    const crypto = require('crypto');
    const buf = fs.readFileSync(path.join(__dirname, '..', 'blnq-cli.py'));
    sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    // 'release' is a deterministic validator identity (derived from the hub
    // seed), so its principal id — and therefore its key — never changes.
    const trust = require('./lib/trust');
    const key = trust.validatorKey('release');
    signature = crypto.sign(null, buf, key.privateKey).toString('base64');
    signer = key.principalId;
    signer_public_key = key.rawPublicKey.toString('base64');
    signed_at = Math.floor(Date.now() / 1000);
  } catch (_e) {
    // Optional: if signing fails the updater falls back to digest-only, and says so.
  }
  res.json({ version: _cliVersion(), app: 'blnq', sha256, algorithm: signature ? 'ed25519' : null,
             signature, signer, signer_public_key, signed_at, ts: Date.now() });
});

// GET /api/control/versions — distribution of CLI versions across workers.
app.get('/api/control/versions', asyncHandler(async (req, res) => {
  const r = await query(`
    SELECT version, COUNT(*) AS n,
           COUNT(*) FILTER (WHERE EXTRACT(EPOCH FROM (NOW() - last_seen)) < 30) AS online
    FROM workers WHERE is_active = true GROUP BY version
  `);
  const list = await query(`
    SELECT worker_id, hostname, ip_address, version, last_seen,
           EXTRACT(EPOCH FROM (NOW() - last_seen)) AS seconds_since_seen
    FROM workers WHERE is_active = true ORDER BY last_seen DESC
  `);
  const by_version = {};
  let total = 0, online = 0;
  for (const row of r.rows) {
    const k = row.version || 'unknown';
    by_version[k] = { total: parseInt(row.n), online: parseInt(row.online) };
    total += parseInt(row.n);
    online += parseInt(row.online);
  }
  res.json({
    total, online, by_version,
    workers: list.rows.map(w => ({
      worker_id: w.worker_id, hostname: w.hostname, ip: w.ip_address,
      version: w.version || 'unknown',
      last_heartbeat: w.last_seen ? new Date(w.last_seen).getTime() : null,
      status: parseFloat(w.seconds_since_seen) < 30 ? 'online' : 'stale',
    })),
  });
}));

// POST /api/control/agents/:workerId/push-update — enqueue an `update_available`.
// ADMIN ONLY: this makes every targeted volunteer download + execute a URL, so an
// open endpoint is remote code execution on the whole fleet.
app.post('/api/control/agents/:workerId/push-update', requireAdmin, asyncHandler(async (req, res) => {
  const workerId = req.params.workerId;
  const exists = await query('SELECT 1 FROM workers WHERE worker_id = $1', [workerId]);
  if (exists.rows.length === 0) return res.status(404).json({ error: 'Worker not found' });
  const { version, url, sha256 } = req.body || {};
  if (!version) return res.status(400).json({ error: 'version required' });
  // Only ever point workers at this hub; a remote URL would be a supply-chain attack.
  if (url && !/^\/[A-Za-z0-9._\/-]*$/.test(url)) {
    return res.status(400).json({ error: 'url must be a relative path on this hub' });
  }
  if (sha256 && !/^[a-f0-9]{64}$/i.test(sha256)) {
    return res.status(400).json({ error: 'sha256 must be a 64-char hex digest' });
  }
  const msg = {
    type: 'update_available',
    payload: {
      version,
      url: url || '/blnq-cli.py',
      sha256: sha256 || null,
    },
    ts: Date.now(),
  };
  if (typeof InboxRoutes.enqueue === 'function') {
    const id = InboxRoutes.enqueue(workerId, msg);
    return res.json({ ok: true, id, message: msg });
  }
  return res.status(503).json({ error: 'inbox not initialized' });
}));


// POST /api/control/workers/:id/limits — remote limits for nodes you operate
// (id = worker_id OR hostname). The VALUES are pushed via inbox
// `config_update`; the NODE re-clamps them to its own sanity floors — the
// machine always has the final word on its own resources (half-share policy:
// foreign jobs get share_pct of cpu/mem + a disk floor; the OWNER's own jobs
// are never halved — see blnq-cli _effective_limits).
app.post('/api/control/workers/:id/limits', asyncHandler(async (req, res) => {
  if (!adminOk(req, res)) return;
  const { share_pct, max_mem_mb, max_cpu_pct, max_parallel } = req.body || {};
  const lim = {};
  const asInt = (v) => {
    const n = Number(v);
    return Number.isInteger(n) ? n : null;
  };
  const put = (key, v, lo, hi, what) => {
    if (v === undefined) return;
    const n = asInt(v);
    if (n === null || n < lo || n > hi) {
      throw new ApiError(400, `${what} must be an integer ${lo}..${hi}`);
    }
    lim[key] = n;
  };
  try {
    put('share_pct', share_pct, 10, 100, 'share_pct (the half-share %)');
    put('max_mem_mb', max_mem_mb, 0, 131072, 'max_mem_mb (0 = auto: the share of RAM)');
    put('max_cpu_pct', max_cpu_pct, 0, 100, 'max_cpu_pct (0 = auto: the share)');
    put('max_parallel', max_parallel, 1, 16, 'max_parallel');
  } catch (e) {
    if (e instanceof ApiError) return res.status(e.status || 400).json({ error: e.message });
    throw e;
  }
  if (!Object.keys(lim).length) {
    return res.status(400).json({
      error: 'nothing to set — send any of: share_pct, max_mem_mb, max_cpu_pct, max_parallel',
    });
  }
  const w = await query(
    'SELECT worker_id, hostname FROM workers WHERE worker_id = $1 OR LOWER(hostname) = LOWER($1) LIMIT 1',
    [String(req.params.id || '')]);
  if (!w.rows[0]) {
    return res.status(404).json({ error: `unknown node '${req.params.id}' — see blnq nodes`, code: 'UNKNOWN_NODE' });
  }
  const workerId = w.rows[0].worker_id;
  if (typeof InboxRoutes.enqueue === 'function') {
    const id = InboxRoutes.enqueue(workerId, {
      type: 'config_update',
      payload: { limits: lim, by: 'operator', at: new Date().toISOString() },
      ts: Date.now(),
    });
    return res.json({
      ok: true, worker_id: workerId, hostname: w.rows[0].hostname,
      limits: lim, inbox_id: id,
      note: 'pushed — the node applies it on its next inbox poll and re-clamps '
          + 'to its own floors; effective for the next claimed job',
    });
  }
  return res.status(503).json({ error: 'inbox not initialized' });
}));

app.get('/run.html', (req, res) => res.sendFile(path.join(__dirname, '..', 'run.html')));
app.get('/runs.html', (req, res) => res.sendFile(path.join(__dirname, '..', 'runs.html')));
app.get('/workers.html', (req, res) => res.sendFile(path.join(__dirname, '..', 'workers.html')));
app.get('/submit.html', (req, res) => res.sendFile(path.join(__dirname, '..', 'submit.html')));
app.get('/jobs.html', (req, res) => res.sendFile(path.join(__dirname, '..', 'jobs.html')));

passport.serializeUser((user, done) => done(null, user.id));
passport.deserializeUser(async (id, done) => {
  try {
    const result = await query('SELECT * FROM users WHERE id = $1', [id]);
    done(null, result.rows[0] || null);
  } catch (err) {
    done(err, null);
  }
});

async function findOrCreateUser(userData) {
  const existing = await query('SELECT * FROM users WHERE id = $1', [userData.id]);
  if (existing.rows.length === 0) {
    await query(
      'INSERT INTO users (id, provider, email, name, avatar) VALUES ($1, $2, $3, $4, $5)',
      [userData.id, userData.provider, userData.email, userData.name, userData.avatar]
    );
    await recordOpeningBalance(userData.id);
  }
  return userData;
}

// Ledger the starting balance so sum(credit_events.delta) === users.credits always.
async function recordOpeningBalance(userId) {
  try {
    await query(
      `INSERT INTO credit_events (user_id, delta, balance_after, reason, ref_type, idempotency_key)
       SELECT u.id, COALESCE(u.credits, 0), COALESCE(u.credits, 0), 'opening-balance', 'register', $2
         FROM users u WHERE u.id = $1
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [userId, `opening:${userId}`]
    );
  } catch (e) {
    console.error('[credits] opening balance not recorded:', e.message);
  }
}

if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
  passport.use(new GoogleStrategy({
    clientID: process.env.GOOGLE_CLIENT_ID,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    callbackURL: `${process.env.API_URL}/api/auth/google/callback`
  }, async (accessToken, refreshToken, profile, done) => {
    const user = {
      id: `google_${profile.id}`,
      provider: 'google',
      email: profile.emails?.[0]?.value,
      name: profile.displayName,
      avatar: profile.photos?.[0]?.value
    };
    await findOrCreateUser(user);
    done(null, user);
  }));
}

if (process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) {
  passport.use(new GitHubStrategy({
    clientID: process.env.GITHUB_CLIENT_ID,
    clientSecret: process.env.GITHUB_CLIENT_SECRET,
    callbackURL: `${process.env.API_URL}/api/auth/github/callback`
  }, async (accessToken, refreshToken, profile, done) => {
    const user = {
      id: `github_${profile.id}`,
      provider: 'github',
      email: profile.emails?.[0]?.value || `${profile.username}@github.local`,
      name: profile.displayName || profile.username,
      avatar: profile.photos?.[0]?.value
    };
    await findOrCreateUser(user);
    done(null, user);
  }));
}

if (process.env.FACEBOOK_APP_ID && process.env.FACEBOOK_APP_SECRET) {
  passport.use(new FacebookStrategy({
    clientID: process.env.FACEBOOK_APP_ID,
    clientSecret: process.env.FACEBOOK_APP_SECRET,
    callbackURL: `${process.env.API_URL}/api/auth/facebook/callback`,
    profileFields: ['id', 'displayName', 'email', 'photos']
  }, async (accessToken, refreshToken, profile, done) => {
    const user = {
      id: `facebook_${profile.id}`,
      provider: 'facebook',
      email: profile.emails?.[0]?.value,
      name: profile.displayName,
      avatar: profile.photos?.[0]?.value
    };
    await findOrCreateUser(user);
    done(null, user);
  }));
}

// Local email/password strategy
passport.use(new LocalStrategy({
  usernameField: 'email',
  passwordField: 'password'
}, async (email, password, done) => {
  try {
    if (typeof email !== 'string' || typeof password !== 'string' || !password) {
      return done(null, false, { message: 'Invalid email or password' });
    }
    const result = await query(
      'SELECT * FROM users WHERE LOWER(email) = LOWER($1) AND provider = $2',
      [email.trim(), 'local']);
    if (result.rows.length === 0) {
      return done(null, false, { message: 'Invalid email or password' });
    }
    const user = result.rows[0];
    if (!user.password_hash) {
      return done(null, false, { message: 'Invalid email or password' });
    }
    const valid = await bcrypt.compare(password.slice(0, 200), user.password_hash);
    if (!valid) {
      return done(null, false, { message: 'Invalid email or password' });
    }
    done(null, user);
  } catch (err) {
    done(err, false);
  }
}));

function requireAuth(req, res, next) {
  if (req.isAuthenticated()) return next();
  res.status(401).json({ error: 'Authentication required' });
}

function optionalAuth(req, res, next) {
  next();
}

app.get('/api/auth/providers', (req, res) => {
  res.json({
    local: true,
    google: !!process.env.GOOGLE_CLIENT_ID,
    github: !!process.env.GITHUB_CLIENT_ID,
    facebook: !!process.env.FACEBOOK_APP_ID
  });
});

// An unconfigured provider used to throw inside passport.authenticate and surface
// as a 500. Report it honestly instead.
function requireProvider(name, configured) {
  return (req, res, next) => {
    if (!configured) {
      return res.status(501).json({ error: `${name} login is not configured on this server` });
    }
    next();
  };
}
const GOOGLE_ON = !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const GITHUB_ON = !!(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET);
const FACEBOOK_ON = !!(process.env.FACEBOOK_APP_ID && process.env.FACEBOOK_APP_SECRET);

app.get('/api/auth/google', requireProvider('google', GOOGLE_ON), passport.authenticate('google', { scope: ['profile', 'email'] }));
app.get('/api/auth/google/callback', requireProvider('google', GOOGLE_ON), passport.authenticate('google', { failureRedirect: '/?login=error' }), (req, res) => {
  res.redirect('/?login=success');
});

app.get('/api/auth/github', requireProvider('github', GITHUB_ON), passport.authenticate('github', { scope: ['user:email'] }));
app.get('/api/auth/github/callback', requireProvider('github', GITHUB_ON), passport.authenticate('github', { failureRedirect: '/?login=error' }), (req, res) => {
  res.redirect('/?login=success');
});

app.get('/api/auth/facebook', requireProvider('facebook', FACEBOOK_ON), passport.authenticate('facebook', { scope: ['email'] }));
app.get('/api/auth/facebook/callback', requireProvider('facebook', FACEBOOK_ON), passport.authenticate('facebook', { failureRedirect: '/?login=error' }), (req, res) => {
  res.redirect('/?login=success');
});

// Fields that may never be returned to a client.
function publicUser(row) {
  if (!row) return row;
  const { password_hash, quota_used_bytes, ...safe } = row;
  return safe;
}

const EMAIL_RE = /^[^\s@,;:]+@[^\s@,;:.]+(\.[^\s@,;:.]+)+$/;

// Registration endpoint
app.post('/api/auth/register', authRateLimiter, asyncHandler(async (req, res) => {
  const { email, password, name } = req.body || {};

  if (typeof email !== 'string' || typeof password !== 'string' ||
      (name !== undefined && typeof name !== 'string')) {
    throw new ApiError(400, 'email and password must be strings');
  }
  if (!email || !password) {
    throw new ApiError(400, 'Email and password are required');
  }
  const mail = email.trim().toLowerCase();
  if (mail.length > 254 || !EMAIL_RE.test(mail)) {
    throw new ApiError(400, 'A valid email address is required');
  }
  if (password.length < 8) {
    throw new ApiError(400, 'Password must be at least 8 characters');
  }
  if (password.length > 200) {
    throw new ApiError(400, 'Password must be at most 200 characters');
  }
  // Display names are rendered on public pages (runs, leaderboards, workers).
  // Strip markup metacharacters at the door as defence in depth, on top of the
  // output escaping the frontend does.
  const displayName = ((name || '').trim()
    .replace(/[<>"'`]/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 60)) || mail.split('@')[0].replace(/[<>"'`]/g, '').slice(0, 60);

  const existing = await query('SELECT id FROM users WHERE LOWER(email) = $1', [mail]);
  if (existing.rows.length > 0) {
    throw new ApiError(400, 'Email already in use');
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const userId = `local_${crypto.randomBytes(8).toString('hex')}`;

  await query(
    'INSERT INTO users (id, provider, email, name, password_hash) VALUES ($1, $2, $3, $4, $5)',
    [userId, 'local', mail, displayName, passwordHash]
  );
  await recordOpeningBalance(userId);

  const user = { id: userId, provider: 'local', email: mail, name: displayName };
  req.login(user, (err) => {
    if (err) throw new ApiError(500, 'Login after registration failed');
    res.status(201).json(user);
  });
}));

// Login endpoint
app.post('/api/auth/login', authRateLimiter, (req, res, next) => {
  passport.authenticate('local', (err, user, info) => {
    if (err) {
      console.error('Login error:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
    if (!user) {
      return res.status(401).json({ error: info?.message || 'Invalid email or password' });
    }
    req.login(user, (loginErr) => {
      if (loginErr) {
        console.error('Session error:', loginErr);
        return res.status(500).json({ error: 'Login failed' });
      }
      // Never echo the stored credential material back to the client.
      res.json(publicUser(user));
    });
  })(req, res, next);
});

app.post('/api/auth/logout', (req, res) => {
  req.logout(() => {
    if (req.session) req.session.destroy(() => res.json({ success: true }));
    else res.json({ success: true });
  });
});
// Backwards-compatible alias (the CLI and older pages use GET).
app.get('/api/auth/logout', (req, res) => {
  req.logout(() => {
    if (req.session) req.session.destroy(() => res.json({ success: true }));
    else res.json({ success: true });
  });
});

app.get('/api/user/me', requireAuth, asyncHandler(async (req, res) => {
  const { password_hash, ...safeUser } = req.user;
  // The community-directory counters (votes / submissions / editsProposed) were
  // removed with their routes — every value was 0 and nothing read them.
  res.json({ ...safeUser });
}));

// GET /api/user/credits — compute-credit balance + the ledger behind it
app.get('/api/user/credits', requireAuth, asyncHandler(async (req, res) => {
  const { getBalance, getLedger } = require('./lib/credits');
  const limit = Math.min(parseInt(req.query.limit, 10) || 25, 200);
  const [credits, events] = await Promise.all([
    getBalance(req.user.id),
    getLedger(req.user.id, limit)
  ]);
  res.json({ credits, events });
}));

// POST /api/control/credits — operator top-up. Body { user: id-or-email, add: int }
// Auth: Authorization: Bearer $BLNQ_ADMIN_TOKEN (501 if unset).
app.post('/api/control/credits', asyncHandler(async (req, res) => {
  if (!adminOk(req, res)) return;
  const { user, add } = req.body || {};
  if (!user || !Number.isInteger(add) || add === 0 || Math.abs(add) > 100000) {
    return res.status(400).json({ error: 'user (id/email) and integer add (|n|<=100000) required' });
  }
  const { topUp } = require('./lib/credits');
  const row = await topUp(user, add);
  if (!row) return res.status(404).json({ error: 'user not found' });
  res.json({ ok: true, user_id: row.id, credits: row.credits });
}));

// Operator auth: Authorization: Bearer $BLNQ_ADMIN_TOKEN (constant-time compare).
function adminOk(req, res) {
  const adminToken = process.env.BLNQ_ADMIN_TOKEN;
  if (!adminToken) { res.status(501).json({ error: 'BLNQ_ADMIN_TOKEN not configured' }); return false; }
  const got = (req.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(String(got));
  const b = Buffer.from(String(adminToken));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(401).json({ error: 'bad admin token' }); return false;
  }
  return true;
}

// Middleware form for router-style use.
function requireAdmin(req, res, next) {
  if (adminOk(req, res)) return next();
}

// POST /api/control/maintenance — run artifact GC + orphan reaper now (admin).
app.post('/api/control/maintenance', asyncHandler(async (req, res) => {
  if (!adminOk(req, res)) return;
  const { reapOrphanJobs, gcArtifacts } = require('./lib/reaper');
  const reaped = await reapOrphanJobs();
  const gc = await gcArtifacts();
  res.json({ ok: true, reaped_jobs: reaped, artifacts_removed: gc });
}));

// ── runtime flags — policy changes WITHOUT a restart ────────────────────────
// Every flag here is read per request / per nudge at runtime (run.js safety
// ladder, jobs.js nudge gate, egress status), so flipping process.env takes
// effect on the very next call. Boot-time module consts are the exception —
// the response says so honestly instead of pretending. Egress changes also
// re-ensure the proxy CONTAINER (ensureProxy treats env as part of its
// identity), so an allowlist edit reaches the socket, not just this process.
const FLAG_ALLOW = {
  BLNQ_AI_FALLBACK: new Set(['static', '']),          // static | off
  BLNQ_AI_FAIL_OPEN: new Set(['1', '']),              // blunt outage switch
  BLNQ_REQUIRE_FS_JAIL: new Set(['1', '']),           // skip FS-open bwrap nodes
  BLNQ_ALLOW_WEAK_SANDBOX: new Set(['1', '']),        // legacy escape hatch
  BLNQ_EGRESS: new Set(['on', '']),                   // master egress switch
  BLNQ_EGRESS_ALLOW_LAN: null,                        // exact hosts; policy validates
  BLNQ_AI_ENDPOINTS: null,                            // comma URLs; validated below
};

/** Free-form flags still get FORMAT validation — never a blind env write. */
function _flagValueError(k, v) {
  if (k === 'BLNQ_AI_ENDPOINTS') {
    const bad = v.split(',').map(s => s.trim()).filter(Boolean)
      .filter(s => !/^https?:\/\/[^\s,]+$/.test(s.replace(/\/+$/, '')));
    if (bad.length) return `each entry must be a bare http(s) URL — bad: ${bad.join(', ')}`;
    return null;
  }
  if (k === 'BLNQ_EGRESS_ALLOW_LAN') {
    // Exact host/IP only — CIDRs, wildcards, ports and schemes are dropped
    // by the policy at use time; reject the obvious garbage up front so the
    // operator sees it instead of silently getting a shorter list.
    const bad = v.split(',').map(s => s.trim()).filter(Boolean)
      .filter(s => /[/\s*]|:\/\//.test(s) || (s.includes(':') && s.split(':').length > 2 && !/^[0-9a-f:]+$/i.test(s)) || (s.includes(':') && s.split(':').length === 2 && /^\d+$/.test(s.split(':')[1])));
    if (bad.length) return `exact hosts only (no CIDR/wildcard/port/scheme) — bad: ${bad.join(', ')}`;
    return null;
  }
  return null;
}

app.get('/api/control/flags', (req, res) => {
  if (!adminOk(req, res)) return;
  const out = {};
  for (const k of Object.keys(FLAG_ALLOW)) out[k] = process.env[k] ?? null;
  res.json({ flags: out });
});

app.post('/api/control/flags', asyncHandler(async (req, res) => {
  if (!adminOk(req, res)) return;
  const { flags } = req.body || {};
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) {
    return res.status(400).json({ error: 'body must be {"flags": {"BLNQ_…": "value"}}' });
  }
  const before = {}, after = {}, rejected = {};
  for (const [k, rawVal] of Object.entries(flags)) {
    if (!(k in FLAG_ALLOW)) { rejected[k] = 'not an allowlisted runtime flag'; continue; }
    const v = String(rawVal ?? '');
    if (FLAG_ALLOW[k] !== null && !FLAG_ALLOW[k].has(v)) {
      rejected[k] = `allowed: ${[...FLAG_ALLOW[k]].map(x => x || '(unset)').join(' | ')}`;
      continue;
    }
    if (FLAG_ALLOW[k] === null) {
      const verr = _flagValueError(k, v);
      if (verr) { rejected[k] = verr; continue; }
    }
    before[k] = process.env[k] ?? null;
    if (v === '') delete process.env[k]; else process.env[k] = v;
    after[k] = process.env[k] ?? null;
  }

  const note = [];
  if ('BLNQ_EGRESS_ALLOW_LAN' in flags || 'BLNQ_EGRESS' in flags) {
    try {
      const egressNet = require('./services/egressNet');
      const st = await egressNet.status();
      if (st.on) {
        const s2 = await egressNet.start();
        note.push(`egress proxy re-ensured → ${s2.proxy} allow_lan=${s2.lan || '(none)'}`);
      } else {
        note.push('egress is off — proxy left as-is (jobs are gated on status().on anyway)');
      }
    } catch (e) {
      note.push(`egress re-ensure FAILED: ${e.message}`);
    }
    // Show what the POLICY actually accepted — invalid LAN entries are
    // silently dropped there (fail closed), so the operator must see it.
    try {
      const accepted = [...require('./lib/egressPolicy').lanAllowlist()];
      note.push(`LAN allowlist entries actually in force: ${accepted.join(', ') || '(none)'}`);
    } catch (_e) { /* policy module unavailable — note stays honest */ }
  }
  note.push('all flags above are runtime-read → effective immediately; '
    + 'boot-time module constants still need a restart');
  res.json({ ok: true, before, after, rejected, note });
}));

// POST /api/control/shutdown-workers — the hub-side emergency brake.
// Body { worker_id? }: omit for ALL live agents. Enqueues the
// {"type":"shutdown_requested"} inbox message the client has always
// understood (it SIGTERMs itself). Must be sent while the node is still
// active — once deactivated/retired its inbox is locked (403), by design.
app.post('/api/control/shutdown-workers', asyncHandler(async (req, res) => {
  if (!adminOk(req, res)) return;
  const inbox = require('./routes/inbox-routes');
  const { worker_id } = req.body || {};
  let targets;
  if (worker_id) {
    targets = [String(worker_id)];
  } else {
    const r = await query(`SELECT worker_id FROM workers
                            WHERE is_active = true AND retired_at IS NULL
                              AND NOW() - last_seen < INTERVAL '10 minutes'`);
    targets = r.rows.map(x => x.worker_id);
  }
  let enqueued = 0;
  for (const id of targets) {
    inbox.enqueue(id, { type: 'shutdown_requested', payload: { by: 'operator', ts: Date.now() } });
    enqueued++;
  }
  res.json({ ok: true, scope: worker_id ? 'one' : 'all', targeted: targets.length, enqueued });
}));

// ── POST /api/suggest — suggestions & reports from humans AND AIs ────────
// Public on purpose: an outside AI (or a person without an account) must be
// able to file a report. Stored in Postgres so nothing is lost between
// sessions; read back with GET + the operator token.
const suggestLimiter = RateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  message: { error: 'too many suggestions — try again in a few minutes' },
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: clientIp,
  validate: { trustProxy: false, xForwardedForHeader: false }
});
const SUGGEST_KINDS = ['idea', 'bug', 'security', 'question', 'other'];
let _suggestReady = null;
function suggestTable() {
  if (!_suggestReady) {
    _suggestReady = query(`CREATE TABLE IF NOT EXISTS suggestions (
        id SERIAL PRIMARY KEY,
        created_at TIMESTAMP DEFAULT now(),
        kind VARCHAR(16) NOT NULL,
        message TEXT NOT NULL,
        source VARCHAR(16),
        cli_version VARCHAR(16),
        platform VARCHAR(64),
        contact VARCHAR(120),
        status VARCHAR(16) DEFAULT 'new',
        origin VARCHAR(64))`).catch(e => { _suggestReady = null; throw e; });
  }
  return _suggestReady;
}

app.post('/api/suggest', suggestLimiter, asyncHandler(async (req, res) => {
  const { message, kind = 'idea', source = 'cli', contact = '' } = req.body || {};
  // strip control chars (keep \n \t), bound length both ends
  const text = String(message || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  if (text.length < 5 || text.length > 5000) {
    return res.status(400).json({ error: 'message must be 5–5000 characters' });
  }
  await suggestTable();
  const r = await query(
    `INSERT INTO suggestions (kind, message, source, cli_version, platform, contact, origin)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, created_at, status`,
    [SUGGEST_KINDS.includes(kind) ? kind : 'other', text,
     String(source || '').slice(0, 16),
     String(req.body.cli_version || '').slice(0, 16),
     String(req.body.platform || '').slice(0, 64),
     String(contact || '').slice(0, 120), clientIp(req)]);
  res.status(201).json({ ok: true, id: r.rows[0].id, status: r.rows[0].status,
                         note: 'recorded — thank you 🙏' });
}));

// GET /api/suggest — the operator's inbox (Bearer $BLNQ_ADMIN_TOKEN)
app.get('/api/suggest', asyncHandler(async (req, res) => {
  if (!adminOk(req, res)) return;
  await suggestTable();
  const rows = await query(
    `SELECT id, created_at, kind, message, source, cli_version, platform, contact, status
       FROM suggestions ORDER BY id DESC LIMIT 200`);
  const counts = await query(
    `SELECT status, COUNT(*)::int AS n FROM suggestions GROUP BY status`);
  res.json({ suggestions: rows.rows, counts: counts.rows });
}));

// GET /api/control/maintenance — housekeeping status (admin).
app.get('/api/control/maintenance', asyncHandler(async (req, res) => {
  if (!adminOk(req, res)) return;
  const fs = require('fs'), path = require('path');
  const ART = process.env.BLNQ_ARTIFACT_DIR || '/var/www/vhosts/blnq.org/artifacts';
  let disk = 0, files = 0;
  try {
    for (const e of fs.readdirSync(ART)) {
      const p = path.join(ART, e);
      if (e.endsWith('.tar.gz')) { disk += fs.statSync(p).size; files++; }
    }
  } catch (_e) {}
  const stuck = await query(
    "SELECT count(*)::int AS c FROM jobs WHERE status IN ('claimed','running')");
  res.json({ artifact_files: files, artifact_bytes: disk, artifact_dir: ART,
             active_jobs: stuck.rows[0].c,
             ttl_days: parseFloat(process.env.BLNQ_ARTIFACT_TTL_DAYS || '7'),
             running_stale_s: parseInt(process.env.BLNQ_JOB_RUNNING_STALE_S || '120', 10) });
}));

// GET /api/control/keepalive — is the hub self-agent running? (admin)
app.get('/api/control/keepalive', asyncHandler(async (req, res) => {
  if (!adminOk(req, res)) return;
  const ka = require('./lib/keepalive');
  const agent_up = await ka.alive();
  res.json({ ...ka.status(), agent_up });
}));

app.get('/api/geo', asyncHandler(async (req, res) => {
  const cfConnectingIp = req.headers['cf-connecting-ip'];
  const xForwardedFor = req.headers['x-forwarded-for'];
  const xRealIp = req.headers['x-real-ip'];

  let clientIp = cfConnectingIp || xRealIp || (xForwardedFor ? xForwardedFor.split(',')[0].trim() : null);

  if (!clientIp) {
    clientIp = req.socket?.remoteAddress?.replace(/^::ffff:/, '') || '127.0.0.1';
  }

  const isPrivate = clientIp === '127.0.0.1' ||
    clientIp === '::1' ||
    clientIp === '::ffff:127.0.0.1' ||
    clientIp.startsWith('10.') ||
    clientIp.startsWith('192.168.') ||
    clientIp.startsWith('172.16.') || clientIp.startsWith('172.17.') ||
    clientIp.startsWith('172.18.') || clientIp.startsWith('172.19.') ||
    clientIp.startsWith('172.2') || clientIp.startsWith('172.30.') ||
    clientIp.startsWith('172.31.');

  if (isPrivate) {
    res.json({
      ip: '(unknown)',
      city: null,
      country: null,
      countryCode: null,
      message: 'Location unavailable'
    });
    return;
  }

  try {
    const geoResponse = await fetch(`http://ip-api.com/json/${clientIp}?fields=status,country,countryCode,city,regionName`);
    const geo = await geoResponse.json();

    if (geo.status === 'success') {
      res.json({
        ip: clientIp,
        city: geo.city,
        region: geo.regionName,
        country: geo.country,
        countryCode: geo.countryCode
      });
    } else {
      res.json({
        ip: clientIp,
        city: null,
        country: null,
        countryCode: null
      });
    }
  } catch (err) {
    res.json({
      ip: clientIp,
      city: null,
      country: null,
      countryCode: null
    });
  }
}));

app.get('/api/health', asyncHandler(async (req, res) => {
  const start = Date.now();
  const dbStatus = await checkAll();

  const response = {
    status: dbStatus.status,
    // Two different things were both called "version": the hub API and the CLI the
    // hub serves. Name them explicitly so nothing has to guess.
    version: require('./package.json').version,
    apiVersion: require('./package.json').version,
    cliVersion: _cliVersion(),
    // true ⇒ some api/*.js on disk is NEWER than this process: a fix has been
    // written but not loaded. Restart before believing any behaviour change.
    codeBehindDisk: codeFreshness().behind,
    codeNewestAt: codeFreshness().newest
      ? new Date(codeFreshness().newest).toISOString() : null,
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    responseTime: Date.now() - start,
    components: dbStatus.components,
    features: features.getFeatures(),
    cache: cache.stats()
  };

  if (dbStatus.status === 'critical') {
    return res.status(503).json(response);
  }

  res.json(response);
}));

app.get('/api/features', (req, res) => {
  res.json(features.getFeatures());
});

app.patch('/api/features/:name', requireAdmin, asyncHandler(async (req, res) => {
  const { name } = req.params;
  const { enabled, rollout } = req.body;

  if (typeof enabled !== 'boolean' && rollout === undefined) {
    throw new ApiError(400, 'Must provide enabled (boolean) or rollout (number)');
  }

  if (enabled !== undefined) {
    features.setFeature(name, enabled, rollout || 100);
  } else if (rollout !== undefined) {
    const current = features.checkFeature(name);
    features.setFeature(name, current.enabled, rollout);
  }

  res.json({ success: true, feature: features.checkFeature(name) });
}));

app.get('/api/stats', asyncHandler(async (req, res) => {
  // Cached: this runs 10 COUNT(*) queries over the whole of users/runs/jobs/
  // workers/scripts/attestations/compute_ledger, and every open tab polls it
  // (30s on the homepage, plus health checks). COUNT(*) cannot use an index,
  // so uncached it is a full table scan per poll per visitor — at a few hundred
  // visitors that, not the app, is what exhausts Postgres first.
  //
  // 10s is well under the slowest client poll (30s), so no page ever shows a
  // number older than it would have anyway, and generatedAt reports honestly
  // when the figure was actually computed.
  const cachedStats = cache.get('stats:v1');
  if (cachedStats) {
    res.json(cachedStats);
    return;
  }

  // Community-directory counts and COMPUTE counts are reported side by side.
  // This endpoint used to expose only the former — every one of those numbers
  // was 0 while runs and jobs were the only thing actually happening, so the
  // documented health-check endpoint told you nothing about the product.
  const [usersResult, compute, safetyRows] = await Promise.all([
    query('SELECT COUNT(*) FROM users'),
    query(`SELECT
             (SELECT COUNT(*) FROM runs)                                   AS runs,
             (SELECT COUNT(*) FROM jobs)                                   AS jobs,
             (SELECT COUNT(*) FROM jobs WHERE status = 'running')          AS jobs_running,
             (SELECT COUNT(*) FROM jobs WHERE status IN ('success','failed','timeout')) AS jobs_finished,
             (SELECT COUNT(*) FROM workers WHERE is_active)                AS workers,
             (SELECT COUNT(*) FROM workers
               WHERE is_active AND last_seen > NOW() - INTERVAL '120 seconds') AS workers_online,
             (SELECT COUNT(*) FROM scripts)                                AS scripts,
             (SELECT COUNT(*) FROM attestations)                           AS attestations,
             (SELECT COUNT(*) FROM compute_ledger)                         AS metered_runs,
             (SELECT COALESCE(SUM(lyrz_delta),0) FROM compute_ledger)      AS lyrz_issued`),
    // Safety-ladder transparency (A4): how the last 7 days of runs were
    // actually decided. A week heavy in static-fallback/fail-open = an AI
    // outage we rode through — visible to everyone, not just in a journal.
    query(`SELECT COALESCE(safety_source, 'pre-ladder') AS src, COUNT(*)::int AS n
             FROM runs
            WHERE created_at > NOW() - INTERVAL '7 days'
            GROUP BY 1`)
  ]);

  const c = compute.rows[0];
  const safetySources = {};
  for (const r of safetyRows.rows) safetySources[r.src] = parseInt(r.n);
  let aiHealth = null;
  try {
    const { getAIHealth } = require('./services/aiSafetyReview');
    if (typeof getAIHealth === 'function') aiHealth = getAIHealth();
  } catch (_e) { /* health unavailable — report null, not a lie */ }
  const payload = {
    totalUsers: parseInt(usersResult.rows[0].count),
    // compute / trust — the community-directory counters that used to live here
    // (totalSubmissions / totalVotes / pendingEdits) are gone with their routes.
    totalRuns: parseInt(c.runs),
    totalJobs: parseInt(c.jobs),
    jobsRunning: parseInt(c.jobs_running),
    jobsFinished: parseInt(c.jobs_finished),
    workers: parseInt(c.workers),
    workersOnline: parseInt(c.workers_online),
    scripts: parseInt(c.scripts),
    attestations: parseInt(c.attestations),
    meteredRuns: parseInt(c.metered_runs),
    lyrzIssued: Number(c.lyrz_issued),
    quorumThreshold: require('./lib/trust').SIGN_THRESHOLD,
    safety: {
      window: '7d',
      sources: safetySources,
      fallback_runs: (safetySources['static-fallback'] || 0)
                   + (safetySources['fail-open'] || 0),
    },
    ai: aiHealth,
    generatedAt: new Date().toISOString(),
  };
  cache.set('stats:v1', payload, 10000);
  res.json(payload);
}));

// Minimax AI Study endpoint
app.post('/api/minimax/study', asyncHandler(async (req, res) => {
  const { filename, content } = req.body;

  if (!content) {
    throw new ApiError(400, 'No content to study');
  }

  const MINIMAX_API_KEY = process.env.MINIMAX_API_KEY;
  const MINIMAX_API_URL = 'https://api.minimax.chat/v1/text/chatcompletion_pro';

  if (!MINIMAX_API_KEY) {
    // Never pretend: a fabricated "analysis" is worse than an honest failure.
    return res.status(503).json({
      error: 'Minimax AI is not configured on this server',
      code: 'AI_NOT_CONFIGURED'
    });
  }

  const truncated = String(content).slice(0, 500000);

  // Use circuit breaker for external API call
  let data;
  try {
    const response = await aiCircuitBreaker.execute(async () => {
      return fetch(`${MINIMAX_API_URL}?GroupId=${process.env.MINIMAX_GROUP_ID}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${MINIMAX_API_KEY}`
        },
        body: JSON.stringify({
          model: 'abab6.5s-chat',
          tokens_to_generate: 1024,
          temperature: 0.7,
          messages: [
            {
              role: 'user',
              content: `Analyze and verify the following document called "${filename}". Provide:\n1. A brief summary (2-3 sentences)\n2. Key points\n3. Any concerns or issues you notice\n\nDocument content:\n${truncated}`
            }
          ]
        })
      });
    });
    data = await response.json();
  } catch (err) {
    return res.status(503).json({
      error: 'AI service temporarily unavailable',
      code: 'CIRCUIT_BREAKER_OPEN'
    });
  }

  const analysis = data.choices?.[0]?.text || data.choices?.[0]?.message?.content || 'Analysis unavailable';

  res.json({ analysis });
}));

app.use('/api/quick', quickUploadRouter);

app.use('/uploads', express.static(process.env.UPLOAD_DIR || '/var/www/vhosts/blnq.org/public_html/uploads'));
app.use('/worker', express.static(path.join(__dirname, '..', 'worker')));

// Path segments that reach the filesystem must never contain separators or '..'.
function safeSegment(value, fallback = 'anonymous', max = 100) {
  const s = String(value == null ? '' : value).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, max);
  if (!s || s === '.' || s === '..' || s.replace(/_/g, '') === '..') return fallback;
  return s;
}

// Streaming AI study endpoint - streams from local Ollama and saves to file
app.post('/api/study/stream', async (req, res) => {
  const { content, filename, username, originalFilename } = req.body;

  if (!content || !filename) {
    return res.status(400).json({ error: 'content and filename required' });
  }

  const truncated = String(content).slice(0, 40000);
  const prompt = `You are an AI study assistant. Analyze the following document called "${filename}" and provide:
1. A brief summary (2-3 sentences)
2. Key points (bulleted list)
3. Any concerns, errors, or suggestions

Document:
${truncated}

IMPORTANT: End your response with a JSON block that contains extracted entities in this exact format (no code blocks, no markdown, just the raw JSON):
{"entities":[{"type":"skill","label":"Python","weight":0.9},{"type":"experience","label":"Software Engineer","weight":0.8},{"type":"education","label":"MIT","weight":0.7}]}

Extract 5-15 entities from the document covering: skills, technologies, concepts, roles, tools, or any other meaningful items. Use entity types like: skill, experience, education, certification, tool, concept, or other.`;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  let fullResponse = '';
  const analysisId = crypto.randomBytes(8).toString('hex');
  const timestamp = new Date().toISOString();
  const safeName = (filename || 'study').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  const safeUser = safeSegment(username, 'anonymous');
  const studyDir = path.join(SPACE_DIR, safeUser, 'studies');

  res.write(`data: ${JSON.stringify({ analysisId, started: true })}\n\n`);

  try {
    fullResponse = await aiCircuitBreaker.execute(() =>
      aiClient.stream(prompt, (delta) => {
        res.write(`data: ${JSON.stringify({ text: delta })}\n\n`);
      }, { temperature: 0.7 })
    );

    if (!fullResponse) {
      res.write(`data: ${JSON.stringify({ error: 'AI returned no content' })}\n\n`);
      res.end();
      return;
    }

    // Save each analysis with a unique filename
    try {
      if (!fs.existsSync(studyDir)) {
        fs.mkdirSync(studyDir, { recursive: true });
      }
      const analysisFilename = `${safeName}_${analysisId}.md`;
      const studyFile = path.join(studyDir, analysisFilename);
      const displayFilename = safeSegment(originalFilename || filename, 'study', 160);
      const studyContent = `# AI Study: ${displayFilename}\n\n**Analysis ID:** ${analysisId}\n**Date:** ${new Date(timestamp).toLocaleString()}\n**Model:** ${AI_STUDY_MODEL}\n\n---\n\n## Analysis\n\n${fullResponse}\n\n---\n*Generated by BLNQ.ORG AI Study*\n`;
      fs.writeFileSync(studyFile, studyContent);

      // Update manifest
      const manifestPath = path.join(studyDir, `${safeName}_manifest.json`);
      let manifest = [];
      try {
        if (fs.existsSync(manifestPath)) {
          const prev = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
          if (Array.isArray(prev)) manifest = prev;
        }
      } catch { /* new manifest */ }
      manifest.unshift({
        id: analysisId,
        filename: analysisFilename,
        originalFilename: displayFilename,
        timestamp,
        model: AI_STUDY_MODEL,
        contentLength: fullResponse.length
      });
      // Keep last 50 analyses
      manifest = manifest.slice(0, 50);
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

      const savedPath = `/api/study/${safeUser}/${safeName}/analyses/${analysisId}`;
      res.write(`data: ${JSON.stringify({ done: true, analysisId, saved: savedPath, timestamp })}\n\n`);
    } catch (saveErr) {
      console.error('Failed to save study:', saveErr);
      res.write(`data: ${JSON.stringify({ done: true, analysisId, saved: false, saveError: 'could not persist analysis' })}\n\n`);
    }

    res.end();
  } catch (err) {
    console.error('Study stream error:', err);
    res.write(`data: ${JSON.stringify({ error: 'AI study unavailable' })}\n\n`);
    res.end();
  }
});

// POST /api/study/analyze-upload - analyze uploaded file and inject into knowledge graph
app.post('/api/study/analyze-upload', async (req, res) => {
  const { fileId, username, filename, content } = req.body;

  if (!fileId || !content) {
    return res.status(400).json({ error: 'fileId and content required' });
  }

  const truncated = String(content).slice(0, 40000);
  const prompt = `You are an AI study assistant. Extract entities from this document.

IMPORTANT: End your response with a JSON block in this exact format (no code blocks, no markdown):
{"entities":[{"type":"skill","label":"Python","weight":0.9},{"type":"concept","label":"Machine Learning","weight":0.8}]}

Extract 5-15 entities covering: skills, technologies, concepts, roles, tools, topics. Use types: skill, concept, tool, role, topic, or other.

Document: ${truncated}`;

  try {
    // Call AI for entity extraction with circuit breaker
    const fullResponse = await aiCircuitBreaker.execute(() =>
      aiClient.complete(prompt, { temperature: 0.2, maxTokens: 1200 }));

    // Extract entities from response
    let entities = [];
    const patterns = [
      /\{"entities":\[[\s\S]*?\]\}/,
      /```(?:json)?\s*\n?(\{"entities":\[[\s\S]*?\]\})\n?```/,
      /entities\s*:\s*(\[[\s\S]*?\])/
    ];
    for (const pattern of patterns) {
      const match = fullResponse.match(pattern);
      if (match) {
        try {
          const jsonStr = match[1] || match[0];
          let parsed = null;
          try {
            parsed = JSON.parse(jsonStr);
          } catch {
            if (jsonStr.startsWith('[')) {
              parsed = JSON.parse(`{"entities":${jsonStr}}`);
            }
          }
          if (parsed && parsed.entities) {
            entities = parsed.entities;
            break;
          } else if (parsed && Array.isArray(parsed)) {
            entities = parsed;
            break;
          }
        } catch { /* skip */ }
      }
    }

    // Save entities to graph_relations via existing function
    if (entities.length > 0) {
      const { saveStudyEntities } = require('./services/graphService');
      await saveStudyEntities({ fileId, fileName: filename, username, entities });
    }

    // Find connections to existing file nodes
    const connections = await findFileConnections(fileId, entities);

    res.json({
      success: true,
      entities,
      connections,
      nodeId: `file_${fileId}`
    });
  } catch (err) {
    console.error('analyze-upload error:', err);
    res.status(500).json({ error: 'Analysis failed' });
  }
});

// List past analyses for a file
app.get('/api/study/:username/:filename/analyses', async (req, res) => {
  const { username, filename } = req.params;
  const safeName = safeSegment(filename, 'study', 120);
  const manifestPath = path.join(SPACE_DIR, safeSegment(username), 'studies', `${safeName}_manifest.json`);

  try {
    if (!fs.existsSync(manifestPath)) {
      return res.json({ analyses: [] });
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    res.json({ analyses: Array.isArray(manifest) ? manifest : [] });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load analysis history' });
  }
});

// Get a specific analysis file
app.get('/api/study/:username/:filename/analyses/:analysisId', async (req, res) => {
  const { username, filename, analysisId } = req.params;
  const safeName = safeSegment(filename, 'study', 120);
  // analysisId is a hex token minted by /api/study/stream; anything else is a probe.
  if (!/^[a-f0-9]{4,64}$/i.test(String(analysisId))) {
    return res.status(400).json({ error: 'Invalid analysis id' });
  }
  const studiesDir = path.join(SPACE_DIR, safeSegment(username), 'studies');
  const analysisFile = path.join(studiesDir, `${safeName}_${analysisId}.md`);

  if (!analysisFile.startsWith(studiesDir + path.sep) || !fs.existsSync(analysisFile)) {
    return res.status(404).json({ error: 'Analysis not found' });
  }

  const content = fs.readFileSync(analysisFile, 'utf-8');
  res.json({ content, analysisId });
});

// Study posts/comments for collaborative AI workspaces
const studyPostLimiter = RateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  message: { error: 'Too many posts, please slow down' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: clientIp,
  validate: { trustProxy: false, xForwardedForHeader: false }
});

app.post('/api/study/:username/:filename/posts', studyPostLimiter, asyncHandler(async (req, res) => {
  const { username, filename } = req.params;
  const { content, parent_id, author_name } = req.body || {};

  if (typeof content !== 'string' || !content.trim()) {
    throw new ApiError(400, 'Content required');
  }
  if (content.length > 20000) {
    throw new ApiError(400, 'Content too long (max 20000 characters)');
  }
  if (parent_id !== undefined && parent_id !== null &&
      (typeof parent_id !== 'string' || !/^sp_[a-f0-9]{16}$/.test(parent_id))) {
    throw new ApiError(400, 'Invalid parent_id');
  }

  const id = `sp_${crypto.randomBytes(8).toString('hex')}`;
  const author = (typeof author_name === 'string' ? author_name.trim() : '')
    .replace(/[<>"'`]/g, '').slice(0, 60) || 'Anonymous';
  const study_key = `${safeSegment(username)}/${safeSegment(filename, 'study', 120)}`;

  await query(
    `INSERT INTO study_posts (id, study_key, parent_id, author, content, created_at)
     VALUES ($1, $2, $3, $4, $5, NOW())`,
    [id, study_key, parent_id || null, author, content.trim()]
  );
  const result = await query('SELECT * FROM study_posts WHERE id = $1', [id]);
  res.status(201).json(result.rows[0]);
}));

app.get('/api/study/:username/:filename/posts', asyncHandler(async (req, res) => {
  const { username, filename } = req.params;
  const study_key = `${safeSegment(username)}/${safeSegment(filename, 'study', 120)}`;
  const clientIp = req.ip || 'anon';

  // NOTE: the sort parameter used to be bound as $2 without ever appearing in the
  // SQL, which makes Postgres fail with "could not determine data type of parameter
  // $2" — every comment list request 500'd. Sort is now applied to the ORDER BY.
  const sortDir = String(req.query.sort || 'newest').toLowerCase() === 'oldest' ? 'ASC' : 'DESC';
  const [posts, comments] = await Promise.all([
    query(
      `SELECT p.*,
        COALESCE(v.type, NULL) as user_vote,
        (SELECT COUNT(*) FROM study_votes WHERE post_id = p.id AND type = 'up') as upvotes,
        (SELECT COUNT(*) FROM study_votes WHERE post_id = p.id AND type = 'flag') as flags
       FROM study_posts p
       LEFT JOIN study_votes v ON v.post_id = p.id AND v.ip = $2
       WHERE p.study_key = $1 AND p.parent_id IS NULL
       ORDER BY p.created_at ${sortDir}`,
      [study_key, clientIp]
    ),
    query(
      `SELECT p.*,
        COALESCE(v.type, NULL) as user_vote,
        (SELECT COUNT(*) FROM study_votes WHERE post_id = p.id AND type = 'up') as upvotes,
        (SELECT COUNT(*) FROM study_votes WHERE post_id = p.id AND type = 'flag') as flags
       FROM study_posts p
       LEFT JOIN study_votes v ON v.post_id = p.id AND v.ip = $2
       WHERE p.study_key = $1 AND p.parent_id IS NOT NULL
       ORDER BY p.created_at ASC`,
      [study_key, clientIp]
    )
  ]);

  const commentMap = {};
  for (const c of comments.rows) {
    c.replies = [];
    commentMap[c.id] = c;
  }
  for (const c of comments.rows) {
    if (c.parent_id && commentMap[c.parent_id]) {
      commentMap[c.parent_id].replies.push(c);
    }
  }

  for (const p of posts.rows) {
    p.replies = [];
    p.replies = comments.rows.filter(c => c.parent_id === p.id);
  }

  res.json({ posts: posts.rows });
}));

app.post('/api/study/:username/:filename/posts/:postId/vote', asyncHandler(async (req, res) => {
  const { postId } = req.params;
  const { type } = req.body;
  const ip = req.ip || 'anon';

  if (!type) {
    await query('DELETE FROM study_votes WHERE post_id = $1 AND ip = $2', [postId, ip]);
  } else {
    await query(
      `INSERT INTO study_votes (post_id, ip, type) VALUES ($1, $2, $3)
       ON CONFLICT (post_id, ip) DO UPDATE SET type = $3`,
      [postId, ip, type]
    );
  }

  const result = await query(
    `SELECT
      (SELECT COUNT(*) FROM study_votes WHERE post_id = $1 AND type = 'up') as upvotes,
      (SELECT COUNT(*) FROM study_votes WHERE post_id = $1 AND type = 'flag') as flags`,
    [postId]
  );

  res.json({ upvotes: parseInt(result.rows[0].upvotes), flags: parseInt(result.rows[0].flags), user_vote: type || null });
}));

app.get('/api/study/:username/:filename', asyncHandler(async (req, res) => {
  const { username, filename } = req.params;
  const study_key = `${safeSegment(username)}/${safeSegment(filename, 'study', 120)}`;
  const postsResult = await query(
    `SELECT COUNT(*) FROM study_posts WHERE study_key = $1`,
    [study_key]
  );
  res.json({ study_key, post_count: parseInt(postsResult.rows[0].count) });
}));

// Unknown /api/* paths get a JSON 404 instead of falling through to the static
// file handler (which is how backend source used to become world-readable).
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// ── static-file allow/deny ────────────────────────────────────────────────
// express.static serves the whole repo root, which previously exposed:
//   /api/**            backend source (routes, config, migrations)
//   /.git/**           the entire git repository, including loose objects,
//                      .git/index and .git/logs/HEAD (full history replay)
//   /space/<user>/**   private user uploads + AI study output (resumes, PII)
//   /AGENTS.md etc.    internal ops notes (hosts, ports, paths)
// Only public site assets may be served; everything else 404s.
const STATIC_DENY_PREFIXES = ['/api/', '/.git', '/space/', '/backups/', '/logs/',
                              '/node_modules/', '/tests/', '/scripts/', '/docs/'];
const STATIC_DENY_FILES = ['/agents.md', '/claude.md', '/site-notes.md', '/portmap.md',
                           '/config.json', '/link_check_results.json'];
const SPACE_PUBLIC = new Set(['/space', '/space/', '/space/index.html']);

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  let p;
  try { p = decodeURIComponent(req.path); } catch (_e) { return res.status(400).json({ error: 'Bad path' }); }
  const lower = p.toLowerCase();
  if (lower.startsWith('/space')) {
    if (SPACE_PUBLIC.has(lower)) return next();
    return res.status(404).json({ error: 'Not found' });
  }
  if (STATIC_DENY_FILES.includes(lower)) return res.status(404).json({ error: 'Not found' });
  if (p.includes('\0') || p.includes('\\')) return res.status(400).json({ error: 'Bad path' });
  for (const prefix of STATIC_DENY_PREFIXES) {
    if (lower.startsWith(prefix)) return res.status(404).json({ error: 'Not found' });
  }
  next();
});

app.use(express.static(path.join(__dirname, '..'), {
  index: ['index.html'],
  redirect: false,
  dotfiles: 'deny'
}));

app.use(errorHandler);

let cleanupInterval = null;

function startCleanupSweeper() {
  const UPLOAD_DIR = process.env.UPLOAD_DIR || '/var/www/vhosts/blnq.org/public_html/uploads';
  const path = require('path');
  const fs = require('fs');

  async function runCleanup() {
    try {
      const result = await query(
        'SELECT id, filename, ip_address FROM quick_uploads WHERE expires_at < NOW()'
      );

      let deleted = 0;
      for (const row of result.rows) {
        // Must match quick-upload.js: files live in <UPLOAD_DIR>/<sha256(ip)[:32]>/
        const ipHash = crypto.createHash('sha256').update(row.ip_address).digest('hex').substring(0, 32);
        const filePath = path.join(UPLOAD_DIR, ipHash, row.filename);
        try {
          if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
          }
          await query('DELETE FROM quick_uploads WHERE id = $1', [row.id]);
          deleted++;
        } catch (err) {
          console.error('[cleanup] Failed to delete:', row.id, err.message);
        }
      }

      if (deleted > 0) {
        console.log(`[cleanup] Removed ${deleted} expired uploads`);
      }
    } catch (err) {
      console.error('[cleanup] Sweep error:', err.message);
    }
  }

  cleanupInterval = setInterval(runCleanup, 60 * 60 * 1000);

  console.log('[cleanup] Sweeper started - running every 60 minutes');
}

let executor = null;

async function initExecutor() {
  try {
    executor = new Executor();
    app.set('executor', executor);
    console.log('[executor] Simple executor initialized');
  } catch (err) {
    console.error('[executor] Failed to initialize executor:', err.message);
    console.warn('[executor] Running without code execution');
  }
}

// Gated egress: bring up the networks + proxy container ONLY when the
// operator turned it on. Failure here is not fatal to the hub — it is fatal
// to network runs, which is the correct direction: without the gate, jobs
// fall back to --network=none (containerPool refuses `network: true` with
// EGRESS_NOT_READY rather than running them open).
async function initEgress() {
  if (process.env.BLNQ_EGRESS !== 'on') {
    console.log('[egress] off (BLNQ_EGRESS unset) — all runs use --network=none');
    return;
  }
  try {
    const st = await require('./services/egressNet').start();
    console.log(`[egress] ready — proxy ${st.proxy}`
      + `  allow_lan=${st.lan || '(none)'}`);
  } catch (err) {
    console.error(`[egress] FAILED to start: ${err.message}`);
    console.error('[egress] network runs will be refused (EGRESS_NOT_READY); '
      + 'all other runs stay on --network=none');
  }
}

// ── AI connectivity self-test (diagnostics, 2026-11-19) ─────────────────────
// Runs once at boot so the journal ANSWERS "can this process reach the model,
// and what proxy env is in play" instead of everyone guessing from a bare
// "fetch failed". Proxy credentials inside URLs are redacted — host:port is
// the diagnosis; the userinfo is not.
async function aiProbe() {
  // Chain health first: one [ai-probe] line per configured endpoint
  // (BLNQ_AI_ENDPOINTS), cooling state included — this is the journal view
  // that replaced guessing at a bare "fetch failed".
  try {
    const { probeEndpoints } = require('./services/aiSafetyReview');
    await probeEndpoints();
  } catch (e) {
    console.log(`[ai-probe] chain probe failed: ${e.message}`);
  }
  const redact = (v) => String(v).replace(/\/\/[^/@]*@/, '//***@');
  console.log(`[ai-probe] env: NODE_USE_ENV_PROXY=${process.env.NODE_USE_ENV_PROXY || '(unset)'}`
    + ` HTTP_PROXY=${redact(process.env.HTTP_PROXY || process.env.http_proxy || '(unset)')}`
    + ` HTTPS_PROXY=${redact(process.env.HTTPS_PROXY || process.env.https_proxy || '(unset)')}`
    + ` no_proxy=${process.env.no_proxy || process.env.NO_PROXY || '(unset)'}`);
}

const server = app.listen(PORT, HOST, async () => {
  console.log(`BLNQ API running on ${HOST}:${PORT}`);
  console.log(`Environment: ${isProduction() ? 'production' : 'development'}`);
  console.log(`Using PostgreSQL database`);

  try { require('./lib/reaper').startMaintenance(); }
  catch (e) { console.error('[maintenance] failed to start:', e.message); }
  // Task leases: a node that dies mid-attempt must not leave the task stuck
  // in 'running' forever. Same tick as the legacy job reaper.
  try { require('./lib/reaper').startTaskReaper(); }
  catch (e) { console.error('[task-reaper] failed to start:', e.message); }
  if (process.env.BLNQ_KEEPALIVE_AGENT === '1') {
    try { require('./lib/keepalive').start(); }
    catch (e) { console.error('[keepalive] failed to start:', e.message); }
  }

  await initRunsTable();
  await initExecutor();
  await initEgress();
  aiProbe();
  startCleanupSweeper();
});

function gracefulShutdown(signal) {
  console.log(`\n[${signal}] Graceful shutdown started...`);

  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    console.log('[shutdown] Cleanup sweeper stopped');
  }

  server.close(async () => {
    console.log('[shutdown] HTTP server closed');

    if (executor) {
      try {
        await executor.shutdown();
        console.log('[shutdown] Executor stopped');
      } catch (err) {
        console.error('[shutdown] Error stopping executor:', err.message);
      }
    }

    try {
      const { getPool } = require('./lib/config');
      const pool = getPool();
      await pool.end();
      console.log('[shutdown] Database pool closed');
    } catch (err) {
      console.error('[shutdown] Error closing pool:', err.message);
    }

    try {
      const { cache } = require('./lib/cache');
      cache.clear();
      console.log('[shutdown] Cache cleared');
    } catch (err) {
      console.error('[shutdown] Error clearing cache:', err.message);
    }

    console.log('[shutdown] Graceful shutdown complete');
    process.exit(0);
  });

  setTimeout(() => {
    console.error('[shutdown] Forced shutdown after timeout');
    process.exit(1);
  }, 10000);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));