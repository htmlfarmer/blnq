const { Pool } = require('pg');

function validateEnvironment() {
  if (process.env.NODE_ENV === 'production') {
    if (!process.env.SESSION_SECRET) {
      console.error('[config] FATAL: SESSION_SECRET is required in production');
      process.exit(1);
    }
    if (process.env.SESSION_SECRET.length < 32) {
      console.error('[config] FATAL: SESSION_SECRET must be at least 32 characters');
      process.exit(1);
    }
    if (!process.env.PG_PASSWORD) {
      console.error('[config] FATAL: PG_PASSWORD is required in production');
      process.exit(1);
    }
  }
  console.log('[config] Environment check complete');
}

function getSessionSecret() {
  if (!process.env.SESSION_SECRET) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('SESSION_SECRET is required in production');
    }
    console.warn('[config] Using random session secret (dev mode only)');
    const crypto = require('crypto');
    return crypto.randomBytes(32).toString('hex');
  }
  return process.env.SESSION_SECRET;
}

let pool = null;
let poolPromise = null;

function createPool() {
  if (pool) return pool;

  pool = new Pool({
    host: process.env.PG_HOST || 'localhost',
    port: parseInt(process.env.PG_PORT || '5432', 10),
    database: process.env.PG_DATABASE || 'postgres',
    user: process.env.PG_USER || 'postgres',
    password: process.env.PG_PASSWORD || 'postgres',
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 2000
  });

  pool.on('error', (err) => {
    console.error('[config] Unexpected PostgreSQL pool error:', err.message);
  });

  return pool;
}

function getPool() {
  if (!pool) {
    return createPool();
  }
  return pool;
}

async function query(text, params) {
  const p = getPool();
  const start = Date.now();
  try {
    const result = await p.query(text, params);
    const duration = Date.now() - start;
    if (duration > 1000) {
      console.warn(`[config] Slow query (${duration}ms):`, text.substring(0, 100));
    }
    return result;
  } catch (err) {
    console.error(`[config] Query error:`, err.message);
    throw err;
  }
}

function isProduction() {
  return process.env.NODE_ENV === 'production';
}

function isSecureCookie() {
  return isProduction();
}

// Number of reverse-proxy hops in front of this process (Cloudflare -> Caddy -> node = 1
// trusted local hop). Without this, Express always sees req.protocol === 'http',
// express-session refuses to emit the `Secure` cookie, and login silently issues no
// session at all. Overridable for unusual topologies.
function getTrustProxy() {
  const raw = process.env.TRUST_PROXY;
  if (raw === undefined || raw === '') return 1;
  if (raw === 'false' || raw === '0') return false;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : raw;
}

// Real client IP for rate limiting. Cloudflare overwrites CF-Connecting-IP, so it
// cannot be spoofed by the caller; fall back to the proxy-resolved req.ip.
function clientIp(req) {
  const cf = req.get && req.get('cf-connecting-ip');
  if (cf) return String(cf).split(',')[0].trim();
  const real = req.get && req.get('x-real-ip');
  if (real) return String(real).split(',')[0].trim();
  return req.ip || 'unknown';
}

const ALLOWED_ORIGINS = [
  'https://blnq.org',
  'https://www.blnq.org',
  'https://api.blnq.org'
];

function getAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.includes(origin)) return origin;
  if (process.env.NODE_ENV !== 'production') return origin;
  return false;
}

class ApiError extends Error {
  constructor(statusCode, message, details = null) {
    super(message);
    this.statusCode = statusCode;
    this.details = details;
    this.name = 'ApiError';
  }

  toJSON() {
    return {
      error: this.message,
      ...(this.details && { details: this.details })
    };
  }
}

function errorHandler(err, req, res, next) {
  console.error(`[error] ${err.message}`, {
    path: req.path,
    method: req.method,
    stack: process.env.NODE_ENV !== 'production' ? err.stack : undefined
  });

  if (err instanceof ApiError) {
    return res.status(err.statusCode).json(err.toJSON());
  }

  if (res.headersSent) return next(err);

  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON in request body' });
  }

  // body-parser: payload larger than the configured limit
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: `Request body too large (max ${MAX_BODY_SIZE})` });
  }

  // multer (file uploads)
  if (err.name === 'MulterError') {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({ error: err.code === 'LIMIT_FILE_SIZE'
      ? 'File too large' : `Upload error: ${err.code}` });
  }
  if (err instanceof Error && /^(File type not allowed|Unsupported file type)/.test(err.message)) {
    return res.status(415).json({ error: err.message });
  }
  // busboy/multipart parse problems and null bytes in filenames are client errors
  if (err instanceof Error &&
      /Malformed part header|Unexpected end of form|File too long|invalid null byte|"path" argument/i.test(err.message)) {
    return res.status(400).json({ error: 'Malformed upload' });
  }

  // postgres: invalid input syntax (e.g. a non-UUID in a uuid column) is a client error
  if (err.code === '22P02') {
    return res.status(400).json({ error: 'Invalid identifier format' });
  }
  // postgres: unique violation
  if (err.code === '23505') {
    return res.status(409).json({ error: 'Resource already exists' });
  }
  // postgres: not-null / check violation caused by a bad request body
  if (err.code === '23502' || err.code === '23514') {
    return res.status(400).json({ error: 'Invalid request payload' });
  }

  res.status(500).json({ error: 'Internal server error' });
}

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

// Run `fn(tx)` on a dedicated connection inside a single transaction.
// tx has .query(text, params). Rolls back on any throw, always releases.
async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_e) { /* connection is gone */ }
    throw err;
  } finally {
    client.release();
  }
}

const UPLOAD_DIR = process.env.UPLOAD_DIR || '/var/www/vhosts/blnq.org/public_html/uploads';
const SPACE_DIR = process.env.SPACE_DIR || '/var/www/vhosts/blnq.org/public_html/space';
const MAX_BODY_SIZE = '10mb';

const AI_STUDY_URL = process.env.AI_STUDY_URL || 'http://192.168.1.33:8080';
const AI_STUDY_MODEL = process.env.AI_STUDY_MODEL || 'gemma4:e2b';
const AI_STUDY_TIMEOUT = parseInt(process.env.AI_STUDY_TIMEOUT || '120000', 10);

// ── internal fetches must never go through an outbound proxy ────────────────
// Node ≥24 routes global fetch() through HTTP(S)_PROXY when
// NODE_USE_ENV_PROXY=1 — and /etc/default/blnq-api (the unit's EnvironmentFile)
// ships proxy env. A dead proxy port turned EVERY AI review into
// "fetch failed" (ECONNREFUSED) while curl on the same box reached the model
// fine — the model was never the problem, the request never left this host
// correctly. The AI endpoint is INTERNAL (LAN), so its host is unconditionally
// added to the proxy bypass list at load time.
//
// Measured on this box (node v24.22.3): the bypass only honours LOWERCASE
// `no_proxy` — uppercase NO_PROXY alone did NOT bypass — so set both, and set
// them at runtime BEFORE the first fetch (verified working).
try {
  const _aiHost = new URL(AI_STUDY_URL).hostname;
  const _npList = new Set(
    `${process.env.no_proxy || ''},${process.env.NO_PROXY || ''}`
      .split(',').map(s => s.trim()).filter(Boolean));
  if (_aiHost && !_npList.has('*') && !_npList.has(_aiHost)) {
    _npList.add(_aiHost);
    const _joined = [..._npList].join(',');
    process.env.no_proxy = _joined;
    process.env.NO_PROXY = _joined;
    console.log(`[config] no-proxy belt: AI endpoint ${_aiHost} bypasses any outbound proxy`);
  }
} catch (_e) {
  // malformed AI_STUDY_URL — the fetch layer will report it plainly instead.
}

module.exports = {
  validateEnvironment,
  createPool,
  getPool,
  query,
  isProduction,
  isSecureCookie,
  getTrustProxy,
  clientIp,
  getAllowedOrigin,
  getSessionSecret,
  ApiError,
  errorHandler,
  asyncHandler,
  withTransaction,
  UPLOAD_DIR,
  SPACE_DIR,
  MAX_BODY_SIZE,
  ALLOWED_ORIGINS,
  AI_STUDY_URL,
  AI_STUDY_MODEL,
  AI_STUDY_TIMEOUT
};
