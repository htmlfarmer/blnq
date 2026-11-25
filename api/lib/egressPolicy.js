/**
 * @fileoverview Egress policy — the rules that decide whether a job may fetch
 * a URL at all, and what we think about it while it does.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Jobs today run with `NetworkMode: 'none'`, which is the safest possible
 * answer and also the least useful one: a script cannot read a webpage, call
 * an API, query a database or download a file. That ceiling blocks most of
 * what an ordinary person would want to do.
 *
 * Opening the network is the single most dangerous change available to this
 * codebase, because a container that can reach the network can reach *us*:
 * the hub's Postgres on 5432, the cloud metadata service at 169.254.169.254,
 * and every other machine on the segment. So egress is not a boolean here —
 * it is three separate questions, each answered by a function in this file:
 *
 *   1. CAN we reach it?      → isPrivateIp() / isBlockedHost(): never a
 *                              private, loopback, link-local or metadata
 *                              address. This one is not negotiable and has
 *                              no allowlist, because "allowlisted" private
 *                              addresses are how SSRF papers get written.
 *   2. MAY we fetch it?      → checkRobots(): the target's own robots.txt,
 *                              honoured per user-agent, as a good citizen.
 *   3. SHOULD we fetch it?   → classifyHost(): the mission filter. Anything
 *                              that clearly helps gets `allow`, anything
 *                              clearly harmful gets `deny`, and everything
 *                              else gets `flag` — allowed through, but
 *                              recorded and shown, because "we are not sure
 *                              this helps anyone" is information a human
 *                              should see rather than something to hide.
 *
 * Everything here is deliberately PURE: no network, no filesystem, no clock.
 * That is what makes it testable — tests/test_egress.js exercises every rule
 * without touching the internet, so a regression in the SSRF guard fails the
 * suite instead of failing in production.
 */

'use strict';

// ── 1. Can we reach it? ─────────────────────────────────────────────────────
// Every range that must never be reachable from a job. Split into v4/v6 so
// each block can be commented with WHY it is here rather than what it is.

const V4_PRIVATE = [
  ['0.0.0.0/8',        'this network'],
  ['10.0.0.0/8',       'RFC1918 private'],
  ['100.64.0.0/10',    'carrier-grade NAT — sits between us and the internet'],
  ['127.0.0.0/8',      'loopback: the container reaching its own host services'],
  ['169.254.0.0/16',   'link-local, and the cloud metadata service at 169.254.169.254 — '
                     + 'the classic SSRF prize: it hands out the host\'s IAM credentials'],
  ['172.16.0.0/12',    'RFC1918 private (and Docker\'s default bridge)'],
  ['192.0.0.0/24',     'IETF protocol assignments'],
  ['192.0.2.0/24',     'TEST-NET-1'],
  ['192.168.0.0/16',   'RFC1918 private'],
  ['198.18.0.0/15',    'benchmarking'],
  ['198.51.100.0/24',  'TEST-NET-2'],
  ['203.0.113.0/24',   'TEST-NET-3'],
  ['224.0.0.0/4',      'multicast'],
  ['240.0.0.0/4',      'reserved'],
];

const V6_PRIVATE = [
  ['::1/128',    'loopback'],
  ['::/128',     'unspecified'],
  ['fc00::/7',   'unique local address'],
  ['fe80::/10',  'link-local'],
  ['ff00::/8',   'multicast'],
  ['::ffff:0:0/96', 'IPv4-mapped — checked separately as v4'],
];

function _v4ToInt(oct) {
  return oct.reduce((a, o) => (a << 8) + (o & 255), 0) >>> 0;
}

/** Parse every spelling of an IPv4 address a URL can carry.
 *  Handles dotted-decimal, and the integer/hex/octal forms a browser will
 *  happily resolve but a naive allowlist check will not see: `http://2130706433/`
 *  is 127.0.0.1. Returns null when the host is not an IP at all. */
function parseIPv4(host) {
  if (!host) return null;
  const h = String(host).replace(/^\[|\]$/g, '').trim();
  if (/^\d+$/.test(h)) {                       // 2130706433 → dotted quad
    const n = Number(h);
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) return null;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  }
  if (/^0x[0-9a-f]+$/i.test(h)) {
    const n = parseInt(h, 16);
    if (n > 0xffffffff) return null;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  }
  const m = h.match(/^\d{1,12}(?:\.\d{1,12}){0,3}$/);
  if (m) {
    // Leading zeros mean OCTAL to a browser: `0177.0.0.1` is 127.0.0.1.
    // Reading it as decimal (177.0.0.1) would wave through an address that
    // resolves to loopback, so honour the same rule the client will.
    // The digit cap is 12, not 3, precisely so `0177` reaches this branch —
    // a \d{1,3} pattern silently rejected four-digit octal parts and the
    // address fell through as "not an IP at all".
    const raw = h.split('.');
    const octal = isOctalSpelling(h);
    const parts = raw.map(p => octal && p.length > 1 ? parseInt(p, 8) : Number(p));
    if (parts.length <= 4 && parts.every(o => Number.isFinite(o) && o >= 0 && o <= 255)) {
      while (parts.length < 4) parts.push(0);
      return parts;
    }
    return null;
  }
  return null;
}

/** True when an IPv4 spelling uses octal (leading zeros), which browsers
 *  honour: `0177.0.0.1` is 127.0.0.1, not 177.0.0.1. A guard that reads it
 *  as decimal thinks it is looking at a public address. */
function isOctalSpelling(host) {
  return String(host || '').split('.').some(p => p.length > 1 && p[0] === '0'
    && /^[0-7]+$/.test(p));
}

function _inCidr(ip, cidr) {
  const [base, bitsStr] = cidr.split('/');
  const bits = Number(bitsStr);
  const b = base.split('.').map(Number);
  if (ip.length !== 4 || b.length !== 4) return false;
  const bi = _v4ToInt(b), ii = _v4ToInt(ip);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (bi & mask) === (ii & mask);
}

function _parseV6(host) {
  let h = String(host).replace(/^\[|\]$/g, '').toLowerCase();
  if (!h.includes(':')) return null;
  // A trailing dotted-quad (::ffff:169.254.169.254) must become two hex
  // groups FIRST. Splitting on ':' otherwise drops the v4 text into the group
  // array as the string "169.254.169.254", parseInt reads 169, and the
  // address quietly fails to parse — which reads as "not private".
  h = h.replace(/(?:\d{1,3}\.){3}\d{1,3}$/, m => {
    const v4 = parseIPv4(m);
    if (!v4) return m;
    return ((v4[0] << 8) | v4[1]).toString(16) + ':' + ((v4[2] << 8) | v4[3]).toString(16);
  });
  // Expand so ::ffff:7f00:1 and ::ffff:127.0.0.1 compare equal.
  const [head, tail] = h.split('::');
  const fill = tail === undefined ? [] : Array(8 - (head.split(':').filter(Boolean).length
    + tail.split(':').filter(Boolean).length)).fill('0');
  const parts = (head.split(':').filter(Boolean).concat(fill,
    tail === undefined ? [] : tail.split(':').filter(Boolean))).slice(0, 8);
  if (parts.length !== 8) return null;
  return parts.map(p => parseInt(p || '0', 16));
}

/** True when an address must never be reachable from job code. */
function isPrivateIp(ip) {
  const v4 = parseIPv4(ip);
  if (v4) return V4_PRIVATE.some(([cidr]) => _inCidr(v4, cidr));

  const v6 = _parseV6(ip);
  if (!v6) return false;
  // IPv4-mapped (::ffff:a.b.c.d) inherits the v4 verdict — otherwise
  // ::ffff:169.254.169.254 walks straight past the metadata guard.
  if (v6.slice(0, 5).every(x => x === 0) && v6[5] === 0xffff) {
    const mapped = [(v6[6] >>> 8) & 255, v6[6] & 255, (v6[7] >>> 8) & 255, v6[7] & 255];
    return V4_PRIVATE.some(([cidr]) => _inCidr(mapped, cidr));
  }
  const hex = v6.map(x => x.toString(16).padStart(4, '0')).join(':');
  const ranges = [
    ['0000:0000:0000:0000:0000:0000:0000:0001', 128],  // ::1
    ['0000:0000:0000:0000:0000:0000:0000:0000', 128],  // ::
    ['fc00', 7 << 4], ['fe80', 10 << 4], ['ff00', 8 << 4],
  ];
  if (hex.startsWith('0000:0000:0000:0000:0000:0000:0000:0001')) return true;
  if (hex.startsWith('0000:0000:0000:0000:0000:0000:0000:0000')) return true;
  const first = parseInt(hex.slice(0, 4), 16);
  if (first >= 0xfc00 && first <= 0xfdff) return true;   // ULA
  if (first >= 0xfe80 && first <= 0xfebf) return true;   // link-local
  if (first >= 0xff00 && first <= 0xffff) return true;   // multicast
  void ranges;
  return false;
}

// Hostnames that name a private place without saying so in numbers.
const BLOCKED_HOSTNAMES = [
  /^localhost$/i, /^.*\.localhost$/i,
  /^.*\.local$/i, /^.*\.internal$/i, /^.*\.lan$/i, /^.*\.home$/i,
  /^metadata$/i, /^metadata\.google\.internal$/i, /^metadata\.gce\.internal$/i,
  /^kubernetes\.default.*$/i, /^.*\.svc\.cluster\.local$/i,
];

/** Hostnames that name a private place without saying so in numbers.
 *  These are NEVER bypassable by the LAN allowlist — an exact entry may
 *  waive the private-IP rule, not the loopback/metadata-name rule. */
function isPatternBlockedHost(hostname) {
  const h = String(hostname || '').replace(/\.$/, '').toLowerCase();
  if (!h) return true;
  return BLOCKED_HOSTNAMES.some(rx => rx.test(h));
}

function isBlockedHost(hostname) {
  const h = String(hostname || '').replace(/\.$/, '').toLowerCase();
  if (!h) return true;
  if (isPatternBlockedHost(h)) return true;
  if (isPrivateIp(h)) return true;
  return false;
}

// ── 1b. The LAN test allowlist ──────────────────────────────────────────────
/**
 * BLNQ_EGRESS_ALLOW_LAN — an EXACT, opt-in exception to the private-IP rule,
 * so the egress path can be verified against machines we own (test targets on
 * our own segment, e.g. `masjid,yalla`).
 *
 * WHY IT IS SO NARROW:
 * - Exact hostname or exact IP only. No CIDR (`192.168.1.0/24`), no wildcard
 *   (`*.lan`), no ports, no schemes — an entry we cannot parse as an exact
 *   host is IGNORED, and "ignored" means still blocked. A malformed line can
 *   only ever fail closed, never open.
 * - A name entry may only resolve to RFC1918 / ULA addresses (isTestLanIp).
 *   Otherwise `evil.example` in the allowlist would be a DNS-rebinding door
 *   to 169.254.169.254 — the exact address the rest of this file exists to
 *   refuse.
 * - Entries are matched EXACTLY: allowing `masjid` does not allow
 *   `192.168.1.33`, does not allow `masjid.evil.com`, does not allow
 *   `masjid:8080`. Jobs must name the target the same way the entry does.
 * - Every decision that used this list is recorded by the proxy under
 *   category `lan-test`, so an exception is always visible in the audit.
 *
 * Read per call (tests mutate process.env); entries are cached per raw value.
 */
const _lanCache = { raw: null, set: null };
const _HOSTNAME_RX = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

/** Validate one entry → its canonical spelling, or null. A refused entry
 *  stays BLOCKED — it can never become a hole. */
function _canonLanEntry(e) {
  if (!e || e.includes('/') || e.includes('*') || e.includes('://')
      || e.includes(' ') || e.startsWith('.') || e.endsWith('.')) return null;
  // A name that MEANS loopback/metadata is not even a legal entry: the
  // pattern rule refuses it at classify time anyway, so allowing it into the
  // set would only create a misleading config line.
  if (isPatternBlockedHost(e)) return null;
  if (/^\d+$/.test(e)) return null;              // integer/hex spellings are
  if (/^0x/i.test(e)) return null;               // obfuscation, never an entry
  const v4 = parseIPv4(e);
  if (v4) return isTestLanIp(e) ? v4.join('.') : null;   // RFC1918 only:
  if (e.includes(':'))                                 // 127.x / 169.254.x /
    return (_parseV6(e) && isTestLanIp(e)) ? e : null;   // ::1 / fe80 are
                                                         // never valid — no
                                                         // entry can waive
                                                         // loopback or the
                                                         // metadata service.
  return _HOSTNAME_RX.test(e) ? e : null;        // name entry: resolution is
                                                 // pinned to RFC1918/ULA later
}

function lanAllowlist() {
  const raw = String(process.env.BLNQ_EGRESS_ALLOW_LAN || '');
  if (_lanCache.raw === raw && _lanCache.set) return _lanCache.set;
  const set = new Set();
  for (const part of raw.split(',')) {
    const e = part.trim().toLowerCase().replace(/\.$/, '')
                  .replace(/^\[|\]$/g, '');
    if (!e) continue;
    const canon = _canonLanEntry(e);
    if (canon) set.add(canon);
    else if (process.env.BLNQ_EGRESS_ALLOW_LAN_BAD === 'warn') {
      // Loud mode for tests/ops: normally a bad entry is silently skipped
      // (fail closed), because a warning nobody reads is not a control.
      console.warn(`[egress] BLNQ_EGRESS_ALLOW_LAN: ignoring invalid entry "${part.trim()}"`);
    }
  }
  _lanCache.raw = raw; _lanCache.set = set;
  return set;
}

function isLanAllowed(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '')
              .replace(/\.$/, '').toLowerCase();
  if (!h) return false;
  if (lanAllowlist().has(h)) return true;
  // `127.1` / `0177.0.0.1` / `2130706433` must not match the entry
  // `127.0.0.1` by luck of parsing — but `127.0.0.1` itself, spelled
  // canonically, can be an entry like any other IP. Re-normalise through
  // parseIPv4 so the comparison happens on octets, not on text.
  const v4 = parseIPv4(h);
  if (v4) return lanAllowlist().has(v4.join('.'));
  return false;
}

/** RFC1918 + v6 ULA: the ONLY addresses a name entry may resolve to. */
function isTestLanIp(ip) {
  const v4 = parseIPv4(ip);
  if (v4) return _inCidr(v4, '10.0.0.0/8') || _inCidr(v4, '172.16.0.0/12')
              || _inCidr(v4, '192.168.0.0/16');
  const v6 = _parseV6(ip);
  if (!v6) return false;
  const first = parseInt(v6.map(x => x.toString(16).padStart(4, '0')).join(':').slice(0, 4), 16);
  return first >= 0xfc00 && first <= 0xfdff;
}

// ── 1c. Who may talk TO the proxy ──────────────────────────────────────────
/**
 * The proxy is an HTTP proxy: anything that can reach its socket can ask it
 * to fetch things (GET/HEAD, audited, rate-limited — but still an open door
 * we do not want on the LAN). So the proxy ALSO checks the CLIENT, and this
 * is that check. Default trust is loopback only (so the existing proxy tests,
 * which dial 127.0.0.1, keep working) — the egress stack adds the job
 * container subnet when it starts the proxy. LAN addresses are never trusted
 * implicitly.
 */
function _v6ToInt(h) {
  const v = _parseV6(h);
  if (!v) return null;
  return v;                                    // 8 x 16-bit groups
}

function inCidr(ip, cidr) {
  const [base, bitsStr, ...rest] = String(cidr).split('/');
  if (rest.length) return false;               // one range only
  const bits = Number(bitsStr);
  if (!Number.isInteger(bits)) return false;

  const v4 = parseIPv4(ip);
  const b4 = parseIPv4(base);
  if (v4 && b4) {
    if (bits < 0 || bits > 32) return false;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (_v4ToInt(v4) & mask) === (_v4ToInt(b4) & mask);
  }

  const a = _v6ToInt(ip), b = _v6ToInt(base);
  if (a && b) {
    if (bits < 0 || bits > 128) return false;
    const full = Math.floor(bits / 16), rem = bits % 16;
    for (let i = 0; i < full; i++) if (a[i] !== b[i]) return false;
    if (rem) {
      const mask = (0xffff << (16 - rem)) & 0xffff;
      if ((a[full] & mask) !== (b[full] & mask)) return false;
    }
    return true;
  }
  return false;
}

function isTrustedClient(ip, cidrList) {
  const list = Array.isArray(cidrList) ? cidrList
    : String(cidrList || process.env.BLNQ_EGRESS_TRUST || '127.0.0.0/8,::1')
        .split(',').map(s => s.trim()).filter(Boolean);
  const h = String(ip || '').replace(/^::ffff:/, '');
  if (!h) return false;
  return list.some(c => inCidr(h, c));
}

// ── 2. MAY we fetch it? — the target's own robots.txt ───────────────────────
/**
 * Parse robots.txt into { groups: Map<agent, rules[]>, delays: Map<agent, n> }.
 *
 * Follows the de-facto standard: groups per user-agent, `*` as wildcard,
 * `$` as end-of-path, consecutive agent lines sharing one group, and the
 * MOST SPECIFIC matching group wins (a rule for `blnq` beats a rule for `*`).
 *
 * Rules are buffered and flushed when the next group starts. Buffering is
 * the whole trick: consecutive `User-agent:` lines must all receive the
 * rules that follow them, and an `Allow` arriving before any agent line
 * belongs to nobody. The first version attached rules eagerly and skipped
 * any group whose array was still empty — which silently discarded the
 * FIRST rule of every group, so `Disallow: /private/` never blocked
 * anything. Tests catch that now.
 */
function parseRobots(text) {
  const groups = new Map();
  const delays = new Map();
  let pending = [];   // agent names declared for the group being read
  let rules = [];     // rules read so far for that group
  let delay = null;

  const flush = () => {
    if (pending.length && rules.length) {
      for (const a of pending) {
        if (!groups.has(a)) groups.set(a, []);
        groups.get(a).push(...rules);
      }
      if (delay != null) for (const a of pending) delays.set(a, delay);
    }
    pending = []; rules = []; delay = null;
  };

  const lines = String(text || '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (field === 'user-agent') {
      if (rules.length) flush();          // rules seen → this starts a new group
      pending.push(value.toLowerCase());
    } else if (field === 'disallow' || field === 'allow') {
      if (!pending.length) continue;      // a rule with no agent belongs to nobody
      rules.push({ allow: field === 'allow', path: value });
    } else if (field === 'crawl-delay') {
      const d = Number(value);
      if (Number.isFinite(d)) delay = d;
    }
  }
  flush();
  return { groups, delays };
}

function _robotPatternToRegex(pattern) {
  // Per the standard: `*` matches any run of characters, `$` anchors the end.
  //
  // `$` must NOT be escaped. The first pass escapes regex metacharacters, and
  // if `$` is in that class it becomes `\$` — a literal dollar sign — so
  // `/*.pdf$` matches the string "/x.pdf$" and never the path "/x.pdf". It is
  // deliberately left out of the class so it survives as an end-anchor.
  const escaped = String(pattern)
    .replace(/[.+?^{}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp('^' + escaped);
}

/**
 * Decide whether `path` may be fetched by `userAgent`.
 * Returns { allowed, reason, matched } — `matched` is the rule that decided,
 * so the caller can show a human exactly which line of robots.txt said no.
 */
function checkRobots(robotsText, path, userAgent = '*') {
  const { groups, delays } = parseRobots(robotsText);
  const ua = String(userAgent || '*').toLowerCase();

  // Most specific matching group wins; fall back to `*`.
  let rules = groups.get(ua);
  let matchedAgent = rules ? ua : null;
  if (!rules || !rules.length) {
    for (const [agent, r] of groups) {
      if (agent !== '*' && ua.includes(agent) && r.length) { rules = r; matchedAgent = agent; break; }
    }
  }
  if (!rules || !rules.length) {
    rules = groups.get('*') || [];
    matchedAgent = rules.length ? '*' : null;
  }
  // No matching group and no `*` group → nothing is disallowed.
  if (!rules.length) return { allowed: true, reason: 'no rules for this user-agent', matched: null };

  const p = String(path || '/') || '/';
  let best = null;
  for (const r of rules) {
    if (r.path === '') {
      // Empty Disallow in the matched group means "no restrictions".
      continue;
    }
    let re;
    try { re = _robotPatternToRegex(r.path); } catch (_e) { continue; }
    if (re.test(p)) {
      // Longest pattern wins, Allow beats Disallow at equal length —
      // the rule every major crawler implements.
      const len = r.path.length;
      if (!best || len > best.len || (len === best.len && r.allow)) {
        best = { allow: r.allow, len, rule: r.path };
      }
    }
  }
  if (!best) return { allowed: true, reason: 'no rule matches this path',
                      matched: matchedAgent, crawlDelay: delays.get(matchedAgent) };
  return {
    allowed: best.allow,
    reason: best.allow ? `Allow: ${best.rule}` : `Disallow: ${best.rule}`,
    matched: matchedAgent,
    crawlDelay: delays.get(matchedAgent),
  };
}

// ── 3. SHOULD we fetch it? — the mission filter ─────────────────────────────
/**
 * The mission, stated in one line so it can be read, argued with and changed:
 *
 *   Help all life on earth — physically (health, clean water, food),
 *   spiritually and mentally (knowledge, wisdom, learning), and make room
 *   for fun. If a request does not serve that, we do not build for it; if we
 *   are unsure, we allow it but FLAG it so a person can look.
 *
 * Categories are domain-based because that is what is knowable before a
 * fetch, and because a domain list is auditable in a way that a model's
 * opinion is not. An unknown host is never silently approved.
 */
const MISSION = {
  health: {
    label: 'health',
    why: 'health and wellbeing — the core of the mission',
    hosts: ['who.int', 'unicef.org', 'cdc.gov', 'nih.gov', 'ncbi.nlm.nih.gov',
            'mayoclinic.org', 'msf.org', 'redcross.org', 'redcrossredcrescent.org',
            'health.gov', 'nhs.uk', 'ema.europa.eu', 'fda.gov', 'health.harvard.edu',
            'pubmed.ncbi.nlm.nih.gov', 'cochranelibrary.com'],
  },
  food_water: {
    label: 'food & water',
    why: 'clean water and food — physical help for real people',
    hosts: ['fao.org', 'wfp.org', 'worldfoodprogramme.org', 'water.org',
            'wateraid.org', 'cgiar.org', 'cimmyt.org', 'irri.org',
            'openfoodfacts.org', 'feedthefuture.gov', 'usda.gov',
            'worldbank.org', 'unicef.org', 'siwat.org'],
  },
  knowledge: {
    label: 'knowledge & wisdom',
    why: 'knowledge and wisdom, available offline to anyone',
    hosts: ['wikipedia.org', 'wikimedia.org', 'wiktionary.org', 'wikibooks.org',
            'gutenberg.org', 'openstreetmap.org', 'arxiv.org', 'doi.org',
            'crossref.org', 'openalex.org', 'europepmc.org', 'semanticscholar.org',
            'un.org', 'unesco.org', 'oecd.org', 'data.gov', 'data.europa.eu',
            'ourworldindata.org', 'kaggle.com', 'huggingface.co'],
  },
  science_env: {
    label: 'science & environment',
    why: 'the living world and the knowledge to protect it',
    hosts: ['nasa.gov', 'noaa.gov', 'esa.int', 'ipcc.ch', 'ipcc.ch', 'noaa.gov',
            'nature.com', 'science.org', 'sciencedirect.com', 'springer.com',
            'usgs.gov', 'climate.gov', 'earthdata.nasa.gov', 'gbif.org'],
  },
  civic: {
    label: 'public & civic data',
    why: 'open public data anyone should be free to read',
    hosts: ['gov.uk', 'europa.eu', 'usa.gov', 'data.gov', 'data.gov.uk',
            'ons.gov.uk', 'census.gov', 'bls.gov', 'ecb.europa.eu'],
  },
};

/** Hostnames we refuse outright: they exist to harm, not to inform. */
const DENY_PATTERNS = [
  { rx: /\.(?:exe|scr|bat|cmd|msi|apk|jar)$/i, why: 'executable payload, not information' },
  { rx: /(?:^|\.)(?:malware|phishing|exploit|keylog|ransomware)[.-]/i, why: 'explicitly named as malicious' },
  { rx: /(?:^|\.)(?:doubleclick|googlesyndication|adnxs|taboola|outbrain)\./i, why: 'ad-fraud network — no informational value' },
  { rx: /(?:^|\.)(?:pastebin|ghostbin)\.com$/i, why: 'raw paste dumps are usually credential leaks' },
];

/** Match a hostname against the mission list. Longest suffix wins. */
function classifyHost(hostname) {
  const h = String(hostname || '').replace(/\.$/, '').toLowerCase();
  if (!h) return { tier: 'deny', category: null, reason: 'no host' };

  for (const { rx, why } of DENY_PATTERNS) {
    if (rx.test(h)) return { tier: 'deny', category: 'harmful', reason: why };
  }
  // Names that mean "a private place" (localhost, *.local, metadata…) are
  // refused first and are not waivable by any entry.
  if (isPatternBlockedHost(h)) {
    return { tier: 'deny', category: 'private',
             reason: 'private, loopback or metadata address — never reachable from a job' };
  }
  // The one deliberate exception: an exact entry in BLNQ_EGRESS_ALLOW_LAN may
  // waive the private-IP rule (denied hosts below) — checked BEFORE
  // isBlockedHost so a test entry can name a private address. Deny patterns
  // above still outrank it, and the entry itself must be exact.
  if (isLanAllowed(h)) {
    return { tier: 'allow', category: 'lan-test', label: 'LAN test host',
             why: 'exact entry in BLNQ_EGRESS_ALLOW_LAN — permitted as a test '
                + 'target and recorded in the audit under lan-test' };
  }
  if (isBlockedHost(h)) {
    return { tier: 'deny', category: 'private',
             reason: 'private, loopback or metadata address — never reachable from a job' };
  }

  let best = null;
  for (const [key, cat] of Object.entries(MISSION)) {
    for (const host of cat.hosts) {
      if (h === host || h.endsWith('.' + host)) {
        if (!best || host.length > best.host.length) best = { key, cat, host };
      }
    }
  }
  if (best) return { tier: 'allow', category: best.key, label: best.cat.label,
                     why: best.cat.why, host: best.host };

  return { tier: 'flag', category: 'unknown',
           reason: 'not on the mission list — allowed, but recorded for review' };
}

/**
 * The one call the proxy makes. Returns a decision, never throws.
 * @param {string} url      absolute URL about to be fetched
 * @param {object} [opts]
 * @param {string} [opts.robotsText]  the target's robots.txt, if fetched
 * @param {string} [opts.userAgent]   our user-agent (must match robots.txt)
 * @param {string} [opts.method]      HTTP method
 * @returns {{allowed:boolean, tier:string, category:?string, reason:string,
 *            mission:string, robots:?object}}
 */
function evaluate(url, opts = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  const mission = 'help all life on earth — health, clean water, food, knowledge, wisdom, and fun';

  let u;
  try { u = new URL(url); } catch (_e) {
    return { allowed: false, tier: 'deny', category: 'malformed',
             reason: 'not a valid absolute URL', mission };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { allowed: false, tier: 'deny', category: 'scheme',
             reason: `scheme ${u.protocol} is not allowed (http/https only)`, mission };
  }
  if (method !== 'GET' && method !== 'HEAD') {
    return { allowed: false, tier: 'deny', category: 'method',
             reason: `${method} is not allowed — jobs may only read`, mission };
  }

  const host = classifyHost(u.hostname);
  if (host.tier === 'deny') {
    return { allowed: false, tier: 'deny', category: host.category,
             reason: host.reason, mission };
  }

  // robots.txt is checked AFTER the host policy: a site we are refusing to
  // reach has no say either way, and we must not leak its rules.
  let robots = null;
  if (opts.robotsText !== undefined && opts.robotsText !== null) {
    robots = checkRobots(opts.robotsText, u.pathname + u.search, opts.userAgent);
    if (!robots.allowed) {
      return { allowed: false, tier: 'deny', category: 'robots',
               reason: `robots.txt: ${robots.reason}`, mission, robots };
    }
  }

  return {
    allowed: true,
    tier: host.tier,                       // 'allow' | 'flag'
    category: host.category,
    label: host.label || null,
    reason: host.reason || host.why,
    mission,
    robots: robots || null,
  };
}

module.exports = {
  MISSION,
  V4_PRIVATE,
  parseIPv4,
  isPrivateIp,
  isBlockedHost,
  isPatternBlockedHost,
  lanAllowlist,
  isLanAllowed,
  isTestLanIp,
  inCidr,
  isTrustedClient,
  parseRobots,
  checkRobots,
  classifyHost,
  evaluate,
};
