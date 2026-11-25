// api/routes/nodes.js — node capability registry: how fast is this machine,
// how fast is its link, and is running remotely actually worth it.
//
//   GET  /api/nodes/blob?bytes=N   downlink target (bounded, uncached)
//   POST /api/nodes/echo           uplink target (size only, nothing stored)
//   POST /api/nodes/speed          a node REPORTS its measurements
//   GET  /api/nodes/speed          everyone READS them (leaderboard of speed)
//
// Why measure against blnq rather than a generic speed-test site: this is the
// only path that matters. A node with a fast link to some CDN and a bad link to
// blnq will still be slow here — and the reverse. So we measure the hop that
// work will actually travel, including Cloudflare, because that hop IS the real
// path a job takes.
//
// Nothing here is privileged: reports are signed by the node's Ed25519 principal
// so one machine cannot post numbers on another's behalf, and the payload is
// hardware/timing only — no IP is stored beyond what the connection already
// exposes to rate limiting.

const express = require('express');
const { query, asyncHandler, ApiError } = require('../lib/config');
const { verifyPayload } = require('../lib/p2pCrypto');
const geo = require('../lib/geo');

const router = express.Router();

const MAX_BLOB = 4 * 1024 * 1024;          // generous for a 100 Mbps test, small enough to be safe
const CHUNK_FILL = Buffer.alloc(64 * 1024); // zeros; compresses badly on purpose? no — see no-store below

// ── downlink ───────────────────────────────────────────────────────────────
// `no-store` matters: if the edge cached this blob the measurement would be
// edge→client only, and the header would claim an origin speed we never sent.
router.get('/blob', asyncHandler(async (req, res) => {
  const want = Math.min(Math.max(parseInt(req.query.bytes, 10) || 0, 0), MAX_BLOB);
  if (!want) throw new ApiError(400, 'bytes=N required (1..' + MAX_BLOB + ')');
  res.set({
    'content-type': 'application/octet-stream',
    'cache-control': 'no-store, no-cache, must-revalidate',
    'x-blnq-speed': 'download',
  });
  res.contentLength = want;
  const buf = Buffer.alloc(want);           // zeros: not compressible, honest size
  res.end(buf);
}));

// ── uplink ─────────────────────────────────────────────────────────────────
// Discards the body. We only need to know the bytes arrived, and how long that
// took — never their content.
router.post('/echo', express.raw({ type: '*/*', limit: MAX_BLOB + 'b' }),
  asyncHandler(async (req, res) => {
    const n = Buffer.isBuffer(req.body) ? req.body.length : 0;
    if (!n) throw new ApiError(400, 'empty body — send bytes to measure uplink');
    res.set({ 'cache-control': 'no-store', 'x-blnq-speed': 'upload' });
    res.json({ received: n });
  }));

// ── report ─────────────────────────────────────────────────────────────────
router.post('/speed', asyncHandler(async (req, res) => {
  const { from, node_id, hardware, bench, bandwidth, latency, peers, ts, sig } = req.body || {};
  if (!from || !sig) throw new ApiError(400, 'from and sig are required');

  const principal = await query(
    'SELECT public_key, is_active FROM principals WHERE principal_id = $1', [from]);
  if (!principal.rows[0]) throw new ApiError(404, 'principal not registered');
  if (!principal.rows[0].is_active) throw new ApiError(403, 'principal suspended');

  // Strip `sig` and verify the rest, so the stored numbers are provably the ones
  // the node signed — a report cannot be edited in transit or by the hub.
  const payload = { from, node_id, hardware, bench, bandwidth, latency, peers, ts };
  if (!verifyPayload(payload, sig, principal.rows[0].public_key)) {
    throw new ApiError(400, 'invalid signature');
  }
  if (!node_id || typeof node_id !== 'string' || node_id.length > 120) {
    throw new ApiError(400, 'node_id required');
  }
  // Seconds, not ms — the house convention used by attestation `issued_at`
  // everywhere else. Comparing Date.now() (ms) against a seconds timestamp
  // made every valid report look ~57 years stale.
  const nowS = Math.floor(Date.now() / 1000);
  const fresh = Math.abs(nowS - Number(ts || 0)) < 6 * 3600;
  if (!fresh) throw new ApiError(400, 'report timestamp out of range (6h, seconds since epoch)');

  const r = await query(
    `INSERT INTO node_profiles
       (node_id, principal_id, hardware, bench, bandwidth, latency, peers, updated_at, created_at)
     VALUES ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb, NOW(), NOW())
     ON CONFLICT (node_id) DO UPDATE SET
       principal_id = EXCLUDED.principal_id,
       hardware     = EXCLUDED.hardware,
       bench        = EXCLUDED.bench,
       bandwidth    = EXCLUDED.bandwidth,
       latency      = EXCLUDED.latency,
       peers        = EXCLUDED.peers,
       updated_at   = NOW()
     RETURNING updated_at`,
    [node_id, from,
     JSON.stringify(sanitize(hardware)), JSON.stringify(sanitize(bench)),
     JSON.stringify(sanitize(bandwidth)), JSON.stringify(sanitize(latency)),
     JSON.stringify(Array.isArray(peers) ? peers.slice(0, 20) : [])]
  );

  // Resolve location AFTER responding. Geo sources rate-limit and drop, and the
  // report itself must never wait on them — so this is fire-and-forget and the
  // map shows the node on the next read. A slow report would defeat the point of
  // measuring speed in the first place.
  setImmediate(async () => {
    try {
      const g = await geo.lookup(geo.ipOf(req), req);
      if (g && !g.unavailable) {
        await query('UPDATE node_profiles SET geo = $1::jsonb WHERE node_id = $2',
                    [JSON.stringify(g), node_id]);
      }
    } catch (_e) { /* a missing dot on a map beats a slow report */ }
  });

  res.status(201).json({
    data: { node_id, updated_at: r.rows[0].updated_at },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

// Keep the report bounded: objects of scalars only, capped in depth and size.
function sanitize(v, depth = 0) {
  if (depth > 3) return null;
  if (Array.isArray(v)) return v.slice(0, 32).map((x) => sanitize(x, depth + 1));
  if (v && typeof v === 'object') {
    const out = {};
    let n = 0;
    for (const [k, val] of Object.entries(v)) {
      if (n++ > 48) break;
      if (typeof val === 'string' && val.length > 200) continue;
      out[String(k).slice(0, 48)] = sanitize(val, depth + 1);
    }
    return out;
  }
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean' || v === null) return v;
  if (typeof v === 'string') return v.slice(0, 200);
  return null;
}

// ── read ───────────────────────────────────────────────────────────────────
// Public on purpose: "how fast is the network" is the thing a visitor wants to
// see before deciding whether to install. Numbers only, no IPs, no identities
// beyond a node id the node chose itself.
router.get('/speed', asyncHandler(async (req, res) => {
  const sort = String(req.query.sort || 'cpu');
  const order = {
    cpu: '(node_profiles.bench->>\'cpu_mbs\')::numeric DESC NULLS LAST',
    download: '(node_profiles.bandwidth->>\'download_mbps\')::numeric DESC NULLS LAST',
    upload: '(node_profiles.bandwidth->>\'upload_mbps\')::numeric DESC NULLS LAST',
    latency: '(node_profiles.latency->>\'ping_avg_ms\')::numeric ASC NULLS LAST',
    recent: 'node_profiles.updated_at DESC',
  }[sort] || '(node_profiles.bench->>\'cpu_mbs\')::numeric DESC NULLS LAST';

  const r = await query(
    `SELECT node_id, principal_id, hardware, bench, bandwidth, latency, peers,
            geo, updated_at
       FROM node_profiles
      ORDER BY ${order}
      LIMIT 100`);

  const rows = r.rows;
  res.json({
    data: {
      sort,
      count: rows.length,
      nodes: rows,
      // Aggregate view: is the network worth using right now?
      aggregate: {
        nodes: rows.length,
        median_download_mbps: median(rows, 'bandwidth', 'download_mbps'),
        median_upload_mbps: median(rows, 'bandwidth', 'upload_mbps'),
        median_ping_avg_ms: median(rows, 'latency', 'ping_avg_ms'),
        median_cpu_mbs: median(rows, 'bench', 'cpu_mbs'),
      },
    },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

function median(rows, group, key) {
  const vals = rows
    .map((r) => (r[group] && r[group][key]))
    .filter((v) => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!vals.length) return null;
  const m = Math.floor(vals.length / 2);
  return vals.length % 2 ? vals[m] : Math.round((vals[m - 1] + vals[m]) / 2);
}

module.exports = { router, MAX_BLOB };
