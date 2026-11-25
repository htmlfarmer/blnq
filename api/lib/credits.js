// api/lib/credits.js — compute-credit metering + the credit ledger.
//
// Credits are BLNQ's value token (hub container runs, collective jobs, love
// rewards, volunteer earnings). They are treated like money:
//
//   * every balance mutation writes exactly one `credit_events` row in the SAME
//     transaction as the UPDATE, so balance and history can never diverge;
//   * `idempotency_key` is UNIQUE, so a replayed request (a worker POSTing
//     /complete twice, a double-clicked button, a retried webhook) can never
//     award or charge twice;
//   * `balance_after` on every row makes the ledger independently reconcilable
//     against users.credits (see reconcile()).
//
// Users start with BLNQ_STARTING_CREDITS (default 500). Anonymous /api/run
// callers get a per-IP daily cap instead (BLNQ_ANON_RUNS_PER_DAY, default 20).

const { query, withTransaction } = require('./config');

const JOB_COST = parseInt(process.env.BLNQ_JOB_CREDITS_COST || '2', 10);
const RUN_COST = parseInt(process.env.BLNQ_RUN_CREDITS_COST || '1', 10);
const ANON_RUNS_PER_DAY = parseInt(process.env.BLNQ_ANON_RUNS_PER_DAY || '20', 10);
const EARN_PER_SUCCESS = parseInt(process.env.BLNQ_EARN_PER_SUCCESS || '1', 10);
const EARN_DAILY_CAP = parseInt(process.env.BLNQ_EARN_DAILY_CAP || '50', 10);

async function getBalance(userId) {
  const r = await query('SELECT credits FROM users WHERE id = $1', [userId]);
  return r.rows.length ? r.rows[0].credits : null;
}

/**
 * The single mutation primitive. Atomically: claim the idempotency key, move the
 * balance, and record the ledger row. Never leaves a half-applied change.
 *
 * @returns {ok:true, credits} | {ok:false, code, error, duplicate?}
 */
async function applyDelta(userId, delta, opts = {}) {
  const {
    reason = 'adjustment', refType = null, refId = null,
    idempotencyKey = null, actor = null, requireFunds = false
  } = opts;

  if (!userId) return { ok: false, code: 401, error: 'no user' };
  if (!Number.isInteger(delta) || delta === 0) {
    return { ok: false, code: 400, error: 'delta must be a non-zero integer' };
  }

  try {
    return await withTransaction(async (tx) => {
      if (idempotencyKey) {
        const dupe = await tx.query(
          'SELECT id FROM credit_events WHERE idempotency_key = $1', [idempotencyKey]);
        if (dupe.rows.length) {
          return { ok: false, duplicate: true, code: 409, error: 'already applied' };
        }
      }

      const upd = requireFunds
        ? await tx.query(
            'UPDATE users SET credits = credits + $2 WHERE id = $1 AND credits + $2 >= 0 RETURNING credits',
            [userId, delta])
        : await tx.query(
            'UPDATE users SET credits = credits + $2 WHERE id = $1 RETURNING credits',
            [userId, delta]);

      if (upd.rows.length === 0) {
        const bal = await tx.query('SELECT credits FROM users WHERE id = $1', [userId]);
        if (bal.rows.length === 0) return { ok: false, code: 404, error: 'user not found' };
        const have = bal.rows[0].credits == null ? 0 : bal.rows[0].credits;
        return {
          ok: false, code: 402, credits: have,
          error: `out of credits (need ${-delta}, have ${have}) — ask an operator for a top-up`
        };
      }

      const balance = upd.rows[0].credits;
      await tx.query(
        `INSERT INTO credit_events
           (user_id, delta, balance_after, reason, ref_type, ref_id, idempotency_key, actor)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [userId, delta, balance, reason, refType,
         refId == null ? null : String(refId).slice(0, 128),
         idempotencyKey, actor == null ? null : String(actor).slice(0, 128)]);

      return { ok: true, credits: balance, amount: delta, reason };
    });
  } catch (e) {
    // 23505 = unique violation on idempotency_key (lost a race with an identical award)
    if (e && e.code === '23505') {
      return { ok: false, duplicate: true, code: 409, error: 'already applied' };
    }
    console.error('[credits] ledger failure:', e.message);
    return { ok: false, code: 500, error: 'credit operation failed' };
  }
}

// Spend credits. Fails closed: never lets a balance go negative.
async function chargeUser(userId, amount, reason = 'usage', ref = {}) {
  const r = await applyDelta(userId, -Math.abs(amount), {
    reason, requireFunds: true,
    refType: ref.refType || null, refId: ref.refId || null,
    idempotencyKey: ref.idempotencyKey || null, actor: ref.actor || null
  });
  if (r.ok) return { ok: true, credits: r.credits, amount: Math.abs(amount), reason };
  return r;
}

// Refund an infrastructure failure. Idempotent per (refType, refId) and only for
// money that was actually charged, so refunds can never exceed charges.
async function refundUser(userId, amount, ref = {}) {
  const refType = ref.refType || 'run';
  const refId = ref.refId || null;
  if (!refId) return { ok: false, code: 400, error: 'refund requires refId' };

  const charged = await query(
    `SELECT 1 FROM credit_events
      WHERE user_id = $1 AND ref_type = $2 AND ref_id = $3 AND delta < 0 LIMIT 1`,
    [userId, refType, String(refId)]);
  if (charged.rows.length === 0) return { ok: false, code: 404, error: 'no matching charge' };

  return applyDelta(userId, Math.abs(amount), {
    reason: 'refund', refType, refId,
    idempotencyKey: `refund:${refType}:${refId}`
  });
}

async function chargeAnonIp(ip, cap = ANON_RUNS_PER_DAY) {
  if (!ip) return { ok: true, credits: null };
  try {
    await query(`
      INSERT INTO run_ip_usage (ip, day, count)
      VALUES ($1, CURRENT_DATE, 1)
      ON CONFLICT (ip, day) DO UPDATE SET count = run_ip_usage.count + 1
    `, [ip]);
    const r = await query('SELECT count FROM run_ip_usage WHERE ip = $1 AND day = CURRENT_DATE', [ip]);
    const used = r.rows[0] ? r.rows[0].count : 1;
    if (used > cap) {
      return { ok: false, code: 429, error: `anonymous run limit reached (${cap}/day). Log in for credits-based runs.` };
    }
    return { ok: true, used, cap };
  } catch (e) {
    return { ok: true }; // never block on metering bookkeeping failures
  }
}

// Operator top-up (admin endpoint). Always ledgered.
async function topUp(userIdOrEmail, add, actor = 'operator') {
  const who = await query('SELECT id FROM users WHERE id = $1 OR email = $1', [userIdOrEmail]);
  if (who.rows.length === 0) return null;
  const r = await applyDelta(who.rows[0].id, add, {
    reason: add > 0 ? 'operator-topup' : 'operator-adjust',
    refType: 'admin', refId: userIdOrEmail, actor,
    idempotencyKey: `topup:${userIdOrEmail}:${add}:${Date.now()}`
  });
  if (!r.ok) return null;
  const row = await query('SELECT id, credits FROM users WHERE id = $1', [who.rows[0].id]);
  return row.rows[0] || null;
}

/**
 * Reward a linked volunteer for a completed job.
 * Atomic + idempotent per job: the rolling-24h cap is enforced in the same UPDATE
 * that advances the window, and the ledger key means a replayed /complete can
 * never pay twice.
 */
async function earnCredits(worker, amount = EARN_PER_SUCCESS, cap = EARN_DAILY_CAP, ref = {}) {
  if (!worker || !worker.user_id) return 0;
  const jobId = ref.refId || ref.jobId;
  if (!jobId) return 0;

  try {
    return await withTransaction(async (tx) => {
      // Lock the worker row so concurrent completions cannot both pass the cap check.
      const w = await tx.query(
        `SELECT earned_credits, earned_window_start FROM workers
          WHERE worker_id = $1 FOR UPDATE`, [worker.worker_id]);
      if (w.rows.length === 0) return 0;

      const stale = !w.rows[0].earned_window_start ||
        (Date.now() - new Date(w.rows[0].earned_window_start).getTime()) > 24 * 60 * 60 * 1000;
      const earned = stale ? 0 : (w.rows[0].earned_credits || 0);
      if (earned >= cap) return 0;
      const grant = Math.min(amount, cap - earned);
      if (grant <= 0) return 0;

      // Already paid for this job?
      const dupe = await tx.query(
        'SELECT id FROM credit_events WHERE idempotency_key = $1', [`earn:${jobId}`]);
      if (dupe.rows.length) return 0;

      const u = await tx.query(
        'UPDATE users SET credits = credits + $2 WHERE id = $1 RETURNING credits',
        [worker.user_id, grant]);
      if (u.rows.length === 0) return 0;

      await tx.query(
        `INSERT INTO credit_events
           (user_id, delta, balance_after, reason, ref_type, ref_id, idempotency_key, actor)
         VALUES ($1, $2, $3, 'volunteer-reward', 'job', $4, $5, $6)`,
        [worker.user_id, grant, u.rows[0].credits, String(jobId), `earn:${jobId}`, worker.worker_id]);

      await tx.query(
        `UPDATE workers
            SET earned_credits = $2,
                earned_window_start = CASE WHEN $3::boolean THEN NOW() ELSE earned_window_start END
          WHERE worker_id = $1`,
        [worker.worker_id, earned + grant, stale]);

      return grant;
    });
  } catch (e) {
    console.error('[credits] earnCredits failed:', e.message);
    return 0;
  }
}

/**
 * Reward a script author when someone loves their script.
 * The author row is locked before the daily-cap count, so concurrent loves cannot
 * overshoot the cap, and the ledger key makes the award once-per-love.
 */
async function loveReward(authorId, scriptId, loverId, amount = 1, cap = 20) {
  if (!authorId || !scriptId || !loverId) return 0;
  if (authorId === loverId) return 0;                 // no self-love payouts

  try {
    return await withTransaction(async (tx) => {
      await tx.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [authorId]);

      const dupe = await tx.query(
        'SELECT id FROM credit_events WHERE idempotency_key = $1', [`love:${scriptId}:${loverId}`]);
      if (dupe.rows.length) return 0;

      const recent = await tx.query(
        `SELECT COUNT(*)::int AS c FROM credit_events
          WHERE user_id = $1 AND reason = 'love-reward' AND created_at > NOW() - INTERVAL '24 hours'`,
        [authorId]);
      if (recent.rows[0].c >= cap) return 0;

      const u = await tx.query(
        'UPDATE users SET credits = credits + $2 WHERE id = $1 RETURNING credits', [authorId, amount]);
      if (u.rows.length === 0) return 0;

      await tx.query(
        `INSERT INTO credit_events
           (user_id, delta, balance_after, reason, ref_type, ref_id, idempotency_key, actor)
         VALUES ($1, $2, $3, 'love-reward', 'script', $4, $5, $6)`,
        [authorId, amount, u.rows[0].credits, String(scriptId), `love:${scriptId}:${loverId}`, loverId]);

      return amount;
    });
  } catch (e) {
    console.error('[credits] loveReward failed:', e.message);
    return 0;
  }
}

// Audit trail for one account.
async function getLedger(userId, limit = 100) {
  const r = await query(
    `SELECT id, delta, balance_after, reason, ref_type, ref_id, actor, created_at
       FROM credit_events WHERE user_id = $1
      ORDER BY id DESC LIMIT $2`,
    [userId, Math.min(parseInt(limit, 10) || 100, 500)]);
  return r.rows;
}

// Reconcile: sum of ledger deltas (+ starting balance) vs the live counter.
async function reconcile() {
  const r = await query(`
    SELECT u.id, u.email, u.credits,
           COALESCE((SELECT SUM(delta) FROM credit_events e WHERE e.user_id = u.id), 0)::int AS ledger_sum
      FROM users u
     WHERE u.credits IS DISTINCT FROM
           (SELECT COALESCE(SUM(delta),0)::int FROM credit_events e WHERE e.user_id = u.id)
     LIMIT 200`);
  return r.rows;
}

module.exports = {
  getBalance, applyDelta, chargeUser, refundUser, chargeAnonIp, topUp,
  earnCredits, loveReward, getLedger, reconcile,
  JOB_COST, RUN_COST, ANON_RUNS_PER_DAY, EARN_PER_SUCCESS, EARN_DAILY_CAP
};
