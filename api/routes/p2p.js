// api/routes/p2p.js — the relay: end-to-end encrypted message passing.
//
//   POST /api/p2p/send     {from,to,type,ts,nonce,ct,sig}  → store ciphertext
//   GET  /api/p2p/inbox    ?wait=&limit=                   → long-poll for it
//   POST /api/p2p/ack      {ids:[msg_id,…]}                → drop delivered
//
// What the hub can and cannot do:
//   SEES   sender, recipient, type, size, timestamps
//   CANNOT read the body (AEAD to the recipient's X25519 key),
//          re-address it (AAD binds from/to/type/ts/nonce),
//          forge one (Ed25519 sig checked against the sender's registered key),
//          replay one (nonce cache + freshness window).
//
// Auth is stateless and asymmetric: the sender's signature over the envelope is
// the proof, and inbox reads carry an Ed25519 signature over
// (method, path, ts, nonce) so no session and no shared secret is involved —
// unlike the HMAC worker scheme, the hub itself cannot impersonate a peer.

const express = require('express');
const crypto = require('crypto');
const { query, asyncHandler, ApiError } = require('../lib/config');
const { canonicalize, principalIdFromRaw } = require('../lib/attest');
const { isKnownPrincipalId } = require('../lib/attestation-contract');
const p2pCrypto = require('../lib/p2pCrypto');
const store = require('../lib/p2pStore');

const router = express.Router();

const FRESH_S = 300;              // clock skew allowance, mirrors workerAuth.js
const NONCE_TTL_MS = (FRESH_S * 2) * 1000;
const nonces = new Map();         // nonce -> expiry (replay guard)

function pruneNonces(now = Date.now()) {
  if (nonces.size < 10000) {
    for (const [k, exp] of nonces) if (exp <= now) nonces.delete(k);
    return;
  }
  // Past the cap, drop everything expired; if STILL too big, the map is being
  // hammered and clearing it wholesale is safer than growing without bound.
  for (const [k, exp] of nonces) if (exp <= now) nonces.delete(k);
  if (nonces.size >= 10000) nonces.clear();
}

function freshNonce(nonce, ts) {
  if (!nonce || typeof nonce !== 'string' || nonce.length < 8 || nonce.length > 64) return false;
  const now = Date.now();
  pruneNonces(now);
  if (nonces.has(nonce)) return false;           // replay
  nonces.set(nonce, now + NONCE_TTL_MS);
  return true;
}

function tsFresh(ts) {
  const t = Number(ts);
  return Number.isSafeInteger(t) && Math.abs(Math.floor(Date.now() / 1000) - t) <= FRESH_S;
}

function b64(raw) {
  return Buffer.isBuffer(raw) ? raw.toString('base64') : String(raw || '');
}

// Cache peer keys: every inbox delivery would otherwise cost a lookup, and a
// peer's X25519 key changes rarely (only on re-key).
const _peerKeys = new Map();
async function senderKey(principalId) {
  if (_peerKeys.has(principalId)) return _peerKeys.get(principalId);
  try {
    const r = await query('SELECT p2p_public_key FROM principals WHERE principal_id = $1',
                          [principalId]);
    const key = (r.rows[0] && r.rows[0].p2p_public_key) || null;
    if (_peerKeys.size > 500) _peerKeys.clear();
    _peerKeys.set(principalId, key);
    return key;
  } catch { return null; }
}

// Identify the caller by public key + a signature over the request line.
async function requirePrincipal(req, _res, next) {
  try {
    const pub = req.headers['x-p2p-public'];
    const ts = req.headers['x-p2p-ts'];
    const nonce = req.headers['x-p2p-nonce'];
    const sig = req.headers['x-p2p-sig'];
    if (!pub || !ts || !nonce || !sig) {
      return next(new ApiError(400, 'missing X-P2P-Public/Ts/Nonce/Sig'));
    }
    let raw;
    try { raw = Buffer.from(String(pub), 'base64'); } catch { raw = null; }
    if (!raw || raw.length !== 32) return next(new ApiError(400, 'bad public key'));
    if (!tsFresh(ts)) return next(new ApiError(400, 'stale timestamp'));
    if (!freshNonce(String(nonce), ts)) return next(new ApiError(401, 'nonce replay'));

    // req.originalUrl includes the query string, so the signature covers it too.
    const ok = p2pCrypto.verifyRequest(req.method, req.originalUrl, ts, String(nonce), sig, raw);
    if (!ok) return next(new ApiError(401, 'bad request signature'));

    const pid = principalIdFromRaw(raw);
    const r = await query('SELECT principal_id, is_active FROM principals WHERE principal_id = $1', [pid]);
    if (!r.rows[0]) return next(new ApiError(404, 'principal not registered — POST /api/attest/principal first'));
    if (!r.rows[0].is_active) return next(new ApiError(403, 'principal suspended'));

    req.principal = { id: pid, public_key: pub };
    next();
  } catch (e) {
    next(e);
  }
}

// ── transport config ──────────────────────────────────────────────────────
// Tells peers where the UDP rendezvous actually lives. Resolving HUB would give
// Cloudflare's address, which carries no UDP for us — so this is operator-set
// origin data, not something the client can derive.
router.get('/config', asyncHandler(async (_req, res) => {
  const rendezvous = require('../lib/p2pRendezvous');
  const host = rendezvous.publicHost();
  res.json({
    data: {
      rendezvous_host: host || null,
      rendezvous_port: rendezvous.PORT,
      direct_available: !!host && !!rendezvous.stats().running,
      relay: '/api/p2p',
      note: host ? undefined
                 : 'rendezvous host not configured — set BLNQ_P2P_RENDEZVOUS_HOST or api/.p2p.json',
    },
  });
}));

// ── key lookup ────────────────────────────────────────────────────────────
// Public by design: a peer's X25519 key has to be fetchable before any trust
// relationship exists. It is public key material, not a secret.
router.get('/key/:principalId', asyncHandler(async (req, res) => {
  const r = await query(
    `SELECT principal_id, name, role, p2p_public_key
       FROM principals WHERE principal_id = $1`,
    [req.params.principalId]
  );
  if (!r.rows[0]) throw new ApiError(404, 'unknown principal');
  if (!r.rows[0].p2p_public_key) {
    throw new ApiError(404, 'principal has no P2P key — ask them to register with p2p_public_key');
  }
  res.json({
    data: {
      principal_id: r.rows[0].principal_id,
      name: r.rows[0].name,
      role: r.rows[0].role,
      p2p_public_key: r.rows[0].p2p_public_key,
    },
  });
}));

// ── send ──────────────────────────────────────────────────────────────────
router.post('/send', asyncHandler(async (req, res) => {
  const { from, to, type, ts, nonce, ct, sig } = req.body || {};
  if (!from || !to || !ct || !sig) {
    throw new ApiError(400, 'from, to, ct and sig are required');
  }
  if (!isKnownPrincipalId(from) || !isKnownPrincipalId(to)) {
    throw new ApiError(400, 'from/to must be hivv_<32 hex>');
  }
  if (!tsFresh(ts)) throw new ApiError(400, 'stale timestamp');
  if (!freshNonce(String(nonce || ''), String(ts))) throw new ApiError(401, 'nonce replay');

  const envelope = { v: 1, from, to, type: String(type || 'dm').slice(0, 24),
                     ts: Number(ts), nonce: String(nonce), ct: String(ct) };

  // Verify against the SENDER'S REGISTERED key — this is what makes the hub
  // unable to author a message on someone else's behalf.
  const sender = await query('SELECT public_key, is_active FROM principals WHERE principal_id = $1', [from]);
  if (!sender.rows[0]) throw new ApiError(404, 'sender principal not registered');
  if (!sender.rows[0].is_active) throw new ApiError(403, 'sender principal suspended');
  if (!p2pCrypto.verifyPayload(envelope, sig, sender.rows[0].public_key)) {
    throw new ApiError(400, 'invalid message signature');
  }

  // Refuse to accept mail for a mailbox that does not exist — otherwise the
  // relay silently accumulates undeliverable ciphertext.
  const recip = await query('SELECT principal_id FROM principals WHERE principal_id = $1', [to]);
  if (!recip.rows[0]) throw new ApiError(404, 'recipient principal not registered');

  const out = await store.enqueue({
    sender: from, recipient: to, type: envelope.type,
    payload: JSON.stringify({ ...envelope, sig }),
  });
  if (!out.ok) throw new ApiError(out.code || 500, out.error || 'enqueue failed');

  res.status(201).json({
    data: { msg_id: out.msg_id, bytes: out.bytes, to, type: envelope.type },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

// ── inbox (long-poll) ─────────────────────────────────────────────────────
router.get('/inbox', requirePrincipal, asyncHandler(async (req, res) => {
  const waitMs = Math.min(Math.max(parseInt(req.query.wait, 10) || 0, 0), 50000);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);

  let rows = await store.fetchUnacked(req.principal.id, limit);
  if (!rows.length && waitMs > 0) {
    // Register BEFORE the second read so a message arriving between the read and
    // the registration cannot be missed (the classic long-poll race).
    const woken = store.waitFor(req.principal.id, waitMs);
    rows = await store.fetchUnacked(req.principal.id, limit);
    if (!rows.length) await woken;
    if (!rows.length) rows = await store.fetchUnacked(req.principal.id, limit);
  }

  res.json({
    data: {
      principal_id: req.principal.id,
      messages: await Promise.all(rows.map(async (m) => ({
        msg_id: m.msg_id, from: m.sender, type: m.type, bytes: m.bytes,
        created_at: m.created_at,
        // the signed envelope, still opaque to us
        envelope: typeof m.payload === 'string' ? JSON.parse(m.payload) : m.payload,
        // sender's X25519 key, so the recipient can decrypt without a second
        // round trip. Public material, so the hub leaking it costs nothing.
        from_p2p_key: await senderKey(m.sender),
      }))),
    },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

// ── ack ───────────────────────────────────────────────────────────────────
router.post('/ack', requirePrincipal, asyncHandler(async (req, res) => {
  const { ids } = req.body || {};
  const removed = await store.ack(req.principal.id, ids);
  res.json({ data: { acked: removed } });
}));

// ── debug/stats ───────────────────────────────────────────────────────────
router.get('/stats', requirePrincipal, asyncHandler(async (_req, res) => {
  const counts = await query(
    `SELECT COUNT(*)::int AS pending,
            COALESCE(SUM(bytes),0)::bigint AS bytes
       FROM p2p_messages WHERE expires_at > NOW()`
  );
  res.json({ data: { ...counts.rows[0], ...store.stats() } });
}));

module.exports = { router };
