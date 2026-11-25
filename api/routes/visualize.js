// api/routes/visualize.js — one call, every number the public dashboard draws.
//
//   GET /api/visualize          all panels, cached
//   GET /api/visualize?t=trust  one panel (used while the page streams in)
//
// DESIGN NOTES
// ────────────
// * ONE ENDPOINT. A dashboard that fires fifteen queries per refresh is a
//   dashboard that falls over under a crawler. This assembles everything in a
//   single pass and caches it; the page draws from one payload.
// * PUBLIC DATA ONLY. Counters, timings, hardware and coarse geo — the same
//   facts already exposed by /api/stats, /api/nodes/speed and the catalog.
//   Never stdin/stdout, never user identity, never an IP.
// * NUMBERS ARE PRE-AGGREGATED. The browser gets labels and counts, not rows —
//   so a chart cannot accidentally render a raw record the API meant to keep
//   private.

const express = require('express');
const { query, asyncHandler } = require('../lib/config');
const { cache } = require('../lib/cache');
const catalog = require('../lib/catalog');

const router = express.Router();

const TTL = 60; // seconds — the page is public and the underlying facts move slowly

// ── queries ────────────────────────────────────────────────────────────────

async function overview() {
  const r = await query(`
    SELECT count(*)::int                                        AS runs,
           count(*) FILTER (WHERE status = 'completed')::int    AS completed,
           count(*) FILTER (WHERE status = 'rejected')::int     AS rejected,
           count(DISTINCT language)::int                        AS languages,
           round(avg(safety_ms) FILTER (WHERE status='completed'))::int AS avg_review_ms,
           round(avg(execution_time_ms) FILTER (WHERE status='completed'))::int AS avg_exec_ms
      FROM runs`);
  const a = await query(`
    SELECT count(*)::int AS attestations,
           count(*) FILTER (WHERE body->>'verdict' = 'safe')::int   AS safe,
           count(*) FILTER (WHERE body->>'verdict' <> 'safe')::int  AS other,
           count(DISTINCT subject)::int                             AS subjects,
           count(DISTINCT issuer)::int                              AS signers
      FROM attestations WHERE kind = 'source.review'`);
  const p = await query(`
    SELECT role, count(*)::int AS n FROM principals WHERE is_active GROUP BY role`);
  const n = await query(`SELECT count(*)::int AS n FROM node_profiles`);
  const s = await query(`SELECT count(*)::int AS n FROM scripts WHERE is_public`);

  const roles = {};
  for (const row of p.rows) roles[row.role] = row.n;

  const o = { ...r.rows[0], ...a.rows[0], ...s.rows[0] };
  o.nodes = n.rows[0].n;
  o.validators = roles.validator || 0;
  o.runners = roles.runner || 0;
  o.requesters = roles.requester || 0;
  o.safe_pct = o.attestations ? Math.round(100 * o.safe / o.attestations) : null;
  return o;
}

async function runsOverTime() {
  const r = await query(`
    SELECT created_at::date AS day, count(*)::int AS n
       FROM runs GROUP BY 1 ORDER BY 1`);
  return r.rows.map(x => ({ day: x.day.toISOString().slice(0, 10), n: x.n }));
}

// The headline: what a signed source saves versus a fresh model review.
async function timing() {
  const r = await query(`
    SELECT CASE WHEN safety_ms <= 5 THEN 'signed' ELSE 'unsigned' END AS path,
           count(*)::int AS runs,
           round(avg(safety_ms))::int           AS review_ms,
           round(avg(execution_time_ms))::int   AS exec_ms
      FROM runs WHERE status = 'completed'
     GROUP BY 1`);
  const out = { signed: null, unsigned: null };
  for (const row of r.rows) out[row.path] = row;
  return out;
}

async function breakdown(column) {
  const allowed = new Set(['status', 'language']);
  if (!allowed.has(column)) return [];
  const r = await query(
    `SELECT ${column} AS label, count(*)::int AS n FROM runs GROUP BY 1 ORDER BY 2 DESC`);
  return r.rows;
}

async function verdicts() {
  const r = await query(`
    SELECT COALESCE(NULLIF(body->>'verdict',''),'unknown') AS label,
           count(*)::int AS n
      FROM attestations WHERE kind='source.review' GROUP BY 1 ORDER BY 2 DESC`);
  return r.rows;
}

// Bipartite trust graph: validators on one side, the sources they signed on
// the other. This is the shape that makes "who vouched for what" legible —
// a plain list of attestations does not.
async function trustNetwork(limit = 24) {
  const edges = await query(`
    SELECT a.issuer, a.subject, COALESCE(NULLIF(p.name,''), a.issuer) AS label,
           body->>'verdict' AS verdict
      FROM attestations a
      LEFT JOIN principals p ON p.principal_id = a.issuer
     WHERE a.kind = 'source.review'
     ORDER BY a.created_at DESC
     LIMIT $1`, [limit * 6]);

  const nodes = new Map();
  const add = (id, label, kind, extra = {}) => {
    if (!nodes.has(id)) nodes.set(id, { id, label, kind, degree: 0, ...extra });
    return nodes.get(id);
  };

  const links = [];
  for (const e of edges.rows) {
    const v = add(e.issuer, e.label, 'validator', { role: 'validator' });
    const s = add(e.subject, e.subject.slice(0, 10), 'source');
    v.degree++; s.degree++;
    links.push({ source: e.issuer, target: e.subject, ok: e.verdict === 'safe' });
  }
  // A graph of isolated nodes says nothing — keep only the connected component.
  const connected = new Set(links.flatMap(l => [l.source, l.target]));
  return {
    nodes: [...nodes.values()].filter(n => connected.has(n.id)),
    links,
  };
}

// Machine shapes for the radar + hardware bars, ENRICHED with what each node
// actually contributed. A spec sheet with no activity on it tells you nothing
// about whether the machine is doing useful work — so the hardware numbers
// travel with the ledger numbers, joined on the principal.
async function nodes() {
  const r = await query(`
    SELECT principal_id, hardware, bench, bandwidth, latency, geo, updated_at
      FROM node_profiles ORDER BY updated_at DESC NULLS LAST LIMIT 24`);

  const [ledger, att, profs] = await Promise.all([
    query(`SELECT principal_id,
                  count(*)::int AS runs,
                  round(coalesce(sum(cpu_ms), 0) / 1000.0, 1) AS cpu_s,
                  round(coalesce(sum(duration_ms), 0) / 1000.0, 1) AS wall_s,
                  coalesce(sum(lyrz_delta), 0)::numeric AS lyrz,
                  max(created_at) AS last_active
             FROM compute_ledger GROUP BY principal_id`),
    query(`SELECT issuer AS principal_id, count(*)::int AS attestations,
                  count(DISTINCT subject)::int AS subjects_signed
             FROM attestations WHERE kind='source.review' GROUP BY issuer`),
    query(`SELECT principal_id, role, name, is_active, last_seen_at
             FROM principals`),
  ]);

  const byPid = rows => {
    const m = new Map();
    for (const x of rows) m.set(x.principal_id, x);
    return m;
  };
  const L = byPid(ledger.rows), A = byPid(att.rows), P = byPid(profs.rows);

  return r.rows.map(row => {
    const h = row.hardware || {}, b = row.bench || {}, bw = row.bandwidth || {};
    const lt = row.latency || {}, g = row.geo || {};
    const pid = row.principal_id;
    const led = L.get(pid) || {}, at = A.get(pid) || {}, pr = P.get(pid) || {};
    return {
      id: pid,
      role: pr.role || null,
      name: pr.name || null,
      active: pr.is_active !== false,
      last_seen: pr.last_seen_at || null,
      // ── what it is ──
      gpu: (h.gpu && h.gpu.name) || null,
      gpu_vendor: (h.gpu && h.gpu.vendor) || null,
      vram_gb: h.gpu ? Number(h.gpu.vram_gb) : null,
      cpus: Number(h.cpus) || null,
      ram_gb: Number(h.ram_gb) || null,
      arch: h.arch || null,
      python: h.python || null,
      system: h.system || null,
      // ── how fast it is ──
      cpu_mbs: Number(b.cpu_mbs) || null,
      mem_gbs: Number(b.mem_gbs) || null,
      disk_read_mbs: Number(b.disk_read_mbs) || null,
      disk_write_mbs: Number(b.disk_write_mbs) || null,
      down_mbps: Number(bw.download_mbps) || null,
      up_mbps: Number(bw.upload_mbps) || null,
      down_bytes: Number(bw.download_bytes) || null,
      up_bytes: Number(bw.upload_bytes) || null,
      ping_ms: Number(lt.ping_avg_ms) || null,
      ping_min_ms: Number(lt.ping_min_ms) || null,
      ping_max_ms: Number(lt.ping_max_ms) || null,
      tcp_ms: Number(lt.tcp_ms) || null,
      dns_ms: Number(lt.dns_ms) || null,
      // ── where it is (city-level only, never an IP) ──
      city: g.city || null, region: g.region || null, country: g.country || null,
      asn: g.asn || null, isp: g.isp || null,
      lat: g.lat == null ? null : Number(g.lat),
      lon: g.lon == null ? null : Number(g.lon),
      geo_source: g.source || null,
      // ── what it has done ──
      runs: Number(led.runs) || 0,
      cpu_s: Number(led.cpu_s) || 0,
      wall_s: Number(led.wall_s) || 0,
      lyrz: Number(led.lyrz) || 0,
      attestations: Number(at.attestations) || 0,
      subjects_signed: Number(at.subjects_signed) || 0,
      last_active: led.last_active || null,
      profile_updated: row.updated_at,
    };
  });
}

// Where runs fall out of the pipeline. A funnel, not a pie: each stage is a
// strict subset of the one above it, so the shape shows WHERE work is lost —
// which a status donut cannot, because donut slices are peers, not stages.
async function pipeline() {
  const r = await query(`
    SELECT count(*)::int AS submitted,
           count(*) FILTER (WHERE status <> 'rejected')::int AS passed_safety,
           count(*) FILTER (WHERE status IN ('completed','failed','timeout'))::int AS executed,
           count(*) FILTER (WHERE status = 'completed')::int AS completed,
           count(*) FILTER (WHERE status = 'timeout')::int AS timed_out
      FROM runs`);
  const x = r.rows[0] || {};
  return [
    { stage: 'submitted', n: x.submitted || 0 },
    { stage: 'passed safety', n: x.passed_safety || 0 },
    { stage: 'executed', n: x.executed || 0 },
    { stage: 'completed', n: x.completed || 0 },
  ];
}

async function categories() {
  return catalog.categories();
}

async function leaderboard(limit = 12) {
  const r = await query(`
    SELECT category, run_count, last_seen_at,
           COALESCE(name, subject) AS label, subject, length(code) AS bytes
      FROM script_catalog
     ORDER BY run_count DESC, last_seen_at DESC
     LIMIT $1`, [limit]);
  return r.rows.map(x => ({
    label: x.label, category: x.category, runs: Number(x.run_count),
    bytes: Number(x.bytes), subject: x.subject,
  }));
}

// Latency/throughput distribution across the fleet — the numbers a visitor
// actually cares about when asking "is this network fast?"
async function performance() {
  const r = await query(`
    SELECT hardware->>'ram_gb' AS ram, bandwidth, latency, bench, principal_id
      FROM node_profiles`);
  return r.rows.map(row => ({
    id: row.principal_id,
    ram_gb: Number(row.hardware && row.hardware.ram_gb) || null,
    down: Number(row.bandwidth && row.bandwidth.download_mbps) || null,
    up: Number(row.bandwidth && row.bandwidth.upload_mbps) || null,
    ping: Number(row.latency && row.latency.ping_avg_ms) || null,
    cpu_mbs: Number(row.bench && row.bench.cpu_mbs) || null,
  }));
}

// ── assembly ───────────────────────────────────────────────────────────────
async function build() {
  const [ov, days, tm, status, langs, vd, net, hw, cats, top, perf, pipe] =
    await Promise.all([
      overview(), runsOverTime(), timing(), breakdown('status'),
      breakdown('language'), verdicts(), trustNetwork(), nodes(),
      categories(), leaderboard(), performance(), pipeline(),
    ]);

  return {
    overview: ov,
    runs_over_time: days,
    timing: tm,
    status,
    languages: langs,
    verdicts: vd,
    network: net,
    hardware: hw,
    categories: cats,
    top_scripts: top,
    performance: perf,
    pipeline: pipe,
    generated_at: new Date().toISOString(),
  };
}

router.get('/', asyncHandler(async (req, res) => {
  const only = req.query.t ? String(req.query.t) : null;
  let data = cache.get('visualize:v1');
  if (!data) {
    data = await build();
    cache.set('visualize:v1', data, TTL);
  }
  if (only && Object.prototype.hasOwnProperty.call(data, only)) {
    return res.json({ data: data[only], panel: only, generated_at: data.generated_at });
  }
  res.json({ data, generated_at: data.generated_at });
}));

module.exports = router;
