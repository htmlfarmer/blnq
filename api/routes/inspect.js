// api/routes/inspect.js — exactly what code ran, where, and who vouched for it.
//
//   GET /api/inspect                      every source + where it ran
//   GET /api/inspect?principal=<hivv_…>     everything that ran on ONE machine
//   GET /api/inspect?subject=<64hex>       full detail for ONE source
//
// WHY THIS EXISTS
// ───────────────
// The catalogue shows code; the trust page shows signatures; the dashboard
// shows machines. None of them answers the question a reviewer actually asks:
//   "on THAT box, running THAT code, signed by WHOM, and what did they say it
//    does?" — so this joins all four.
//
// PRIVACY BOUNDARY (enforced here, not by convention):
//   Code is shown only if it is in script_catalog, which is populated solely
//   from PUBLIC runs and published scripts. A source that ran somewhere but
//   was never declassified appears as a metadata row with `code: null` —
//   the fact that it executed is public (it is on the ledger); the bytes are
//   not. Nothing here reads runs.stdin or runs.stdout.

const express = require('express');
const { query, asyncHandler, ApiError } = require('../lib/config');
const { cache } = require('../lib/cache');
const crypto = require('crypto');

const router = express.Router();

const TTL = 30;
const HEX64 = /^[0-9a-f]{64}$/;
const PRI = /^(?:hivv|pri)_[0-9a-f]{32}$/;

const fp = b64 => {
  try {
    const raw = Buffer.from(String(b64), 'base64');
    if (raw.length !== 32) return null;
    return 'SHA256:' + crypto.createHash('sha256').update(raw).digest('base64')
      .replace(/=+$/, '');
  } catch (_e) { return null; }
};

// ── which machine ran which source ─────────────────────────────────────────
async function executions(principal = null) {
  const params = [];
  let where = 'WHERE cl.source_subject IS NOT NULL';
  if (principal) {
    params.push(principal);
    where += ' AND cl.principal_id = $1';
  }
  const r = await query(
    `SELECT cl.principal_id, cl.source_subject AS subject,
            count(*)::int AS runs,
            sum(cl.cpu_ms)::bigint AS cpu_ms,
            sum(cl.bytes_in)::bigint  AS bytes_in,
            sum(cl.bytes_out)::bigint AS bytes_out,
            count(*) FILTER (WHERE cl.status = 'success')::int AS successes,
            max(cl.created_at) AS last_run,
            min(cl.created_at) AS first_run
       FROM compute_ledger cl
       ${where}
      GROUP BY 1, 2
      ORDER BY max(cl.created_at) DESC`, params);
  return r.rows;
}

async function machines() {
  const r = await query(`
    SELECT np.principal_id, np.hardware, np.geo, np.bandwidth, np.updated_at,
           p.name, p.role, p.is_active, p.last_seen_at
      FROM node_profiles np
      LEFT JOIN principals p ON p.principal_id = np.principal_id
     ORDER BY np.updated_at DESC NULLS LAST`);
  return r.rows.map(row => {
    const h = row.hardware || {}, g = row.geo || {}, bw = row.bandwidth || {};
    return {
      principal_id: row.principal_id,
      name: row.name || null,
      role: row.role || null,
      active: row.is_active !== false,
      gpu: (h.gpu && h.gpu.name) || null,
      cpus: Number(h.cpus) || null,
      ram_gb: Number(h.ram_gb) || null,
      arch: h.arch || null,
      python: h.python || null,
      down_mbps: Number(bw.download_mbps) || null,
      up_mbps: Number(bw.upload_mbps) || null,
      city: g.city || null, region: g.region || null, country: g.country || null,
      asn: g.asn || null,
      profile_updated: row.updated_at,
      last_seen: row.last_seen_at || null,
    };
  });
}

// ── who signed what, and what they said it does ────────────────────────────
async function signatures(subject = null) {
  const params = [];
  let where = `WHERE a.kind = 'source.review'`;
  if (subject) { params.push(subject); where += ' AND a.subject = $1'; }
  const r = await query(
    `SELECT a.subject, a.issuer, a.signature, a.created_at, a.body,
            p.name, p.role, p.public_key, p.is_active
       FROM attestations a
       LEFT JOIN principals p ON p.principal_id = a.issuer
       ${where}
      ORDER BY a.created_at DESC
      LIMIT 500`, params);
  return r.rows.map(row => ({
    subject: row.subject,
    issuer: row.issuer,
    signer_name: row.name || null,
    signer_role: row.role || null,
    signer_fingerprint: fp(row.public_key),
    signer_active: row.is_active !== false,
    verdict: (row.body && row.body.verdict) || null,
    // the plain-English description — the actual answer to "what does it do?"
    statement: (row.body && row.body.statement) || null,
    risk: (row.body && row.body.risk) || null,
    risk_score: (row.body && row.body.risk_score) ?? null,
    risk_level: (row.body && row.body.risk_level) || null,
    reviewer_name: (row.body && row.body.reviewer_name) || null,
    reviewer_system: (row.body && row.body.reviewer_system) || null,
    reviewed_at: (row.body && row.body.reviewed_at) || null,
    reviewed_date: (row.body && row.body.reviewed_date) || null,
    commands: (row.body && row.body.commands) || [],
    most_used_commands: (row.body && row.body.most_used_commands) || [],
    files: (row.body && row.body.files) || null,
    network: (row.body && row.body.network) || null,
    risks: (row.body && row.body.risks) || null,
    model: (row.body && row.body.model) || null,
    scanned_at: (row.body && row.body.scanned_at) || null,
    bytes: (row.body && row.body.bytes) || null,
    signature: row.signature,
    signed_at: row.created_at,
  }));
}

async function quorumFor(subject) {
  const sigs = await signatures(subject);

  // Two rules, both required to agree with lib/trust.js quorumFor — which is
  // what routes/run.js actually enforces. A display that disagrees with the
  // gate is worse than no display: the CLI says "runnable", the hub refuses.
  //
  // 1. LATEST verdict per issuer wins (signatures() returns DESC, so the first
  //    row seen for an issuer is its newest). Without this, reject-then-approve
  //    left both rows and the subject stayed blocked forever.
  // 2. Only ACTIVE VALIDATORS count. This copy previously counted every
  //    principal — a requester's stray verdict moved a number that the gate
  //    never looked at.
  const latest = new Map();
  for (const s of sigs) if (!latest.has(s.issuer)) latest.set(s.issuer, s);
  const rows = [...latest.values()]
    .filter(s => s.signer_role === 'validator' && s.signer_active !== false);

  const distinctSafe = new Set(rows.filter(s => s.verdict === 'safe').map(s => s.issuer));
  const objectors = new Set(rows.filter(s => s.verdict && s.verdict !== 'safe').map(s => s.issuer));
  const required = Number(process.env.BLNQ_SIGN_THRESHOLD || 2);
  return {
    approvals: distinctSafe.size,
    required,
    objections: [...objectors],
    runnable: distinctSafe.size >= required && objectors.size === 0,
    signers: [...distinctSafe],
  };
}

async function sourceMeta(subject) {
  const r = await query(
    `SELECT subject, language, name, summary, category, tags, code,
            length(code) AS bytes, run_count, first_seen_at, last_seen_at
       FROM script_catalog WHERE subject = $1`, [subject]);
  return r.rows[0] || null;
}

async function sources() {
  const r = await query(`
    SELECT subject, language, name, summary, category, tags,
           length(code) AS bytes, run_count, last_seen_at
      FROM script_catalog
     ORDER BY run_count DESC, last_seen_at DESC
     LIMIT 200`);
  return r.rows;
}

// ── endpoints ──────────────────────────────────────────────────────────────
router.get('/', asyncHandler(async (req, res) => {
  const principal = req.query.principal ? String(req.query.principal) : null;
  if (principal && !PRI.test(principal)) {
    throw new ApiError(400, 'principal must be hivv_<32 hex>');
  }

  const key = `inspect:list:${principal || 'all'}`;
  let data = cache.get(key);
  if (!data) {
    const [mach, exec, sigs, srcs] = await Promise.all([
      machines(),
      executions(principal),
      signatures(),
      sources(),
    ]);

    // index the signature and execution lists by subject
    const bySubject = new Map();
    const put = (subj, fn) => {
      if (!bySubject.has(subj)) bySubject.set(subj, { signatures: [], runs: [] });
      fn(bySubject.get(subj));
    };
    for (const s of sigs) put(s.subject, o => o.signatures.push(s));
    for (const e of exec) put(e.subject, o => o.runs.push(e));

    const srcBySubject = new Map(srcs.map(s => [s.subject, s]));

    // Machines, each with the sources that actually ran on them.
    const withWork = new Map();
    for (const e of exec) {
      if (!withWork.has(e.principal_id)) withWork.set(e.principal_id, []);
      withWork.get(e.principal_id).push(e);
    }
    const machineList = mach.map(m => {
      const ran = withWork.get(m.principal_id) || [];
      return {
        ...m,
        sources_run: ran.length,
        total_runs: ran.reduce((a, b) => a + b.runs, 0),
        cpu_ms: ran.reduce((a, b) => a + Number(b.cpu_ms || 0), 0),
      };
    });

    data = {
      machines: principal ? machineList.filter(m => m.principal_id === principal) : machineList,
      sources: [...bySubject.entries()].map(([subject, o]) => ({
        subject,
        code: srcBySubject.get(subject) || null,   // null ⇒ never declassified
        signatures: o.signatures,
        runs: o.runs,
        // a source with no public code still shows HOW MANY times it ran —
        // the count is public, the bytes are not
        public_code: srcBySubject.has(subject),
      })),
      totals: {
        machines: machineList.length,
        sources: bySubject.size,
        signatures: sigs.length,
        public_sources: srcs.length,
      },
      principal: principal || null,
      generated_at: new Date().toISOString(),
    };
    cache.set(key, data, TTL);
  }
  res.json({ data: data.principal ? { ...data, sources: data.sources } : data,
             generated_at: data.generated_at });
}));

router.get('/:subject', asyncHandler(async (req, res) => {
  const subject = String(req.params.subject || '').toLowerCase();
  if (!HEX64.test(subject)) throw new ApiError(400, 'subject must be 64-hex sha256');

  const [meta, sigs, exec, q] = await Promise.all([
    sourceMeta(subject), signatures(subject),
    // executions for this source, joined to the machine that ran it
    query(`SELECT cl.principal_id, cl.run_id, cl.cpu_ms, cl.duration_ms,
                  cl.exit_code, cl.status, cl.bytes_in, cl.bytes_out,
                  cl.created_at,
                  np.hardware, np.geo
             FROM compute_ledger cl
             LEFT JOIN node_profiles np ON np.principal_id = cl.principal_id
            WHERE cl.source_subject = $1
            ORDER BY cl.created_at DESC LIMIT 50`, [subject]),
    quorumFor(subject),
  ]);

  if (!meta && !sigs.length && !exec.rows.length) {
    throw new ApiError(404, 'unknown source');
  }

  res.json({
    data: {
      subject,
      // code is present only if this source was ever made public
      source: meta ? {
        language: meta.language, name: meta.name, summary: meta.summary,
        category: meta.category, tags: String(meta.tags || '').split(/\s+/).filter(Boolean),
        code: meta.code, bytes: Number(meta.bytes),
        run_count: Number(meta.run_count),
        first_seen: meta.first_seen_at, last_seen: meta.last_seen_at,
        public_code: true,
      } : { public_code: false, code: null,
            note: 'this source ran on the network but was never declassified — '
                + 'the execution count is public, the bytes are not' },
      quorum: q,
      signatures: sigs,
      executions: exec.rows.map(r => ({
        run_id: r.run_id,
        principal_id: r.principal_id,
        machine: {
          gpu: (r.hardware && r.hardware.gpu && r.hardware.gpu.name) || null,
          cpus: r.hardware ? Number(r.hardware.cpus) : null,
          ram_gb: r.hardware ? Number(r.hardware.ram_gb) : null,
          city: (r.geo && r.geo.city) || null,
          country: (r.geo && r.geo.country) || null,
        },
        cpu_ms: Number(r.cpu_ms) || 0,
        duration_ms: Number(r.duration_ms) || 0,
        exit_code: r.exit_code,
        status: r.status,
        bytes_in: Number(r.bytes_in) || 0,
        bytes_out: Number(r.bytes_out) || 0,
        at: r.created_at,
      })),
      verify: {
        algorithm: 'sha256',
        expected: subject,
        hint: 'sha256(source.code) must equal subject — verify in your own browser',
      },
    },
  });
}));

module.exports = router;
