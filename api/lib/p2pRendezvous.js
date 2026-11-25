// api/lib/p2pRendezvous.js — the hub's UDP rendezvous (signalling only).
//
// This is the "direct" half of the transport. Its ONLY job is to tell two peers
// what address the other is reachable at, so they can punch a hole and start
// talking to each other. It never sees a message body: payload confidentiality
// still comes from the X25519+HMAC suite in p2pCrypto.js, and if direct fails
// the peers fall back to the relay.
//
// Why a UDP rendezvous instead of just telling each peer the address seen on
// the HTTP connection: NAT mappings are per-(protocol,port). Learning a peer's
// TCP-seen address tells you nothing reliable about where its UDP datagrams
// will arrive, which is precisely what hole punching needs to know.
//
// Wire protocol — one JSON object per datagram:
//   peer  -> hub   {"t":"bind","c":conn,"p":pid,"s":secret?,"v":1}   (s optional)
//   hub   -> peer  {"t":"you","c":conn,"addr":"a.b.c.d:port"}
//   hub   -> peers {"t":"peer","c":conn,"peer":"a.b.c.d:port","p":otherPid}
//   hub   -> peer  {"t":"err","e":"reason"}
//
// `conn` and `s` are both derived from the peers' ECDH shared secret, so only
// the two of them can produce them. The hub necessarily SEES them (it must
// correlate the two binds), so they are a hijack guard, not a confidentiality
// secret — anyone who could read them still cannot read the data channel.

const dgram = require('dgram');
const crypto = require('crypto');

const PORT = parseInt(process.env.BLNQ_P2P_UDP_PORT || '3094', 10);
const TTL_MS = parseInt(process.env.BLNQ_P2P_RENDEZVOUS_TTL_MS || '60000', 10);
const MAX_MSG = 1024;               // stay well under a safe MTU
const MAX_CONNS = 5000;

let sock = null;

// The journal is not readable by the unprivileged account that runs the tests,
// and a rendezvous failure is invisible from the outside (it just looks like
// "direct didn't work"), so matches and binds are also appended to a file the
// operator can actually read. Rotated by size, never allowed to grow unbounded.
const LOG_PATH = require('path').join(__dirname, '..', '..', 'logs', 'p2p-rendezvous.log');

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  console.log(`[p2p-rendezvous] ${msg}`);
  try {
    const fs = require('fs');
    fs.mkdirSync(require('path').dirname(LOG_PATH), { recursive: true });
    if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size > 512 * 1024) {
      fs.renameSync(LOG_PATH, LOG_PATH + '.1');
    }
    fs.appendFileSync(LOG_PATH, line);
  } catch { /* logging must never break the transport */ }
}

// Where PEERS should send their UDP binds. Deliberately NOT derived from HUB:
// blnq.org is Cloudflare-proxied, and Cloudflare does not carry our UDP port, so
// resolving HUB would point every peer at a black hole. Operator-set instead —
// via env, or api/.p2p.json (which the app can write without root).
const CONFIG_PATH = require('path').join(__dirname, '..', '.p2p.json');

function publicHost() {
  const fromEnv = process.env.BLNQ_P2P_RENDEZVOUS_HOST;
  if (fromEnv) return fromEnv;
  try {
    const j = JSON.parse(require('fs').readFileSync(CONFIG_PATH, 'utf8'));
    if (j && typeof j.rendezvous_host === 'string') return j.rendezvous_host;
  } catch { /* not configured */ }
  return '';
}
const conns = new Map();            // conn -> { secret, peers: Map<pid, {addr, at}> }
const byPeer = new Map();           // addr -> conn (one outstanding bind per source)

function prune(now = Date.now()) {
  for (const [conn, rec] of conns) {
    for (const [pid, meta] of rec.peers) {
      if (now - meta.at > TTL_MS) {
        rec.peers.delete(pid);
        byPeer.delete(meta.addr);
      }
    }
    if (rec.peers.size === 0) conns.delete(conn);
  }
  if (conns.size > MAX_CONNS) {
    // Under flood, drop the oldest rather than grow without bound.
    const entries = [...conns.entries()].sort((a, b) => a[1].at - b[1].at);
    for (let i = 0; i < Math.ceil(entries.length / 2); i++) conns.delete(entries[i][0]);
  }
}

function send(addr, obj) {
  if (!sock) return false;
  const buf = Buffer.from(JSON.stringify(obj));
  if (buf.length > MAX_MSG) { log(`DROP ${obj.t}: ${buf.length}B > ${MAX_MSG}`); return false; }
  try {
    sock.send(buf, addr.port, addr.address);
    return true;
  } catch (e) {
    // Never swallow silently: a peer that is never told the other's address
    // just looks like "direct mysteriously doesn't work".
    log(`SEND FAIL ${obj.t} -> ${addr.address}:${addr.port}: ${e.message}`);
    return false;
  }
}

function handle(msg, rinfo) {
  let m;
  try { m = JSON.parse(msg.toString('utf8')); } catch { return; }
  if (!m || typeof m !== 'object' || m.v !== 1) return;

  const addr = `${rinfo.address}:${rinfo.port}`;

  if (m.t === 'bind') {
    // `s` is OPTIONAL: the CLI derives the conn id from the recipient's
    // principal id and sends no secret, so requiring it here rejected every
    // legitimate bind with "malformed".
    if (typeof m.c !== 'string' || m.c.length > 64 ||
        (m.s !== undefined && (typeof m.s !== 'string' || m.s.length > 128))) {
      return send(rinfo, { t: 'err', e: 'malformed' });
    }
    const secret = typeof m.s === 'string' ? m.s : '';
    const pid = typeof m.p === 'string' ? m.p.slice(0, 40) : '';

    let rec = conns.get(m.c);
    if (!rec) {
      rec = { secret, at: Date.now(), peers: new Map() };
      conns.set(m.c, rec);
    } else if (rec.secret !== secret) {
      // Someone is trying to join a connection they do not hold the secret for.
      return send(rinfo, { t: 'err', e: 'bad secret' });
    }
    rec.at = Date.now();

    // Keyed by PRINCIPAL, not by source address.
    //
    // Address-keyed entries accumulate: a peer that rebinds from a new port (or
    // an abandoned socket from an earlier attempt) leaves its old address behind
    // until the TTL expires, and matching then handed out a STALE address — the
    // sender punched at a port nothing was listening on and silently fell back
    // to the relay. One entry per principal makes the newest binding win.
    const prev = byPeer.get(addr);
    if (prev && prev !== m.c) {
      const old = conns.get(prev);
      if (old) old.peers.delete(pid);
    }
    const stale = [...rec.peers.entries()].find(([k]) => k === pid);
    if (stale) byPeer.delete(stale[1].addr);
    rec.peers.set(pid, { addr, at: Date.now() });
    byPeer.set(addr, m.c);
    log(`bind conn=${m.c.slice(0, 20)}… pid=${pid.slice(0, 20)}… addr=${addr} peers=${rec.peers.size}`);

    send(rinfo, { t: 'you', c: m.c, addr });

    prune();

    if (rec.peers.size >= 2) {
      // Newest OTHER peer wins — never an arbitrary or expired one.
      let otherPid = null, otherAt = -1;
      for (const [k, meta] of rec.peers) {
        if (k === pid) continue;
        if (meta.at > otherAt) { otherAt = meta.at; otherPid = k; }
      }
      if (otherPid) {
        const other = rec.peers.get(otherPid);
        log(`MATCH conn=${m.c.slice(0, 20)}… ${pid.slice(0, 18)}… (${addr}) <-> ${otherPid.slice(0, 18)}… (${other.addr})`);
        // Tell BOTH sides: the new binder learns the existing peer's address,
        // and the existing peer (which may not re-bind for 15s) learns ours.
        send(rinfo, { t: 'peer', c: m.c, peer: other.addr, p: otherPid });
        const [h, pt] = other.addr.split(/:(?=\d+$)/);
        if (h && pt) {
          log(`notify existing peer ${other.addr} that ${addr} arrived`);
          send({ address: h, port: Number(pt) },
               { t: 'peer', c: m.c, peer: addr, p: pid });
        } else {
          log(`cannot notify existing peer: unparsable addr ${other.addr}`);
        }
      }
    }
    return;
  }
}

function start() {
  if (sock) return { port: PORT, already: true };
  sock = dgram.createSocket('udp4');
  sock.on('error', (e) => {
    console.error(`[p2p-rendezvous] socket error: ${e.message} — direct transport unavailable, relay still works`);
    try { sock.close(); } catch { /* ignore */ }
    sock = null;
  });
  sock.on('message', (msg, rinfo) => {
    try { handle(msg, rinfo); } catch (e) {
      console.error(`[p2p-rendezvous] handle error: ${e.message}`);
    }
  });
  try {
    sock.bind(PORT, '0.0.0.0');
  } catch (e) {
    console.error(`[p2p-rendezvous] bind failed: ${e.message}`);
    sock = null;
    return { port: PORT, error: e.message };
  }
  const sweep = setInterval(() => { try { prune(); } catch { /* ignore */ } }, 15000);
  if (sweep.unref) sweep.unref();
  console.log(`[p2p-rendezvous] UDP rendezvous on 0.0.0.0:${PORT} (direct signalling)`);
  return { port: PORT };
}

function stop() {
  if (sock) { try { sock.close(); } catch { /* ignore */ } sock = null; }
  conns.clear();
  byPeer.clear();
}

function stats() {
  return { port: PORT, running: !!sock, connections: conns.size };
}

module.exports = { start, stop, stats, PORT, publicHost };
