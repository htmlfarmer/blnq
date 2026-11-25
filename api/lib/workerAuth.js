// api/lib/workerAuth.js — HMAC verification for signed worker/CLI requests.
//
// Mirrors `_signed_headers()` in blnq-cli.py:
//   message  = `${ts}\n${nonce}\n${METHOD}\n${path}\n${sha256(rawBody)}`
//   signature= HMAC-SHA256(auth_token, message)
// Headers: Authorization: Bearer <token>, X-Auth-Timestamp, X-Auth-Nonce, X-Auth-Signature.
// `path` is the client-facing request path incl. query string (req.originalUrl).
//
// The token is minted per-install by the CLI (secrets.token_hex(32)) and stored
// at registration (trust-on-first-use). Nonces are replay-cached in memory.

const crypto = require('crypto');
const { query, asyncHandler } = require('./config');

const WINDOW_S = 300; // ±5 min clock-skew window
const nonces = new Map(); // nonce -> expiresAtMs

function _pruneNonces() {
  if (nonces.size < 10000) return;
  const now = Date.now();
  for (const [k, exp] of nonces) if (exp < now) nonces.delete(k);
}

async function getWorker(workerId) {
  const r = await query('SELECT * FROM workers WHERE worker_id = $1', [workerId]);
  return r.rows[0] || null;
}

function verifySignature(req, token) {
  const ts = req.get('X-Auth-Timestamp');
  const nonce = req.get('X-Auth-Nonce');
  const sig = req.get('X-Auth-Signature');
  const auth = req.get('Authorization') || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : null;

  if (!token) return { ok: false, reason: 'worker has no auth token — re-register' };
  if (!bearer || bearer !== token) return { ok: false, reason: 'bearer token mismatch' };
  if (!ts || !nonce || !sig) return { ok: false, reason: 'missing signature headers' };

  const now = Math.floor(Date.now() / 1000);
  const tsN = parseInt(ts, 10);
  if (!Number.isFinite(tsN) || Math.abs(now - tsN) > WINDOW_S)
    return { ok: false, reason: 'timestamp outside ±' + WINDOW_S + 's window' };

  _pruneNonces();
  if (nonces.has(nonce)) return { ok: false, reason: 'nonce replay' };

  const body = req.rawBody || (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
  const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
  const msg = `${ts}\n${nonce}\n${req.method.toUpperCase()}\n${req.originalUrl}\n${bodyHash}`;
  const expect = crypto.createHmac('sha256', token).update(msg).digest('hex');

  const a = Buffer.from(expect, 'hex');
  const b = Buffer.from(String(sig), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
    return { ok: false, reason: 'bad signature' };

  nonces.set(nonce, (tsN + WINDOW_S) * 1000);
  return { ok: true };
}

// Resolve worker_id from body, header, or :workerId route param, then verify.
const requireWorkerSignature = field => asyncHandler(async (req, res, next) => {
  if (process.env.BLNQ_REQUIRE_JOB_AUTH === '0') { req.worker = null; return next(); }
  const workerId = (field && req.body && req.body[field])
    || req.get('X-Worker-Id')
    || (req.params && req.params.workerId)
    || (req.params && req.params.jobId && null);
  if (!workerId) return res.status(400).json({ error: 'worker_id required' });
  const worker = await getWorker(workerId);
  if (!worker) return res.status(404).json({ error: 'worker not found — re-register' });
  if (!worker.is_active) return res.status(403).json({ error: 'worker inactive' });
  const v = verifySignature(req, worker.auth_token);
  if (!v.ok) return res.status(401).json({ error: 'signature check failed: ' + v.reason });
  req.worker = worker;
  next();
});

module.exports = { requireWorkerSignature, verifySignature, getWorker };
