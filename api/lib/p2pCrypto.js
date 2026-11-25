// api/lib/p2pCrypto.js — Node half of the P2P crypto suite.
//
// MUST stay byte-identical to the pure-stdlib implementation in blnq-cli.py and
// to the browser implementation in js/p2p.js. All three are checked against each
// other by tests/test_p2p_cross.py — if they drift, messages stop decrypting
// (fail-closed), but the drift itself must never go unnoticed.
//
// Construction (see the header of blnq-cli.py's P2P section for why):
//   key agreement : X25519
//   KDF           : HKDF-SHA256 (RFC 5869)
//   confidentiality: HMAC-SHA256 in counter mode (HMAC as a PRF keystream)
//   integrity     : HMAC-SHA256 encrypt-then-MAC, separate key
//
// HMAC-SHA256 is the lowest common denominator across Python's stdlib, Node and
// WebCrypto — which is exactly why the suite is not built on AES-GCM.

const crypto = require('crypto');
const { canonicalize, principalIdFromRaw, publicKeyFromRaw } = require('./attest');

const P2P_INFO = Buffer.from('blnq-p2p-v1', 'utf8');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

// ── X25519 ────────────────────────────────────────────────────────────────
function x25519PublicKey(seed32) {
  const seed = Buffer.isBuffer(seed32) ? seed32 : Buffer.from(seed32, 'hex');
  if (seed.length !== 32) throw new Error('x25519 seed must be 32 bytes');
  const priv = crypto.createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, seed]),
                                         format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(priv);
  return pub.export({ format: 'der', type: 'spki' }).subarray(-32);
}

function x25519Shared(privateSeed32, peerPublicRaw) {
  const priv = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX,
                        Buffer.isBuffer(privateSeed32) ? privateSeed32 : Buffer.from(privateSeed32, 'hex')]),
    format: 'der', type: 'pkcs8',
  });
  const peer = Buffer.isBuffer(peerPublicRaw) ? peerPublicRaw : Buffer.from(peerPublicRaw, 'hex');
  if (peer.length !== 32) throw new Error('x25519 public key must be 32 bytes');
  const pub = crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, peer]),
                                       format: 'der', type: 'spki' });
  return crypto.diffieHellman({ privateKey: priv, publicKey: pub });
}

// Separate encryption identity from the signing identity (domain separation).
function p2pSeedFromSigningKey(edSeed32) {
  return hmac('blnq-x25519-v1', Buffer.isBuffer(edSeed32) ? edSeed32 : Buffer.from(edSeed32, 'hex'));
}

// ── HKDF-SHA256 (RFC 5869) ───────────────────────────────────────────────
function hkdfSha256(ikm, salt, info, length) {
  // crypto.hkdfSync implements RFC 5869 exactly as the Python reference does.
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));
}

function p2pSessionKeys(shared, sessionId) {
  const sid = Buffer.isBuffer(sessionId) ? sessionId : Buffer.from(sessionId);
  const kEnc = hkdfSha256(shared, P2P_INFO, Buffer.concat([Buffer.from('enc|', 'utf8'), sid]), 32);
  const kMac = hkdfSha256(shared, P2P_INFO, Buffer.concat([Buffer.from('mac|', 'utf8'), sid]), 32);
  return { kEnc, kMac };
}

// ── AEAD ──────────────────────────────────────────────────────────────────
// HMAC-SHA256 in counter mode as the keystream; separate key for the tag so a
// forgery attempt cannot use the encryption oracle.
function keystream(kEnc, nonce, length) {
  const out = Buffer.alloc(Math.ceil(length / 32) * 32);
  for (let ctr = 0, off = 0; off < out.length; ctr++, off += 32) {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(ctr, 0);
    hmac(kEnc, Buffer.concat([nonce, counter])).copy(out, off);
  }
  return out.subarray(0, length);
}

function aeadEncrypt(kEnc, kMac, nonce, plaintext, aad) {
  const n = Buffer.isBuffer(nonce) ? nonce : Buffer.from(nonce);
  if (n.length !== 16) throw new Error('nonce must be 16 bytes');
  const pt = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext);
  const a = Buffer.isBuffer(aad) ? aad : Buffer.from(aad || '', 'utf8');
  const ks = keystream(kEnc, n, pt.length);
  const ct = Buffer.alloc(pt.length);
  for (let i = 0; i < pt.length; i++) ct[i] = pt[i] ^ ks[i];
  const tag = hmac(kMac, Buffer.concat([n, a, ct]));
  return Buffer.concat([n, tag, ct]);
}

function aeadDecrypt(kEnc, kMac, blob, aad) {
  const b = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  if (b.length < 48) return null;
  const n = b.subarray(0, 16), tag = b.subarray(16, 48), ct = b.subarray(48);
  const a = Buffer.isBuffer(aad) ? aad : Buffer.from(aad || '', 'utf8');
  const expect = hmac(kMac, Buffer.concat([n, a, ct]));
  // timingSafeEqual throws on length mismatch; lengths are both 32 here.
  if (!crypto.timingSafeEqual(tag, expect)) return null;
  const ks = keystream(kEnc, n, ct.length);
  const pt = Buffer.alloc(ct.length);
  for (let i = 0; i < ct.length; i++) pt[i] = ct[i] ^ ks[i];
  return pt;
}

// ── envelope helpers ──────────────────────────────────────────────────────
// AAD binds the ciphertext to its routing metadata, so the hub cannot re-address
// an envelope (swap `to`), reclassify it (`type`) or replay an old one (`ts`).
function aadFor(env) {
  // MUST go through canonicalize(): the Python and browser implementations sort
  // keys, so building this with JSON.stringify's insertion order would produce
  // different AAD bytes and every decryption would fail.
  return Buffer.from(canonicalize({
    v: 1,
    from: env.from,
    to: env.to,
    type: env.type,
    ts: env.ts,
    nonce: env.nonce,
  }), 'utf8');
}

// ── signing (canonical JSON, Ed25519) ─────────────────────────────────────
// Reuses the canonicalization from attest.js so a signature made by the CLI
// verifies here and vice versa. Kept separate from verifyEnvelope() because
// transport messages are not attestations — they have no `kind`/`subject`.
function signPayload(payload, privateKey) {
  const copy = { ...payload };
  delete copy.sig;
  return crypto.sign(null, Buffer.from(canonicalize(copy), 'utf8'), privateKey).toString('base64');
}

function verifyPayload(payload, signatureB64, rawPublicKey) {
  if (!payload || typeof payload !== 'object') return false;
  let raw;
  try {
    raw = Buffer.isBuffer(rawPublicKey) ? rawPublicKey : Buffer.from(String(rawPublicKey), 'base64');
  } catch { return false; }
  if (raw.length !== 32) return false;
  // The claimed sender must be derived from the key presented, or a valid
  // signature under someone else's key could be passed off as anyone.
  if (payload.from && principalIdFromRaw(raw) !== payload.from) return false;
  const copy = { ...payload };
  delete copy.sig;
  try {
    return crypto.verify(null, Buffer.from(canonicalize(copy), 'utf8'), publicKeyFromRaw(raw),
                         Buffer.from(String(signatureB64 || ''), 'base64'));
  } catch { return false; }
}

// Stateless request auth for inbox reads: sign (method, path, ts, nonce) with the
// principal's key. Proves possession without a session and without a shared
// secret the hub could use to impersonate the peer.
function signRequest(method, path, ts, nonce, privateKey) {
  const msg = `${method.toUpperCase()}\n${path}\n${ts}\n${nonce}`;
  return crypto.sign(null, Buffer.from(msg, 'utf8'), privateKey).toString('base64');
}

function verifyRequest(method, path, ts, nonce, signatureB64, rawPublicKey) {
  let raw;
  try {
    raw = Buffer.isBuffer(rawPublicKey) ? rawPublicKey : Buffer.from(String(rawPublicKey), 'base64');
  } catch { return false; }
  if (raw.length !== 32) return false;
  const msg = `${method.toUpperCase()}\n${path}\n${ts}\n${nonce}`;
  try {
    return crypto.verify(null, Buffer.from(msg, 'utf8'), publicKeyFromRaw(raw),
                         Buffer.from(String(signatureB64 || ''), 'base64'));
  } catch { return false; }
}

module.exports = {
  P2P_INFO,
  x25519PublicKey,
  x25519Shared,
  p2pSeedFromSigningKey,
  hkdfSha256,
  p2pSessionKeys,
  aeadEncrypt,
  aeadDecrypt,
  aadFor,
  signPayload,
  verifyPayload,
  signRequest,
  verifyRequest,
};
