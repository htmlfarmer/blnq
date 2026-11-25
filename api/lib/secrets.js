// api/lib/secrets.js — at-rest encryption for per-job secrets (API keys etc).
// AES-256-GCM, key from BLNQ_SECRETS_KEY (hex/base64/any string → scrypt) or a
// persisted 0600 keyfile. Secrets are only ever decrypted for a SIGNED worker's
// claim response (over TLS in production) — never for list/get.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const KEYFILE = process.env.BLNQ_SECRETS_KEYFILE || path.join(__dirname, '..', '.secrets.key');
const MAX_KEYS = 8;
const MAX_VAL = 8 * 1024;
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

let _key = null;
function getKey() {
  if (_key) return _key;
  let secret = process.env.BLNQ_SECRETS_KEY || '';
  if (!secret) {
    try {
      secret = fs.readFileSync(KEYFILE, 'utf8').trim();
    } catch (_e) {
      secret = crypto.randomBytes(32).toString('hex');
      try {
        fs.writeFileSync(KEYFILE, secret, { mode: 0o600 });
        console.log('[secrets] new key persisted to ' + KEYFILE);
      } catch (e) {
        console.error('[secrets] cannot persist keyfile (ephemeral key this boot):', e.message);
      }
    }
  }
  _key = crypto.scryptSync(secret, 'blnq-job-secrets-v2', 32);
  return _key;
}

function validateSecrets(raw) {
  if (raw == null) return { ok: true, value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'secrets must be an object' };
  const keys = Object.keys(raw);
  if (keys.length > MAX_KEYS) return { ok: false, error: `too many secrets (max ${MAX_KEYS})` };
  for (const k of keys) {
    if (!NAME_RE.test(k)) return { ok: false, error: `invalid secret name '${k}'` };
    if (typeof raw[k] !== 'string') return { ok: false, error: `secret ${k} must be a string` };
    if (raw[k].length > MAX_VAL) return { ok: false, error: `secret ${k} too long (max ${MAX_VAL})` };
  }
  return { ok: true, value: raw };
}

function encrypt(obj) {
  if (!obj || Object.keys(obj).length === 0) return null;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const enc = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return 'v2.' + iv.toString('base64') + '.' + enc.toString('base64') + '.' + c.getAuthTag().toString('base64');
}

function decrypt(blob) {
  if (!blob) return null;
  try {
    const [ver, ivB, dataB, tagB] = String(blob).split('.');
    if (ver !== 'v2') return null;
    const d = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(ivB, 'base64'));
    d.setAuthTag(Buffer.from(tagB, 'base64'));
    const out = Buffer.concat([d.update(Buffer.from(dataB, 'base64')), d.final()]);
    return JSON.parse(out.toString('utf8'));
  } catch (_e) {
    return null; // wrong key / tampered — job runs without secrets
  }
}

module.exports = { validateSecrets, encrypt, decrypt };
