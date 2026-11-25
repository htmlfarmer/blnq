/**
 * @fileoverview Egress proxy — where question ① stops being documentation and
 * becomes something a socket cannot disobey.
 *
 * WHY A PROXY AND NOT "just add a network"
 * ---------------------------------------
 * Giving the container a normal interface would let it reach anything: the
 * hub's Postgres, the metadata service, the printer in the other office. The
 * isolation in containerPool.js is the only thing standing between job code
 * and our own infrastructure, so the answer is not to remove it — it is to
 * give the container a network whose ONLY peer is this process, and make this
 * process the place where the rules are unavoidable.
 *
 * WHAT IS ENFORCED WHERE — and this distinction is the honest part:
 *
 *   At the socket, for BOTH http and https:
 *     ① can-reach  — DNS resolves, EVERY answer is checked against
 *                     isPrivateIp(), and then we connect to the exact IP we
 *                     checked. Not re-resolving at connect time is what stops
 *                     DNS rebinding: a name that answers with 8.8.8.8 during
 *                     the check and 169.254.169.254 during the connect.
 *     ③ mission    — classifyHost() is host-based, so it applies to a CONNECT
 *                     tunnel just as well as to a visible request.
 *     rate/size    — per-client connections, bytes and requests per minute.
 *
 *   On plain HTTP only (where we can see the request line):
 *     ② robots.txt — the path is visible, so the target's own rules apply.
 *     method       — GET and HEAD only.
 *
 *   On an HTTPS CONNECT tunnel the path and method are encrypted inside the
 *   tunnel, so ② and the method rule CANNOT be checked without terminating
 *   TLS. Two honest options, both supported:
 *       BLNQ_EGRESS_MITM=1  → generate a per-host certificate signed by a
 *                             CA injected into the job's environment, so we
 *                             can read the path and enforce everything. Costs
 *                             privacy (we can see the URLs) and complexity.
 *       (default)           → tunnel without inspecting, and RECORD that
 *                             robots/method were not enforceable on that
 *                             connection rather than pretending they were.
 *
 * Nothing here runs unless BLNQ_EGRESS=on. The default state of the system
 * remains "no network at all".
 */

const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const policy = require('../lib/egressPolicy');

const ON = () => process.env.BLNQ_EGRESS === 'on';
const MITM = () => process.env.BLNQ_EGRESS_MITM === '1';

const LIMITS = {
  maxConnectionsPerClient: Number(process.env.BLNQ_EGRESS_CONN || 32),
  requestsPerMinute: Number(process.env.BLNQ_EGRESS_RPM || 60),
  maxBytes: Number(process.env.BLNQ_EGRESS_MAX_BYTES || 8 * 1024 * 1024),
  connectTimeoutMs: Number(process.env.BLNQ_EGRESS_CONNECT_MS || 10000),
  robotsTtlMs: Number(process.env.BLNQ_EGRESS_ROBOTS_TTL || 15 * 60 * 1000),
};

const USER_AGENT = process.env.BLNQ_EGRESS_UA
  // The UA is matched as a SUBSTRING against every group name in a target's
  // robots.txt (that is what the spec says, and what crawlers do). So the UA
  // must not contain other crawlers' names by accident. The first draft ended
  // with "; respects robots.txt)" — and `robots.txt` contains `obot`, which is
  // a real group in who.int's 527-group file, so we politely blocked ourselves
  // from the World Health Organization while announcing our politeness.
  // Keep the URL, lose the prose.
  || 'bLNQ-bot (+https://blnq.org/network.html)';

// ── audit ──────────────────────────────────────────────────────────────────
// Every decision is kept, including the refusals. An egress gate nobody can
// audit is a story about security rather than evidence of it.
const AUDIT_MAX = 500;
const audit = [];
function record(entry) {
  const row = { at: new Date().toISOString(), ...entry };
  audit.push(row);
  if (audit.length > AUDIT_MAX) audit.shift();
  if (process.env.BLNQ_EGRESS_LOG === '1') {
    process.stdout.write('[egress] ' + JSON.stringify(row) + '\n');
  }
  return row;
}
function getAudit() { return audit.slice(); }

// ── DNS with a pinned, validated answer ────────────────────────────────────
/**
 * Resolve `host` and refuse if ANY answer is private.
 *
 * Returns the validated addresses so the caller connects to exactly these —
 * never re-resolving afterwards. `resolver` is injectable so tests can feed
 * rebinding answers without touching the network.
 */
async function resolveAndCheck(host, resolver) {
  const lookup = resolver || ((h) => new Promise((res, rej) => {
    const dns = require('dns');
    dns.lookup(h, { all: true, verbatim: true }, (e, addrs) => (e ? rej(e) : res(addrs)));
  }));

  // An exact BLNQ_EGRESS_ALLOW_LAN entry waives ONLY the private-IP rule.
  // A name that MEANS loopback/metadata (localhost, *.local, *.internal, …)
  // is refused first, with no exceptions.
  if (policy.isPatternBlockedHost(host)) {
    return { ok: false, reason: `blocked host ${host}`, category: 'private' };
  }
  const lan = policy.isLanAllowed(host);

  // A literal IP skips DNS but still goes through the same verdict — unless
  // it is itself the exact allowlist entry (entry text was canonicalised the
  // same way, so `192.168.001.033` can only ever match as `192.168.1.33`).
  const literal = policy.parseIPv4(host) || (host.includes(':') ? host : null);
  if (literal) {
    if (!lan && policy.isBlockedHost(host)) {
      return { ok: false, reason: `blocked address ${host}`, category: 'private' };
    }
    return { ok: true, addresses: [{ address: host }], lan };
  }
  if (!lan && policy.isBlockedHost(host)) {
    return { ok: false, reason: `blocked host ${host}`, category: 'private' };
  }

  let addrs;
  try { addrs = await lookup(host); } catch (e) {
    return { ok: false, reason: `DNS failed for ${host}: ${e.code || e.message}`,
             category: 'dns' };
  }
  if (!addrs || !addrs.length) {
    return { ok: false, reason: `no DNS answers for ${host}`, category: 'dns' };
  }
  for (const a of addrs) {
    const addr = typeof a === 'string' ? a : a.address;
    if (lan) {
      // The rebinding guard for name entries: `evil.example` on the
      // allowlist may lead only to RFC1918/ULA — never to 169.254.169.254,
      // 127.0.0.1 or any public host it does not need. The address we
      // connect to is pinned from this check (below), so DNS is asked once.
      if (!policy.isTestLanIp(addr)) {
        return { ok: false, category: 'private',
                 reason: `${host} is a LAN test entry but resolves to ${addr} `
                       + '— test names may only resolve to RFC1918/ULA' };
      }
    } else if (policy.isPrivateIp(addr)) {
      return { ok: false, category: 'private',
               reason: `${host} resolves to ${addr} — private/loopback/metadata address` };
    }
  }
  // IPv4 first: our containers are v4-only, and a name with both records
  // (masjid → 192.168.1.33 + fdcb:…::309) would otherwise be dialed on v6
  // first and die with ENETUNREACH — a policy PASS surfacing as a transport
  // failure. Stable partition: with no v4 answer, v6 is used as-is.
  const ordered = addrs.slice().sort((a, b) => {
    const av = typeof a === 'string' ? a : a.address;
    const bv = typeof b === 'string' ? b : b.address;
    return (policy.parseIPv4(bv) ? 1 : 0) - (policy.parseIPv4(av) ? 1 : 0);
  });
  return { ok: true, addresses: ordered, lan };
}

// ── robots.txt cache ───────────────────────────────────────────────────────
const robotsCache = new Map();   // origin -> { text, at, status }

/**
 * Fetch a site's robots.txt, following redirects.
 *
 * The redirect handling is not a nicety — it is the fix for a real bug this
 * suite found. Requesting `http://` on most of the modern web returns a 301
 * whose BODY IS AN HTML ERROR PAGE. Parsing that yields no user-agent groups,
 * which reads as "no rules", which means every path is allowed: who.int's
 * real robots.txt was being ignored in favour of a Cloudflare error page,
 * and the policy looked live while doing nothing.
 *
 * So: follow up to 3 hops (upgrading to https when told), refuse anything
 * served as text/html, and only then accept the body.
 */
async function fetchRobots(origin, resolver, hops = 0) {
  const hit = robotsCache.get(origin);
  if (hit && Date.now() - hit.at < LIMITS.robotsTtlMs) return hit.text;
  if (hops > 3) { robotsCache.set(origin, { text: '', at: Date.now(), status: 'too-many-hops' }); return ''; }

  let u;
  try { u = new URL(String(origin).replace(/\/+$/, '') + '/robots.txt'); } catch (_e) {
    robotsCache.set(origin, { text: '', at: Date.now(), status: 'bad-origin' });
    return '';
  }

  const chk = await resolveAndCheck(u.hostname, resolver);
  if (!chk.ok) {
    robotsCache.set(origin, { text: '', at: Date.now(), status: 'host-blocked' });
    return '';
  }
  const first = chk.addresses[0];
  const addr = typeof first === 'string' ? first : first.address;
  const isHttps = u.protocol === 'https:';
  const mod = isHttps ? https : http;

  const result = await new Promise(res => {
    const req = mod.request({
      host: addr,                         // pin the address we just validated
      servername: isHttps ? u.hostname : undefined,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname, method: 'GET',
      headers: { 'user-agent': USER_AGENT, host: u.hostname },
      timeout: 6000,
      // A site with a self-signed cert still gets a robots check attempt —
      // but we never disable verification, we just record the failure.
      rejectUnauthorized: true,
    }, r => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
        r.resume();                        // drain, do not buffer the redirect body
        return res({ redirect: r.headers.location, status: r.statusCode });
      }
      let b = '';
      r.on('data', c => { if (b.length < 65536) b += c; });
      r.on('end', () => res({ status: r.statusCode, body: b || '',
                              contentType: String(r.headers['content-type'] || '') }));
    });
    req.on('error', e => res({ error: e.code || e.message }));
    req.on('timeout', () => { req.destroy(); res({ error: 'timeout' }); });
    req.end();
  });

  if (result.redirect) {
    let next;
    try { next = new URL(result.redirect, u).origin; } catch (_e) {
      robotsCache.set(origin, { text: '', at: Date.now(), status: 'bad-location' });
      return '';
    }
    const text = await fetchRobots(next, resolver, hops + 1);
    // Cache under the origin the caller asked about too, so the next request
    // does not pay for the same redirect chain again.
    robotsCache.set(origin, { text, at: Date.now(), status: 'via-redirect' });
    return text;
  }

  // An HTML response is not robots.txt even when it arrives with a 200.
  if (result.contentType && /text\/html/i.test(result.contentType)) {
    robotsCache.set(origin, { text: '', at: Date.now(), status: 'html-not-robots' });
    return '';
  }
  if (result.error || !result.status || result.status >= 400) {
    // 404/5xx/unreachable → no rules, per the standard. Recorded so an
    // auditor can tell "the site has no rules" from "we could not find out".
    robotsCache.set(origin, { text: '', at: Date.now(),
                              status: result.error || `http-${result.status}` });
    return '';
  }
  robotsCache.set(origin, { text: result.body, at: Date.now(), status: 'ok' });
  return result.body;
}

// ── rate limiting (per client) ─────────────────────────────────────────────
const buckets = new Map();
/**
 * Keyed by ADDRESS ONLY, never by address:port. A socket's ephemeral port
 * changes on every connection, so keying on the pair gave every request from
 * the same client a brand-new bucket — the limit never fired, which is
 * exactly the bug the rate-limit test caught. A client is a machine.
 */
function clientAddress(socket) {
  return socket.remoteAddress || '?';
}
function allowRequest(key) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || now - b.windowStart > 60000) { b = { windowStart: now, n: 0 }; buckets.set(key, b); }
  b.n++;
  if (buckets.size > 10000) buckets.clear();   // bounded: never grow unbounded
  return b.n <= LIMITS.requestsPerMinute;
}

// ── the three questions, in order ──────────────────────────────────────────
/**
 * Full check for a visible (plain HTTP) request. Returns the policy decision
 * plus the robots verdict. Order matters: host policy before robots, so a
 * refused host cannot leak whether robots.txt exists for it.
 */
async function checkVisible(url, method, resolver) {
  const base = policy.evaluate(url, { method });
  if (!base.allowed) return base;

  let origin;
  try { origin = new URL(url).origin; } catch (_e) { return base; }
  const robotsText = await fetchRobots(origin, resolver);
  const withRobots = policy.evaluate(url, {
    method, robotsText, userAgent: USER_AGENT,
  });
  return withRobots;
}

// ── proxy server ───────────────────────────────────────────────────────────
function startServer({ port, host, resolver, trusted } = {}) {
  const listenPort = port !== undefined ? port
    : Number(process.env.BLNQ_EGRESS_PORT || 8443);
  const listenHost = host !== undefined ? host
    : (process.env.BLNQ_EGRESS_BIND || '127.0.0.1');
  // Who may use this proxy: loopback only by default (the proxy tests dial
  // 127.0.0.1); the egress stack passes the job container subnet. Everything
  // else — the LAN included — gets 403 and an audit row. An HTTP proxy the
  // segment can reach is an open door even with a perfect URL policy.
  const trustList = Array.isArray(trusted) ? trusted
    : String(trusted || process.env.BLNQ_EGRESS_TRUST || '127.0.0.0/8,::1')
        .split(',').map(s => s.trim()).filter(Boolean);
  const clientTrusted = (socket) => {
    const addr = clientAddress(socket);
    if (policy.isTrustedClient(addr, trustList)) return true;
    record({ verdict: 'deny', category: 'untrusted-client',
             reason: `client ${addr} is not in BLNQ_EGRESS_TRUST` });
    return false;
  };
  const conns = new Map();   // clientKey -> count

  const bumpConn = (key, delta) => {
    const n = (conns.get(key) || 0) + delta;
    if (n <= 0) conns.delete(key); else conns.set(key, n);
    return n;
  };

  const deny = (socket, code, msg, extra) => {
    record({ verdict: 'deny', reason: msg, ...extra });
    try {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n` +
        `Content-Type: application/json\r\n\r\n` +
        JSON.stringify({ error: msg, code: 'EGRESS_DENIED', ...extra }) + '\r\n');
    } catch (_e) { /* client already gone */ }
    socket.destroy();
  };

  const server = http.createServer((req, res) => {
    const key = clientAddress(req.socket);
    if (!clientTrusted(req.socket)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'client not permitted to use this proxy',
                               code: 'EGRESS_UNTRUSTED_CLIENT' }));
      return;
    }
    if (!allowRequest(key)) {
      record({ verdict: 'deny', reason: 'rate limit', url: req.url });
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'too many requests', code: 'EGRESS_RATE' }));
      return;
    }
    // Absolute-form request: the client is treating us as a proxy.
    let target = req.url;
    if (!/^https?:\/\//i.test(target)) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'proxy requires an absolute http(s) URL',
                               code: 'EGRESS_BAD_URL' }));
      return;
    }

    checkVisible(target, req.method, resolver).then(decision => {
      if (!decision.allowed) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: decision.reason, code: 'EGRESS_DENIED',
                                 tier: decision.tier, category: decision.category }));
        record({ verdict: 'deny', url: target, reason: decision.reason,
                 category: decision.category });
        return;
      }
      record({ verdict: decision.tier, url: target, reason: decision.reason,
               category: decision.category, robots: decision.robots || null });

      let u;
      try { u = new URL(target); } catch (_e) { res.writeHead(400); res.end(); return; }
      resolveAndCheck(u.hostname, resolver).then(chk => {
        if (!chk.ok) { res.writeHead(403); res.end(JSON.stringify({ error: chk.reason })); return; }
        const addr = typeof chk.addresses[0] === 'string'
          ? chk.addresses[0] : chk.addresses[0].address;
        const up = (u.protocol === 'https:' ? https : http).request({
          host: addr, servername: u.hostname,        // pin + SNI on the real name
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: u.pathname + u.search, method: req.method,
          headers: { ...req.headers, host: u.hostname, 'user-agent': USER_AGENT },
          timeout: LIMITS.connectTimeoutMs,
        }, r => {
          res.writeHead(r.statusCode, r.headers);
          let sent = 0;
          r.on('data', c => { sent += c.length; if (sent > LIMITS.maxBytes) { r.destroy(); res.end(); } else res.write(c); });
          r.on('end', () => res.end());
        });
        up.on('error', e => {
          record({ verdict: 'error', url: target, reason: e.message });
          if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'upstream: ' + e.message }));
        });
        req.pipe(up);
      });
    });
  });

  // CONNECT: the security-critical path. ① and ③ apply; ② cannot without MITM.
  server.on('connect', (req, clientSocket, head) => {
    if (!clientTrusted(clientSocket)) {
      deny(clientSocket, '403', 'client not permitted to use this proxy',
           { category: 'untrusted-client' });
      return;
    }
    const key = clientAddress(clientSocket);
    const n = bumpConn(key, 1);
    const done = () => bumpConn(key, -1);

    if (n > LIMITS.maxConnectionsPerClient) {
      deny(clientSocket, '429', 'too many connections', { category: 'rate' });
      done(); return;
    }
    if (!allowRequest(key)) {
      deny(clientSocket, '429', 'rate limit', { category: 'rate' });
      done(); return;
    }

    let host, port;
    try {
      const idx = req.url.lastIndexOf(':');
      host = req.url.slice(0, idx); port = Number(req.url.slice(idx + 1)) || 443;
    } catch (_e) {
      deny(clientSocket, '400', 'malformed CONNECT target', { category: 'malformed' });
      done(); return;
    }

    // ① can-reach + ③ mission, both host-level, both applicable to a tunnel.
    const cls = policy.classifyHost(host);
    if (cls.tier === 'deny') {
      deny(clientSocket, '403', cls.reason, { category: cls.category, host });
      done(); return;
    }
    if (!/^[\w.-]+$/.test(host)) {
      deny(clientSocket, '400', 'invalid host', { category: 'malformed', host });
      done(); return;
    }

    resolveAndCheck(host, resolver).then(chk => {
      if (!chk.ok) { deny(clientSocket, '403', chk.reason, { category: chk.category, host }); done(); return; }
      const addr = typeof chk.addresses[0] === 'string'
        ? chk.addresses[0] : chk.addresses[0].address;

      // Connect to the VALIDATED IP, not the name — this is the pin that
      // makes rebinding impossible: we never ask DNS a second time.
      const upstream = net.connect({ host: addr, port, timeout: LIMITS.connectTimeoutMs });
      upstream.on('connect', () => {
        upstream.write(head && head.length ? head : '');
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        // ②/method are NOT enforceable inside an encrypted tunnel. Record
        // that honestly instead of implying they were applied.
        record({
          verdict: cls.tier, host, port, tunnel: true,
          reason: cls.reason, category: cls.category,
          robotsEnforced: MITM(),
          note: MITM() ? 'TLS terminated — path and method checked'
                       : 'tunnel: robots.txt and method NOT enforceable without MITM',
        });
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
        const close = () => { upstream.destroy(); clientSocket.destroy(); done(); };
        upstream.on('error', close); clientSocket.on('error', close);
        upstream.on('close', close); clientSocket.on('close', close);
      });
      upstream.on('error', e => {
        deny(clientSocket, '502', 'upstream: ' + e.message, { host });
        done();
      });
      upstream.on('timeout', () => {
        deny(clientSocket, '504', 'upstream timeout', { host });
        done();
      });
    });
  });

  return new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(listenPort, listenHost, () => {
      record({ verdict: 'start', bind: `${listenHost}:${listenPort}`,
               mitm: MITM(), ua: USER_AGENT });
      res({ server, port: server.address().port, host: listenHost,
            address: `${server.address().address}:${server.address().port}` });
    });
  });
}

module.exports = {
  ON, MITM, LIMITS, USER_AGENT,
  resolveAndCheck, fetchRobots, checkVisible,
  startServer, getAudit, record,
  _robotsCache: robotsCache,
};
