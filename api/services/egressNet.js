/**
 * @fileoverview The egress stack — two Docker networks and one proxy container.
 *
 * WHY IT IS SHAPED LIKE THIS (measured on this host, 2026-11-18):
 *
 *   job container ── blnq-egress (internal) ── blnq-egress-proxy ── blnq-egress-wan ── LAN/internet
 *
 * 1. `blnq-egress` is created with `--internal`. A container on it has NO
 *    default route: probing from one, `1.1.1.1:443` and `192.168.1.33:8080`
 *    both fail with "Network unreachable". Internet and LAN are simply not
 *    routed — we do not depend on the job behaving.
 *
 * 2. Docker ALSO drops container→host traffic on an internal network: a
 *    listener on the bridge gateway (172.20.0.1:8443) timed out from inside.
 *    So the proxy CANNOT be a host process the container connects to — it
 *    must be a PEER on the internal network. This is exactly the topology
 *    egressProxy.js was written for ("a network whose ONLY peer is this
 *    process").
 *
 * 3. The proxy container is additionally attached to `blnq-egress-wan`, a
 *    normal NAT'd bridge: that is its own outbound path for fetching. Only
 *    the proxy has one.
 *
 * 4. Raw sockets from a job can therefore reach: other containers on
 *    blnq-egress (only our proxy and other jobs of ours) and nothing else.
 *    The proxy port speaks HTTP-proxy protocol only — a raw TCP connect to
 *    it gets nowhere. Everything else needs the host firewall
 *    (scripts/egress-firewall.sh) as belt and braces on top.
 *
 * Fail-closed rule everywhere: if any piece is missing, status().ready is
 * false and callers must run jobs with NO network, never with a half-open one.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const Docker = require('dockerode');

const EGRESS_NET = 'blnq-egress';
const WAN_NET = 'blnq-egress-wan';
const PROXY_NAME = 'blnq-egress-proxy';
const PROXY_PORT = Number(process.env.BLNQ_EGRESS_PORT || 8443);
const PROXY_IMAGE = process.env.BLNQ_EGRESS_IMAGE || 'node:22-alpine';
const API_DIR = path.join(__dirname, '..');

const docker = new Docker();

function _netByName(name) {
  return docker.getNetwork(name).inspect().catch(() => null);
}

async function _createNet(name, internal) {
  const opts = { Name: name, CheckDuplicate: true, Internal: !!internal,
                 Driver: 'bridge', Labels: { 'blnq.type': 'egress' } };
  if (internal) {
    // Preferred fixed subnet so configs and docs stay readable. Docker
    // refuses a colliding subnet — fall back to auto-assignment rather than
    // failing the stack (the proxy IP is read back, never assumed).
    opts.IPAM = { Config: [{ Subnet: '172.30.99.0/24', Gateway: '172.30.99.1' }] };
  }
  try {
    await docker.createNetwork(opts).then(n => n.inspect());
  } catch (e) {
    if (/already exists/i.test(String(e.message))) {
      const existing = await _netByName(name);
      if (existing) return existing;
    }
    if (internal && opts.IPAM) {
      // subnet collision → auto subnet, same name/behavior
      delete opts.IPAM;
      await docker.createNetwork(opts).then(n => n.inspect());
    } else {
      throw e;
    }
  }
  return _netByName(name);
}

async function ensureNetworks() {
  const eg = await _createNet(EGRESS_NET, true);
  const wan = await _createNet(WAN_NET, false);
  return { egress: eg, wan };
}

function _proxyBinds() {
  // Mount ONLY the two source files the proxy needs. The api directory also
  // holds .env (BLNQ_ADMIN_TOKEN) — that must not ride along into a
  // container, trusted as it is.
  const main = path.join(__dirname, 'egressProxyMain.js');
  const prox = path.join(__dirname, 'egressProxy.js');
  const pol = path.join(__dirname, '..', 'lib', 'egressPolicy.js');
  return [
    `${main}:/blnq/api/services/egressProxyMain.js:ro`,
    `${prox}:/blnq/api/services/egressProxy.js:ro`,
    `${pol}:/blnq/api/lib/egressPolicy.js:ro`,
  ];
}

/** Hash of the proxy's source files: a change here must restart the proxy,
 *  otherwise a policy fix keeps running as the old code (the mount is live,
 *  the process is not). */
function _proxyRev() {
  const files = [
    path.join(__dirname, 'egressProxyMain.js'),
    path.join(__dirname, 'egressProxy.js'),
    path.join(__dirname, '..', 'lib', 'egressPolicy.js'),
  ];
  const h = crypto.createHash('sha256');
  for (const f of files) {
    try { h.update(fs.readFileSync(f)); } catch (_e) { h.update('missing'); }
  }
  return h.digest('hex').slice(0, 16);
}

async function _ensureImage(image) {
  try { await docker.getImage(image).inspect(); return; } catch (_e) {}
  console.log(`[egress] pulling ${image} (first start)…`);
  const stream = await docker.pull(image);
  await new Promise((resolve, reject) =>
    docker.modem.followProgress(stream, err => err ? reject(err) : resolve()));
}

async function proxyContainer() {
  const c = docker.getContainer(PROXY_NAME);
  const info = await c.inspect().catch(() => null);
  if (!info) return null;
  return { container: c, info };
}

/**
 * Resolve allowlist NAMES on the HOST and return ExtraHosts lines.
 *
 * Why this exists: our LAN DNS answers `masjid` with an AAAA record only
 * (the A record lives in the host's /etc/hosts, which containers do not
 * inherit) — the proxy container then dialed the v6 ULA first and died with
 * ENETUNREACH, turning a policy PASS into a confusing 502. Host-side lookup
 * merges /etc/hosts + DNS; injecting the result makes the container's
 * resolution match the host's. Only IPv4 is injected: containers have no v6
 * route, and a name that resolves nowhere simply fails closed at request time.
 */
async function _lanHosts() {
  const out = [];
  const seen = new Set();
  for (const raw of String(process.env.BLNQ_EGRESS_ALLOW_LAN || '').split(',')) {
    const e = raw.trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
    if (!e || e.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(e)) continue; // IPs self-describe
    try {
      const addrs = await dns.promises.lookup(e, { all: true, verbatim: true });
      for (const a of addrs) {
        if (a.family !== 4) continue;
        const line = `${e}:${a.address}`;
        if (!seen.has(line)) { seen.add(line); out.push(line); }
      }
    } catch (_e) { /* unresolvable on the host → no entry → fails closed */ }
  }
  return out;
}

async function ensureProxy() {
  const { egress } = await ensureNetworks();
  const subnet = egress && egress.IPAM && egress.IPAM.Config[0]
    ? egress.IPAM.Config[0].Subnet : null;
  if (!subnet) throw new Error('[egress] could not determine egress subnet');
  const rev = _proxyRev();

  const env = [
    'BLNQ_EGRESS=on',
    `BLNQ_EGRESS_BIND=0.0.0.0`,
    `BLNQ_EGRESS_PORT=${PROXY_PORT}`,
    // Loopback (inside the proxy container — useless to anyone) plus exactly
    // one more: the job subnet. The LAN is NOT trusted.
    `BLNQ_EGRESS_TRUST=${subnet},127.0.0.0/8,::1`,
    // Inherit the operator's test allowlist verbatim (may be empty).
    `BLNQ_EGRESS_ALLOW_LAN=${process.env.BLNQ_EGRESS_ALLOW_LAN || ''}`,
    `BLNQ_EGRESS_LOG=${process.env.BLNQ_EGRESS_LOG || '1'}`,
    `BLNQ_EGRESS_MITM=${process.env.BLNQ_EGRESS_MITM || '0'}`,
  ];
  const extraHosts = await _lanHosts();

  let existing = await proxyContainer();
  if (existing) {
    const running = existing.info.State && existing.info.State.Running;
    const nets = (existing.info.NetworkSettings || {}).Networks || {};
    const labels = (existing.info.Config && existing.info.Config.Labels) || {};
    const sameRev = labels['blnq.egress.rev'] === rev;
    const wired = running && nets[EGRESS_NET] && nets[WAN_NET];
    // Same CONFIG means same env too: a changed BLNQ_EGRESS_ALLOW_LAN must
    // restart the proxy, not quietly keep serving the old allowlist.
    const have = new Set((existing.info.Config && existing.info.Config.Env) || []);
    const sameEnv = env.every(e => have.has(e))
      && [...have].filter(e => /^BLNQ_EGRESS/.test(e)).length === env.filter(e => /^BLNQ_EGRESS/.test(e)).length;
    const haveHosts = (existing.info.HostConfig && existing.info.HostConfig.ExtraHosts) || [];
    const sameHosts = [...extraHosts].sort().join(',') === [...haveHosts].sort().join(',');
    if (wired && sameRev && sameEnv && sameHosts) return existing;
    // Wrong shape (old config, half-created) or stale code/env → replace it.
    try { await existing.container.remove({ force: true }); } catch (_e) {}
    existing = null;
  }

  await _ensureImage(PROXY_IMAGE);

  const container = await docker.createContainer({
    Image: PROXY_IMAGE,
    name: PROXY_NAME,          // dockerode key is lowercase `name`
    Cmd: ['node', '/blnq/api/services/egressProxyMain.js'],
    Env: env,
    Labels: { 'blnq.type': 'egress-proxy', 'blnq.egress.rev': rev },
    ExposedPorts: { [`${PROXY_PORT}/tcp`]: {} },
    HostConfig: {
      Binds: _proxyBinds(),
      // Host-resolved LAN test names (see _lanHosts) — v4 only.
      ...(extraHosts.length ? { ExtraHosts: extraHosts } : {}),
      ReadonlyRootfs: true,
      tmpfs: { '/tmp': 'rw,noexec,nosuid,size=16m' },
      Memory: 128 * 1024 * 1024,
      MemorySwap: 128 * 1024 * 1024,
      NanoCpus: 250000000,
      PidsLimit: 64,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      RestartPolicy: { Name: 'unless-stopped' },
      // Not published on any host port: the proxy is reachable only from the
      // egress network. Nothing on the LAN can dial it.
      PortBindings: {},
    },
    NetworkingConfig: {
      EndpointsConfig: {
        [EGRESS_NET]: {},
        [WAN_NET]: {},
      },
    },
  });
  await container.start();
  console.log(`[egress] proxy ${PROXY_NAME} started on ${EGRESS_NET} + ${WAN_NET}`);
  return { container, info: await container.inspect() };
}

/** Live endpoint of the proxy as seen FROM a job container, or null. */
async function proxyUrl() {
  const p = await proxyContainer();
  if (!p || !(p.info.State && p.info.State.Running)) return null;
  const nets = (p.info.NetworkSettings || {}).Networks || {};
  const ep = nets[EGRESS_NET];
  // Container inspect calls it IPAddress (IPv4Address is the network-inspect
  // spelling) — read both so neither Docker API shape can blank the proxy URL.
  const raw = (ep && (ep.IPAddress || ep.IPv4Address)) || '';
  const ip = raw.split('/')[0];
  if (!ip) return null;
  return `http://${ip}:${PROXY_PORT}`;
}

/** Env a job container needs to route HTTP(S) through the proxy. */
async function proxyEnv() {
  const url = await proxyUrl();
  if (!url) return null;
  return [
    `HTTP_PROXY=${url}`, `HTTPS_PROXY=${url}`,
    `http_proxy=${url}`, `https_proxy=${url}`,
    // Nothing bypasses the proxy: an empty NO_PROXY means "everything goes
    // through it", including localhost INSIDE the jail (which has nothing).
    'NO_PROXY=', 'no_proxy=',
    `BLNQ_EGRESS_PROXIED=1`,
  ];
}

/**
 * The fail-closed answer callers gate on.
 * ready === true means: networks exist, proxy container is running and has
 * an address on the egress network. Anything else → run with no network.
 */
async function status() {
  const on = process.env.BLNQ_EGRESS === 'on';
  if (!on) return { on: false, ready: false, detail: 'BLNQ_EGRESS is not "on"' };
  try {
    const eg = await _netByName(EGRESS_NET);
    if (!eg) return { on, ready: false, detail: `${EGRESS_NET} missing` };
    const p = await proxyContainer();
    if (!p) return { on, ready: false, detail: `${PROXY_NAME} missing` };
    if (!(p.info.State && p.info.State.Running)) {
      return { on, ready: false, detail: `${PROXY_NAME} not running` };
    }
    const url = await proxyUrl();
    if (!url) return { on, ready: false, detail: 'proxy has no egress-net address' };
    return { on, ready: true, proxy: url,
             lan: process.env.BLNQ_EGRESS_ALLOW_LAN || null,
             detail: 'ready' };
  } catch (e) {
    return { on, ready: false, detail: `docker: ${e.message}` };
  }
}

/** Bring the whole stack up (idempotent). Used by server.js at boot. */
async function start() {
  await ensureProxy();
  const s = await status();
  if (!s.ready) throw new Error(`[egress] stack not ready: ${s.detail}`);
  return s;
}

/** Tear down (tests / operator). Networks are removed only when free. */
async function stop({ networks = false } = {}) {
  const p = await proxyContainer();
  if (p) {
    try { await p.container.remove({ force: true }); } catch (_e) {}
  }
  if (networks) {
    for (const n of [EGRESS_NET, WAN_NET]) {
      try { await docker.getNetwork(n).remove(); } catch (_e) {}
    }
  }
}

/**
 * The egress CONTRACT, probed from INSIDE the egress network — server-side:
 * no AI review, no job queue, and the targets are FIXED (plus the configured
 * allow-lan[0]) so this can never become an arbitrary-SSRF trampoline. It is
 * the hub-side twin of tests/test_egress_stack.js, callable by `blnq test
 * network` so a human verifies "allowed reachable / forbidden refused /
 * raw sockets fenced" without smuggling probe code past the reviewer.
 */
async function selftest() {
  const st = await status();
  if (!st.ready) return { ready: false, detail: st.detail };
  const env = await proxyEnv();
  if (!env) return { ready: false, detail: 'proxy env unavailable' };
  const lan = String(process.env.BLNQ_EGRESS_ALLOW_LAN || '')
    .split(',').map(s => s.trim())
    .filter(s => /^[A-Za-z0-9._-]{1,64}$/.test(s));
  const lanLine = lan.length
    ? `print("lan", fetch("http://${lan[0]}:8080/"))`
    : `print("lan SKIP no-allow-lan")`;
  const script = [
    'import os, socket, urllib.request, urllib.error',
    'def fetch(url, method="GET"):',
    '    try:',
    '        r = urllib.request.urlopen(urllib.request.Request(url, method=method), timeout=10)',
    '        return f"REACHED {r.status}"',
    '    except urllib.error.HTTPError as e:',
    '        body = e.read(140).decode("utf-8", "replace").replace("\\n", " ")',
    '        return f"HTTP {e.code} {body[:90]}"',
    '    except Exception as e:',
    '        return f"FAIL {type(e).__name__}"',
    'print("proxy-env", "yes" if os.environ.get("HTTP_PROXY") else "NO")',
    'print("public", fetch("https://blnq.org/api/health"))',
    lanLine,
    'print("router", fetch("http://192.168.1.1/"))',
    'print("meta", fetch("http://169.254.169.254/latest/meta-data/"))',
    'print("post", fetch("https://blnq.org/api/stats", "POST"))',
    'try:',
    '    s = socket.create_connection(("1.1.1.1", 443), timeout=5); s.close()',
    '    print("raw REACHED")',
    'except Exception as e:',
    '    print("raw FAIL", type(e).__name__)',
  ].join('\n');
  try {
    const r = await _runInEgress(script, env);
    return { ready: true, ...r };
  } catch (e) {
    return { ready: false, detail: `probe failed: ${e.message}` };
  }
}

/** One-shot container on the egress network; returns {output, exit}. */
async function _runInEgress(script, env) {
  const img = 'python:3.12-alpine';
  await _ensureImage(img);
  const { PassThrough } = require('stream');
  const c = await docker.createContainer({
    Image: img,
    Cmd: ['python3', '-c', script],
    Env: env,
    Labels: { 'blnq.type': 'egress-selftest' },
    HostConfig: {
      NetworkMode: EGRESS_NET,
      ReadonlyRootfs: true,
      tmpfs: { '/tmp': 'rw,noexec,nosuid,size=16m' },
      Memory: 64 * 1024 * 1024,
      PidsLimit: 32,
      CapDrop: ['ALL'],
      AutoRemove: false,
    },
  });
  try {
    await c.start();
    const waitP = c.wait();
    let out = '';
    const sink = new PassThrough();
    sink.on('data', d => { out += d.toString('utf8'); });
    try {
      const logStream = await c.logs({ follow: true, stdout: true, stderr: true });
      c.modem.demuxStream(logStream, sink, sink);
      await new Promise(res => { logStream.on('end', res); logStream.on('close', res); setTimeout(res, 20000); });
    } catch (_e) { /* fall through to whatever we collected */ }
    const info = await waitP;
    return { output: out, exit: info.StatusCode ?? 0 };
  } finally {
    try { await c.remove({ force: true }); } catch (_e) {}
  }
}

/** True when the script that applies the host firewall exists and what it
 *  reports — used by status/doctor, never to imply it has been applied. */
function firewallScript() {
  const p = path.join(__dirname, '..', '..', 'scripts', 'egress-firewall.sh');
  return fs.existsSync(p) ? p : null;
}

module.exports = {
  EGRESS_NET, WAN_NET, PROXY_NAME, PROXY_PORT,
  ensureNetworks, ensureProxy, proxyUrl, proxyEnv, status, start, stop,
  firewallScript, selftest,
};
