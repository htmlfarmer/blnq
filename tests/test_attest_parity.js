// test_attest_parity.js — the two copies of attest.js must never drift.
//
// blnq and hivv each keep their own copy of the canonicalization + Ed25519
// module so neither site can be taken down by the other's file layout. That
// safety is only real if a parity test enforces it: if the copies diverge,
// every signature hivv issues becomes unverifiable on blnq and quorum silently
// stops counting the third validator.
//
// Run:  node tests/test_attest_parity.js   (from public_html/)

const path = require('path');
const fs = require('fs');

const BLNQ = path.join(__dirname, '..', 'api', 'lib', 'attest.js');
// Same rule as test_attestation_contract.js: the sibling checkout only exists
// on the box that runs both sites. HIVV_ROOT points it anywhere else.
const HIVV = process.env.HIVV_ROOT
  ? path.join(process.env.HIVV_ROOT, 'lib', 'attest.js')
  : '/var/www/vhosts/hivv.org/api/lib/attest.js';
if (!fs.existsSync(HIVV)) {
  console.log(`  SKIP  no hivv checkout at ${HIVV} — set HIVV_ROOT to run this parity test`);
  process.exit(0);
}

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  \x1b[32mPASS\x1b[0m  ${name}`); }
  else { fail++; console.log(`  \x1b[31mFAIL\x1b[0m  ${name}  ${detail || ''}`); }
}

let a, b;
try {
  a = require(BLNQ);
  b = require(HIVV);
} catch (e) {
  console.error('could not load both attest modules:', e.message);
  return process.exit(1);
}

console.log('\n== canonical JSON parity ==');
const CASES = [
  { v: 1, kind: 'source.review', subject: 'a'.repeat(64), issuer: 'pri_' + 'b'.repeat(32),
    issued_at: 1794870000, nonce: 'cafebabe', body: { verdict: 'safe' } },
  { v: 2, kind: 'source.review', subject: 'a'.repeat(64), issuer: 'hivv_' + 'b'.repeat(32),
    issued_at: 1794870000, nonce: 'cafebabe', body: { verdict: 'safe' } },
  { z: 1, a: 2, m: 3, B: 4, _: 5, '0': 6 },
  { nested: { yy: { qq: 1, aa: 2 }, bb: [{ z: 1, a: 2 }, null, true, false] } },
  { unicode: 'héllo 🐝 𠀀𠀁', escaped: 'quote " backslash \\ newline \n tab \t' },
  { empty_obj: {}, empty_list: [], empty_str: '', null: null },
  { neg: -42, zero: 0, big: 9007199254740991, min: -9007199254740991 },
  { a: 1, b: [1, [2, [3, [4, { deep: 'yes' }]]]] },
  { '🐝': 'honey', 'Ω': 'omega', '中': 'chinese' },
];
for (const [i, c] of CASES.entries()) {
  let ca, cb;
  try { ca = a.canonicalize(c); } catch (e) { ca = 'ERR:' + e.message; }
  try { cb = b.canonicalize(c); } catch (e) { cb = 'ERR:' + e.message; }
  check(`case ${i} identical`, ca === cb, `blnq=${String(ca).slice(0, 90)} hivv=${String(cb).slice(0, 90)}`);
}

console.log('\n== both must reject what the other rejects ==');
for (const [name, bad] of [['float', { a: 1.5 }], ['huge int', { a: 2 ** 60 }]]) {
  let ra = true, rb = true;
  try { a.canonicalize(bad); ra = false; } catch { /* expected */ }
  try { b.canonicalize(bad); rb = false; } catch { /* expected */ }
  check(`both reject ${name}`, ra && rb, `blnq raised=${!ra} hivv raised=${!rb}`);
}

console.log('\n== cross-signature: blnq signs -> hivv verifies, and back ==');
{
  const crypto = require('crypto');
  const seed = crypto.randomBytes(32);
  const mk = (mod) => {
    const priv = crypto.createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
      format: 'der', type: 'pkcs8',
    });
    const pub = crypto.createPublicKey(priv);
    return { priv, raw: mod.rawFromPublicKey(pub), mod };
  };
  const A = mk(a), B = mk(b);

  check('principal ids match', A.mod.principalIdFromRaw(A.raw) === B.mod.principalIdFromRaw(B.raw),
    `${A.mod.principalIdFromRaw(A.raw)} vs ${B.mod.principalIdFromRaw(B.raw)}`);

  const env = A.mod.buildEnvelope({
    kind: 'source.review', subject: 'c'.repeat(64),
    issuer: A.mod.principalIdFromRaw(A.raw),
    body: { verdict: 'safe', statement: 'parity test' },
    issued_at: 1794870000,
  });

  const sigA = A.mod.signEnvelope(env, A.priv);
  const vB = B.mod.verifyEnvelope(env, sigA, A.raw);
  check('blnq signature verifies on hivv', vB.ok, JSON.stringify(vB.problems));

  const sigB = B.mod.signEnvelope(env, B.priv);
  const vA = A.mod.verifyEnvelope(env, sigB, A.raw);
  check('hivv signature verifies on blnq', vA.ok, JSON.stringify(vA.problems));

  // Same key, tampered body — both must refuse.
  const tampered = JSON.parse(JSON.stringify(env));
  tampered.body.verdict = 'unsafe';
  check('blnq rejects tampered body from hivv',
    !A.mod.verifyEnvelope(tampered, sigB, A.raw).ok);
  check('hivv rejects tampered body from blnq',
    !B.mod.verifyEnvelope(tampered, sigA, A.raw).ok);
}

console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m`);
process.exit(fail ? 1 : 0);
