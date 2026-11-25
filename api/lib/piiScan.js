// api/lib/piiScan.js — what must NOT become public, found before it does.
//
// WHY THIS EXISTS SEPARATELY FROM safetyCheck
// safetyCheck asks "is this code dangerous to RUN?". This asks a different
// question: "does this content leak a PERSON?" Publishing is the one action we
// cannot undo — a scraped email address or a pasted password is public
// forever, even if the author later deletes the script. So it is checked at
// the moment of publication, not afterwards.
//
// THREE CLASSES, THREE RESPONSES
//   block  — a credential. Never publish, never warn-and-proceed.
//   review — personal data (email, phone, card, national id). Publish only
//            with an explicit, recorded confirmation from the author.
//   note   — low-risk identifiers. Reported, never blocking.
//
// REPORTING RULE (same as scan_secrets): findings carry the KIND and the LINE,
// never the matched value. Printing a live credential into a response is
// itself the leak we are trying to prevent.
//
// PROSE IS BLANKED FIRST — a docstring explaining "we scan for emails" must
// not trip the email scanner. Ordinary string literals are KEPT, because
// an API_KEY assignment inside a string is exactly what we look for
// for. (Same reasoning as scripts/scan_secrets.py `_blank_prose`.)

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE = /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?)?\d{3}[\s.-]?\d{4}\b/g;
const CARD = /\b(?:\d[ -]?){13,19}\b/g;
const SSN_US = /\b\d{3}-\d{2}-\d{4}\b/g;
const NATIONAL_ID = /\b\d{6}[- ]?\d{4}\b/g;          // e.g. Aadhaar / SIN-ish
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const MAC = /\b(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}\b/g;

// Credentials: these are BLOCK, always, no confirmation path.
const CREDENTIALS = [
  ['private key block', /-----BEGIN (?:RSA |OPENSSH |EC |DSA |ENCRYPTED )?PRIVATE KEY-----[\sA-Za-z0-9+/=]{40,}?-----END/g],
  ['aws access key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['github token', /\bgh[pousr]_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{22,}/g],
  ['stripe key', /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}/g],
  ['slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/g],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  ['assigned secret', /(?:secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|private[_-]?key)[A-Za-z0-9_-]*["']?[ \t]*[:=][ \t]*["']?[A-Za-z0-9+/_=-]{16,}/gi],
  ['assigned password', /(?:password|passwd|pwd)[A-Za-z0-9_-]*["']?[ \t]*[:=][ \t]*["']?[^\s"']{6,}/gi],
  ['bearer token', /\bBearer\s+[A-Za-z0-9._-]{24,}/g],
  ['connection string', /\b(?:postgres(?:ql)?|mongodb(?:\+srv)?|mysql|redis|amqp):\/\/[^\s:/@]+:[^\s@/]{3,}@/g],
];

// Personal data: REVIEW, not block — plenty of legitimate reasons to publish
// your own email in a script you wrote.
const PERSONAL = [
  ['email address', EMAIL],
  ['phone number', PHONE],
  ['payment card number', CARD],
  ['national id number', SSN_US],
  ['national id (10-digit)', NATIONAL_ID],
];

// Low-risk identifiers: NOTE only.
const IDENTIFIERS = [
  ['ipv4 address', IPV4],
  ['mac address', MAC],
];

const BLANKABLE = /(^|\n)[ \t]*(?:#|\/\/|\/\*)[^\n]*/g;   // line comments
const DOCSTRING = /(?:[rubfRUBF]{0,3})("""|''')[\s\S]*?\1/g;

/**
 * Blank comments and docstrings, preserving offsets (spaces, not deletion) so
 * reported line numbers still point at the original file.
 */
function blankProse(text) {
  let out = text;
  out = out.replace(DOCSTRING, m => m.replace(/[^\n]/g, ' '));
  out = out.replace(BLANKABLE, m => m.replace(/[^\n]/g, ' '));
  return out;
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

/**
 * Scan content for things that must not be published.
 *
 * @param {string} text       the code or data about to be published
 * @param {object} [opts]
 * @param {boolean} [opts.isCode]  treat as source (blank prose) — default true
 * @returns {{block: Array, review: Array, note: Array, safe: boolean}}
 *          each finding is {kind, line} — never the matched value
 */
function piiScan(text, opts = {}) {
  const isCode = opts.isCode !== false;
  const src = isCode ? blankProse(String(text)) : String(text);
  const out = { block: [], review: [], note: [], safe: true };

  const push = (bucket, kind, index) => {
    out[bucket].push({ kind, line: lineOf(src, index) });
  };

  for (const [kind, rx] of CREDENTIALS) {
    rx.lastIndex = 0;
    const m = rx.exec(src);
    if (m) push('block', kind, m.index);
  }
  for (const [kind, rx] of PERSONAL) {
    rx.lastIndex = 0;
    let m, guard = 0;
    // collect up to a handful — one email is a note, twenty is a scraped list
    while ((m = rx.exec(src)) && guard++ < 25) {
      // a bare 10-digit run inside a longer number (a hash, a timestamp) is
      // not an id; require the separators the real formats use
      if (kind === 'national id (10-digit)' && !/[\s-]/.test(m[0])) continue;
      push('review', kind, m.index);
    }
  }
  for (const [kind, rx] of IDENTIFIERS) {
    rx.lastIndex = 0;
    const m = rx.exec(src);
    if (m) push('note', kind, m.index);
  }

  out.safe = out.block.length === 0;
  return out;
}

/** Should this be blocked outright? (credentials only — never confirmable.) */
function hasCredential(findings) {
  return findings.block.length > 0;
}

/** Needs an explicit "yes, publish my personal data" confirmation? */
function needsConsent(findings) {
  return findings.review.length > 0;
}

module.exports = { piiScan, hasCredential, needsConsent, blankProse };
