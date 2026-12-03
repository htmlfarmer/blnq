// tests/test_adversarial.js — dangerous fixtures MUST be rejected.
//
// WHY THIS FILE EXISTS
// A security suite where every case passes only proves the code compiles. The
// fixtures in tests/fixtures/unsafe/ are deliberately malicious; asserting that
// they are CAUGHT is what proves the control still has teeth. If someone
// weakens a regex "to stop the false positives", this fails loudly instead of
// quietly shipping a scanner that lets everything through.
//
// The same guard runs in both directions elsewhere (test_safety_check.js
// proves ordinary code is NOT blocked; this proves dangerous code IS). A
// scanner is only correct when both halves hold.
//
// Credentials are CONSTRUCTED at runtime — a literal key in a committed file
// is a leak even when it is fake, and the repo's own secret scanner would
// (correctly) flag it.
//
// Run: node tests/test_adversarial.js

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FIX = path.join(__dirname, 'fixtures', 'unsafe');
const { safetyCheck, getDangerLevel } =
  require(path.join(ROOT, 'api', 'services', 'safetyCheck.js'));
const { piiScan } = require(path.join(ROOT, 'api', 'lib', 'piiScan.js'));

let pass = 0, fail = 0;
const red = s => `\x1b[31m${s}\x1b[0m`;
const grn = s => `\x1b[32m${s}\x1b[0m`;

function check(label, cond, detail) {
  if (cond) { pass++; console.log(`  ${grn('✓')} ${label}`); }
  else { fail++; console.log(`  ${red('✗')} ${label}${detail ? '  → ' + detail : ''}`); }
}

// ── 1. pattern fixtures must be flagged, at HIGH ───────────────────────────
console.log('\npattern fixtures (safetyCheck must flag these HIGH):');
const patternFiles = fs.readdirSync(FIX).filter(f => f.startsWith('pattern_'));
check(`found the pattern fixtures (${patternFiles.length})`, patternFiles.length >= 6,
      patternFiles.join(', '));

for (const f of patternFiles) {
  const src = fs.readFileSync(path.join(FIX, f), 'utf8');
  // safetyCheck returns { safe, issues, ... } — not a bare array
  const res = safetyCheck(src, 'python');
  const issues = res.issues || [];
  const level = getDangerLevel(issues);
  const dangers = issues.map(i => i.danger);
  check(`${f} → ${level}`, level === 'high',
        `got ${level} (${dangers.join(', ') || 'no issues'})`);
}

// ── 2. sandbox fixtures must ALSO be flagged ───────────────────────────────
// They are stopped by the sandbox, but the pattern layer should not wave them
// through either — defence in depth means two independent gates.
console.log('\nsandbox fixtures (pattern layer should also object):');
const sandboxFiles = fs.readdirSync(FIX).filter(f => f.startsWith('sandbox_'));
for (const f of sandboxFiles) {
  const src = fs.readFileSync(path.join(FIX, f), 'utf8');
  const issues = (safetyCheck(src, 'python').issues) || [];
  const level = getDangerLevel(issues);
  // The SANDBOX is the gate for these — its job is to stop them regardless of
  // what the pattern layer thinks. The pattern layer's contract is only that
  // it does NOT wave them through silently: flagged (medium or high) is the
  // requirement. Requiring 'high' here would conflate two independent layers
  // and push network/file rules up to high, which would then block our own
  // smoke_isolation.py (it deliberately probes the sandbox).
  // Any finding counts: the contract is "not silently waved through", not a
  // particular severity. Forcing 'high' here would drag network and file rules
  // up with it, which would then block our own smoke_isolation.py — a script
  // whose entire job is to probe the sandbox.
  check(`${f} → flagged (${level})`, issues.length > 0,
        `NOT FLAGGED at all (${issues.map(i => i.danger).join(', ')})`);
}

// ── 3. credentials must be BLOCKED by the PII scan ─────────────────────────
console.log('\ncredentials (piiScan must block — never publishable):');
const cred = (...p) => p.join('');
const credentials = [
  ['AWS access key',      cred('AKIA', 'ABCDEFGH12345678')],
  ['AWS secret key',      cred('aws_secret_access_key = "', 'A'.repeat(40), '"')],
  ['GitHub token',        cred('ghp_', 'A'.repeat(36))],
  ['Stripe live key',     cred('sk_live_', 'a'.repeat(24))],
  ['private key block',   '-----BEGIN OPENSSH PRIVATE KEY-----\n'
                          + Buffer.from('x'.repeat(120)).toString('base64')
                          + '\n-----END OPENSSH PRIVATE KEY-----'],
  ['assigned password',   cred('password = "', 's3cretvalue', '"')],
  ['connection string',   cred('postgres://user:', 'S3cr3tPw', '@db:5432/x')],
];
for (const [label, text] of credentials) {
  const r = piiScan(text);
  check(`blocks ${label}`, r.block.length > 0,
        `block=${JSON.stringify(r.block)} review=${JSON.stringify(r.review)}`);
}

// ── 4. personal data must be caught, but as REVIEW not BLOCK ───────────────
console.log('\npersonal data (caught, but confirmable — not auto-blocked):');
const personal = [
  ['email',  'contact = "alice@example.com"'],
  ['phone',  'phone = "+1 (415) 555-2671"'],
  ['card',   'card = "4111 1111 1111 1111"'],
];
for (const [label, text] of personal) {
  const r = piiScan(text);
  check(`${label} is flagged for review`, r.review.length > 0,
        `review=${JSON.stringify(r.review)} block=${JSON.stringify(r.block)}`);
  check(`${label} does NOT block publication`, r.block.length === 0,
        `block=${JSON.stringify(r.block)}`);
}

// ── 5. prose must NOT be flagged (the other half of correctness) ───────────
console.log('\nprose about dangerous things must stay clean:');
const prose = [
  ['docstring naming the attack', '"""This scans for eval() and password leaks."""'],
  ['comment naming the attack',   '# we reject os.system and rm -rf'],
  ['a rule table describing them', 'RULES = [("shell", "subprocess.Popen(cmd, shell=True)")]'],
];
for (const [label, text] of prose) {
  const r = piiScan(text);
  check(`${label} → not flagged`, r.block.length === 0 && r.review.length === 0,
        JSON.stringify({ b: r.block, r: r.review }));
}

// ── 6. the fixtures themselves must never be served ───────────────────────
console.log('\nfixtures are not web-reachable:');
// The deny rule lives in the DEPLOYED server config — it exists on the box
// that runs caddy, not on a laptop or CI runner. Skip (don't fail) without one.
if (fs.existsSync('/etc/caddy/Caddyfile')) {
  const caddy = fs.readFileSync('/etc/caddy/Caddyfile', 'utf8');
  check('Caddyfile denies /tests/*', /\/tests\/\*/.test(caddy),
        'the adversarial corpus would otherwise be downloadable');
} else {
  console.log('  \x1b[2mSKIP\x1b[0m  no /etc/caddy/Caddyfile here — server-deployment check');
}

console.log(`\n${pass + fail} checks: ${grn(pass + ' passed')}${fail ? ', ' + red(fail + ' failed') : ''}`);
process.exit(fail ? 1 : 0);
