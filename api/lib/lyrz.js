// api/lib/lyrz.js — BLNQ → LYRz settlement bridge.
//
// BLNQ meters real volunteer compute (CPU-ms, wall-clock) into its own
// compute_ledger. That ledger is denominated in LYRz, but until now it was
// purely local: the amount accrued, and nothing was ever pushed to
// lyrz.org. See public_html/docs/TRUST-PLAN.md — "Settlement push to
// lyrz.org (ledger accumulates; nothing pushes yet)."
//
// This module closes that loop.
//
// Design notes
// ------------
// * Idempotent. Settlement is driven by the ledger's own `idempotency_key`
//   ('lyrz:<run_id>'), which is UNIQUE in the database, so a redelivered
//   run.record can never pay twice. The same key is sent to LYRz, which
//   records it — so a retry after a network failure is safe on both sides.
// * Queued, not dropped. If LYRz is unreachable the batch is parked in
//   lyrz_settlement_queue and retried later. Work is never silently lost.
// * Nothing is paid without a real LYRz identity. A principal must have
//   claimed a global_user_id (via /api/v1/global/register) before any
//   settlement happens for them.

const { query } = require('./config');

const LYRZ_API = (process.env.LYRZ_API_URL || 'https://lyrz.org/api/v1').replace(/\/+$/, '');
const LYRZ_SITE_ID = process.env.LYRZ_SITE_ID || 'blnq.org';
const LYRZ_API_KEY = process.env.LYRZ_API_KEY || '';

// How many ledger rows to settle per pass.
const BATCH_SIZE = parseInt(process.env.LYRZ_SETTLE_BATCH || '50', 10);
// How often the settler runs.
const INTERVAL_MS = parseInt(process.env.LYRZ_SETTLE_INTERVAL_MS || String(5 * 60 * 1000), 10);

let timer = null;
let running = false;

// ── queue ───────────────────────────────────────────────────────────────────
// Parked settlements. A row here means "this principal's work is real and
// earned, but LYRz has not confirmed it yet".
async function ensureQueueTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS lyrz_settlement_queue (
      queue_id       BIGSERIAL PRIMARY KEY,
      idempotency_key VARCHAR(191) NOT NULL UNIQUE,
      run_id         VARCHAR(191),
      principal_id   VARCHAR(191) NOT NULL,
      global_user_id VARCHAR(64),
      lyrz_delta     NUMERIC(18,6) NOT NULL DEFAULT 0,
      status         VARCHAR(20) NOT NULL DEFAULT 'pending',
      attempts       INTEGER NOT NULL DEFAULT 0,
      last_error     TEXT,
      created_at     TIMESTAMPTZ DEFAULT NOW(),
      updated_at     TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await query(
    `CREATE INDEX IF NOT EXISTS idx_lyrz_queue_status ON lyrz_settlement_queue(status, updated_at)`
  );
  await query(
    `CREATE INDEX IF NOT EXISTS idx_lyrz_queue_principal ON lyrz_settlement_queue(principal_id)`
  );
}

// ── LYRz client ─────────────────────────────────────────────────────────────
async function lyrzFetch(path, options = {}) {
  if (!LYRZ_API_KEY) {
    throw new Error('LYRZ_API_KEY is not configured');
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(`${LYRZ_API}${path}`, {
      ...options,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${LYRZ_API_KEY}`,
        ...(options.headers || {}),
      },
    });
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
    if (!res.ok) {
      const msg = body?.error?.message || `HTTP ${res.status}`;
      throw new Error(msg);
    }
    return body?.data || body;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Look up a principal's LYRz global_user_id.
 * Principals register with LYRz to be paid; the mapping is stored locally so
 * settlement does not need a lookup on the hot path.
 */
async function resolveGlobalUserId(principalId) {
  const [row] = (
    await query(
      `SELECT global_user_id FROM lyrz_settlement_queue
        WHERE principal_id = $1 AND global_user_id IS NOT NULL
        LIMIT 1`,
      [principalId]
    )
  ).rows;
  if (row?.global_user_id) return row.global_user_id;

  // A principal may be linked directly, or belong to a user who is.
  const [principal] = (
    await query(
      `SELECT lyrz_global_user_id FROM principals
        WHERE principal_id = $1 AND lyrz_global_user_id IS NOT NULL
        LIMIT 1`,
      [principalId]
    )
  ).rows;
  if (principal?.lyrz_global_user_id) return principal.lyrz_global_user_id;

  const [user] = (
    await query(
      `SELECT lyrz_global_user_id FROM users
        WHERE id = $1 AND lyrz_global_user_id IS NOT NULL
        LIMIT 1`,
      [principalId]
    )
  ).rows;
  return user?.lyrz_global_user_id || null;
}

/**
 * Park a settlement for later. Safe to call repeatedly — the idempotency
 * key makes it a no-op if the row already exists.
 */
async function enqueueSettlement({ idempotencyKey, runId, principalId, globalUserId, lyrzDelta }) {
  await ensureQueueTable();
  await query(
    `INSERT INTO lyrz_settlement_queue
       (idempotency_key, run_id, principal_id, global_user_id, lyrz_delta, status)
     VALUES ($1,$2,$3,$4,$5,'pending')
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [idempotencyKey, runId, principalId, globalUserId || null, lyrzDelta]
  );
}

/**
 * Settle one batch of queued work.
 * Returns a summary. Never throws — a settlement failure must not take the
 * hub down.
 */
async function settleBatch(limit = BATCH_SIZE) {
  if (running) return { skipped: true, reason: 'already running' };
  running = true;

  const summary = { settled: 0, queued: 0, skipped: 0, failed: 0, errors: [] };

  try {
    await ensureQueueTable();

    const { rows: pending } = await query(
      `SELECT * FROM lyrz_settlement_queue
        WHERE status = 'pending'
        ORDER BY created_at ASC
        LIMIT $1`,
      [limit]
    );

    if (!pending.length) return summary;

    // Group by principal so one LYRz call can carry a principal's whole
    // batch — fewer round trips, and the karma lands as one event.
    const byPrincipal = new Map();
    for (const row of pending) {
      if (!row.global_user_id) {
        summary.skipped++;
        continue;
      }
      if (!byPrincipal.has(row.principal_id)) {
        byPrincipal.set(row.principal_id, {
          principalId: row.principal_id,
          globalUserId: row.global_user_id,
          delta: 0,
          rows: [],
        });
      }
      const group = byPrincipal.get(row.principal_id);
      group.delta += Number(row.lyrz_delta || 0);
      group.rows.push(row);
    }

    for (const group of byPrincipal.values()) {
      if (group.delta <= 0) {
        // Nothing worth paying — mark done so it stops churning.
        await query(
          `UPDATE lyrz_settlement_queue SET status = 'settled', updated_at = NOW()
            WHERE queue_id = ANY($1::bigint[])`,
          [group.rows.map(r => r.queue_id)]
        );
        summary.skipped += group.rows.length;
        continue;
      }

      try {
        await lyrzFetch('/karma/sync', {
          method: 'POST',
          body: JSON.stringify({
            site_id: LYRZ_SITE_ID,
            karma_delta: group.delta,
            user_id: group.globalUserId,
            reference_ids: group.rows.map(r => r.run_id).filter(Boolean),
          }),
        });

        await query(
          `UPDATE lyrz_settlement_queue SET status = 'settled', updated_at = NOW()
            WHERE queue_id = ANY($1::bigint[])`,
          [group.rows.map(r => r.queue_id)]
        );
        summary.settled += group.rows.length;
      } catch (err) {
        const message = String(err?.message || err);
        summary.failed += group.rows.length;
        summary.errors.push(message);

        // Park it for a retry rather than dropping the work.
        await query(
          `UPDATE lyrz_settlement_queue
              SET status = 'pending',
                  attempts = attempts + 1,
                  last_error = $2,
                  updated_at = NOW()
            WHERE queue_id = ANY($1::bigint[])`,
          [group.rows.map(r => r.queue_id), message.slice(0, 500)]
        );
      }
    }
  } catch (err) {
    summary.errors.push(String(err?.message || err));
  } finally {
    running = false;
  }

  return summary;
}

/**
 * Record that a run happened and should be paid.
 * Called from the attestation path once a run is accepted.
 */
async function recordRunSettlement({ runId, principalId, globalUserId, lyrzDelta }) {
  const idempotencyKey = `lyrz:${runId}`;
  await enqueueSettlement({
    idempotencyKey,
    runId,
    principalId,
    globalUserId,
    lyrzDelta,
  });
}

/** Start the background settler. */
function startSettlementLoop() {
  if (timer) return;
  if (!LYRZ_API_KEY) {
    console.warn('[lyrz] settlement disabled: LYRZ_API_KEY is not configured');
    return;
  }
  const tick = () => {
    settleBatch()
      .then(s => {
        if (s.settled || s.failed) {
          console.log(
            `[lyrz] settlement: settled=${s.settled} failed=${s.failed} skipped=${s.skipped}` +
            (s.errors.length ? ` errors=${s.errors.slice(0, 2).join(' | ')}` : '')
          );
        }
      })
      .catch(e => console.error('[lyrz] settlement loop error:', e.message));
  };
  timer = setInterval(tick, INTERVAL_MS);
  timer.unref();
  tick();
  console.log(`[lyrz] settlement loop started (every ${INTERVAL_MS}ms) → ${LYRZ_API}`);
}

function stopSettlementLoop() {
  if (timer) { clearInterval(timer); timer = null; }
}

module.exports = {
  ensureQueueTable,
  enqueueSettlement,
  recordRunSettlement,
  resolveGlobalUserId,
  settleBatch,
  startSettlementLoop,
  stopSettlementLoop,
  lyrzFetch,
  config: { LYRZ_API, LYRZ_SITE_ID, enabled: !!LYRZ_API_KEY },
};
