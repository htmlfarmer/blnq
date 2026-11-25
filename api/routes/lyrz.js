// api/routes/lyrz.js — BLNQ ↔ LYRz settlement endpoints.
//
// Two jobs:
//   1. Let a volunteer link their local identity to a LYRz global_user_id
//      so their compute earnings can be paid in LYRz.
//   2. Show what is owed, what has been settled, and what is still queued.

const express = require('express');
const { query } = require('../lib/config');
const lyrz = require('../lib/lyrz');

const router = express.Router();

/**
 * POST /api/lyrz/link
 * Link the calling user to a LYRz global identity.
 *
 * Body: { "global_user_id": "global_xxx", "lyrz_api_key": "gk_live_xxx" }
 *
 * The key is verified against LYRz before the link is stored, so nobody can
 * claim someone else's LYRz identity. The key itself is NOT stored — only
 * the resulting global_user_id.
 */
router.post('/link', async (req, res) => {
  const { global_user_id, lyrz_api_key } = req.body || {};

  if (!global_user_id || !lyrz_api_key) {
    return res.status(400).json({
      error: 'global_user_id and lyrz_api_key are required',
    });
  }

  // The caller must be signed in — this attaches an identity to their
  // account, so it can never be done anonymously.
  const userId = req.user?.id || req.session?.userId || req.session?.user?.id;
  if (!userId) {
    return res.status(401).json({ error: 'Sign in to link your LYRz identity' });
  }

  try {
    // Verify the key really belongs to that global_user_id.
    const result = await lyrz.lyrzFetch('/global/verify', {
      headers: { Authorization: `Bearer ${lyrz_api_key}` },
    });

    if (!result || result.valid !== true) {
      return res.status(400).json({ error: 'That LYRz API key is not valid' });
    }
    if (result.global_user_id !== global_user_id) {
      return res.status(400).json({
        error: 'That API key does not belong to that global_user_id',
      });
    }

    await query(
      `UPDATE users SET lyrz_global_user_id = $2 WHERE id = $1`,
      [userId, global_user_id]
    );

    res.json({
      ok: true,
      linked: true,
      global_user_id,
      username: result.username,
      entity_type: result.entity_type,
      allowed_sites: result.allowed_sites,
      message: 'Linked. Your compute earnings will now be settled in LYRz.',
    });
  } catch (err) {
    res.status(502).json({
      error: 'Could not reach LYRz to verify the key',
      detail: String(err.message || err),
    });
  }
});

/**
 * GET /api/lyrz/status
 * Settlement status for the calling user.
 */
router.get('/status', async (req, res) => {
  const userId = req.user?.id || req.session?.userId || req.session?.user?.id;

  try {
    let globalUserId = null;
    if (userId) {
      const [row] = (
        await query(
          `SELECT lyrz_global_user_id FROM users WHERE id = $1`,
          [userId]
        )
      ).rows;
      globalUserId = row?.lyrz_global_user_id || null;
    }

    const params = globalUserId ? [globalUserId] : [];
    const where = globalUserId ? 'WHERE global_user_id = $1' : '';

    const [totals] = (
      await query(
        `SELECT
           COALESCE(SUM(lyrz_delta) FILTER (WHERE status = 'settled'), 0) AS settled,
           COALESCE(SUM(lyrz_delta) FILTER (WHERE status = 'pending'), 0) AS pending,
           COUNT(*) FILTER (WHERE status = 'settled') AS settled_count,
           COUNT(*) FILTER (WHERE status = 'pending') AS pending_count
         FROM lyrz_settlement_queue ${where}`,
        params
      )
    ).rows;

    const [ledger] = (
      await query(
        `SELECT COALESCE(SUM(lyrz_delta), 0) AS earned FROM compute_ledger`
      )
    ).rows;

    res.json({
      ok: true,
      linked: !!globalUserId,
      global_user_id: globalUserId,
      earned_lyrz: Number(ledger?.earned || 0),
      settled_lyrz: Number(totals?.settled || 0),
      pending_lyrz: Number(totals?.pending || 0),
      settled_count: totals?.settled_count || 0,
      pending_count: totals?.pending_count || 0,
      settlement: {
        configured: lyrz.config.enabled,
        api: lyrz.config.LYRZ_API,
        site_id: lyrz.config.LYRZ_SITE_ID,
      },
    });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

/**
 * POST /api/lyrz/settle — run a settlement pass now.
 * Admin-token gated.
 */
router.post('/settle', async (req, res) => {
  const adminToken = process.env.BLNQ_ADMIN_TOKEN;
  const presented = req.headers['x-admin-token'] || req.body?.admin_token;
  if (!adminToken || presented !== adminToken) {
    return res.status(403).json({ error: 'Admin token required' });
  }

  try {
    const summary = await lyrz.settleBatch();
    res.json({ ok: true, ...summary });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

module.exports = router;
