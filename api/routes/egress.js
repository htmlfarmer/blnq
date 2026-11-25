/**
 * /api/egress — is the gated network on, and what has it done lately?
 *
 * Two endpoints, deliberately split:
 *
 *   GET /api/egress/status  (public)  on/off, stack readiness, the LAN test
 *                                     allowlist — no secrets, no URLs.
 *   GET /api/egress/audit   (admin)   the proxy's recent decisions, read from
 *                                     the PROXY CONTAINER's logs. The proxy
 *                                     runs in its own container (egressNet.js),
 *                                     so its audit rows never pass through this
 *                                     process — logs are the transport.
 *
 * An egress gate nobody can inspect is a story about security rather than
 * evidence of it; the refusals are in there too, on purpose.
 */

const express = require('express');
const crypto = require('crypto');
const Docker = require('dockerode');
const egressNet = require('../services/egressNet');

const router = express.Router();

// Standard operator gate (same semantics as server.js adminOk): 501 when the
// token is not configured, so a missing token is loud rather than permissive.
function adminOk(req, res) {
  const adminToken = process.env.BLNQ_ADMIN_TOKEN;
  if (!adminToken) { res.status(501).json({ error: 'BLNQ_ADMIN_TOKEN not configured' }); return false; }
  const got = (req.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(String(got));
  const b = Buffer.from(String(adminToken));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(401).json({ error: 'bad admin token' }); return false;
  }
  return true;
}

router.get('/status', async (req, res) => {
  const st = await egressNet.status().catch(e => ({ on: false, ready: false, detail: e.message }));
  res.json({
    on: st.on,
    ready: st.ready,
    proxy: st.proxy || null,
    // Exact entries only — this is what jobs may reach on the private side.
    allow_lan: st.lan ? st.lan.split(',').map(s => s.trim()).filter(Boolean) : [],
    detail: st.detail,
    policy: 'api/lib/egressPolicy.js (GET/HEAD only, mission list, robots.txt, private IPs refused)',
  });
});

function _parseAudit(text) {
  const rows = [];
  for (const line of String(text || '').split('\n')) {
    const idx = line.indexOf('[egress] ');
    if (idx < 0) continue;
    try { rows.push(JSON.parse(line.slice(idx + 9))); } catch (_e) { /* partial line */ }
  }
  return rows;
}

router.get('/audit', async (req, res) => {
  if (!adminOk(req, res)) return;
  try {
    const docker = new Docker();
    const c = docker.getContainer(egressNet.PROXY_NAME);
    const info = await c.inspect();
    if (!info.State.Running) {
      return res.json({ running: false, rows: [], note: 'proxy container not running' });
    }
    const buf = await c.logs({ stdout: true, stderr: true, tail: Number(req.query.tail || 500) });
    const text = Buffer.isBuffer(buf) ? buf.toString('utf8')
      : (typeof buf === 'object' && buf !== null && Array.isArray(buf.stream)
          ? Buffer.concat(buf.stream).toString('utf8') : String(buf));
    const rows = _parseAudit(text);
    const counts = {};
    for (const r of rows) counts[r.verdict] = (counts[r.verdict] || 0) + 1;
    res.json({
      running: true,
      counts,
      total: rows.length,
      // newest last; caller can slice. Full rows are admin-only by route.
      rows: rows.slice(-Number(req.query.limit || 200)),
    });
  } catch (e) {
    res.status(502).json({ error: `audit unavailable: ${e.message}` });
  }
});

// POST /api/egress/selftest — the refusal contract probed from INSIDE the
// egress network (fixed targets + configured allow-lan[0]; server-side, no
// AI, no queue, never arbitrary URLs). Requires a signed-in session: even a
// fixed probe matrix is a capability we hand to identities, not to anyone —
// and the run is a docker container, so we do not spend that on strangers.
// `blnq test network` stage 2 calls this and checks the expectations.
router.post('/selftest', async (req, res) => {
  if (!req.user) {
    return res.status(401).json({
      error: 'log in first — the selftest runs a container on your behalf (blnq login)',
      code: 'AUTH_REQUIRED',
    });
  }
  try {
    const r = await egressNet.selftest();
    res.json({
      ready: !!r.ready,
      detail: r.detail || null,
      exit: typeof r.exit === 'number' ? r.exit : null,
      output: r.output || '',
      ran_at: new Date().toISOString(),
    });
  } catch (e) {
    res.status(502).json({ error: `selftest failed: ${e.message}` });
  }
});

module.exports = { router, _parseAudit };
