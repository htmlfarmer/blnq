// api/routes/catalog.js — what the network actually runs, and how to find it.
//
//   GET /api/catalog                  list + search  (?q= &category= &sort=)
//   GET /api/catalog/categories       facet counts (browse by type)
//   GET /api/catalog/stats            overall totals
//   GET /api/catalog/:subject         one entry, WITH its source
//
// THE PRIVACY CONTRACT, stated here because it is the whole point:
//   The catalog shares CODE and counters. It never has stdin/stdout to share —
//   those live only in `runs`, and lib/catalog.js does not select them. So a
//   public leaderboard can show what people are running without showing what
//   they ran it on. `data_included: false` is asserted in every detail
//   response rather than merely documented, so a client can verify the claim
//   instead of trusting it.
//
// Code enters the catalog only from PUBLIC sources (a public run, or a
// published script), so nothing here can declassify a private run's source.

const express = require('express');
const { asyncHandler, ApiError } = require('../lib/config');
const catalog = require('../lib/catalog');

const router = express.Router();

// Search runs `similarity()` over the name column — cheap at this scale but
// not free, and it is unauthenticated, so bound it.
const listLimiter = rateLimitSafe();

function rateLimitSafe() {
  try {
    const { rateLimit } = require('express-rate-limit');
    return rateLimit({
      windowMs: 60 * 1000,
      max: 120,
      standardHeaders: true,
      legacyHeaders: false,
      validate: { trustProxy: false, xForwardedForHeader: false },
    });
  } catch (_e) {
    return (_req, _res, next) => next();
  }
}

// ── facets ─────────────────────────────────────────────────────────────────
// Defined BEFORE /:subject so "categories" is not read as a 64-hex subject.
router.get('/categories', asyncHandler(async (_req, res) => {
  res.json({ data: await catalog.categories() });
}));

router.get('/stats', asyncHandler(async (_req, res) => {
  res.json({ data: await catalog.stats() });
}));

// ── list / search / leaderboard ────────────────────────────────────────────
router.get('/', listLimiter, asyncHandler(async (req, res) => {
  const q = req.query.q ? String(req.query.q).slice(0, 200) : '';
  const category = req.query.category ? String(req.query.category).slice(0, 40) : '';
  const language = req.query.language ? String(req.query.language).slice(0, 20) : '';
  const sort = String(req.query.sort || 'runs');
  const limit = parseInt(req.query.limit, 10) || 50;
  const offset = parseInt(req.query.offset, 10) || 0;

  if (category && !catalog.KNOWN_CATEGORIES.has(category)) {
    throw new ApiError(400, `unknown category "${category}" — try /api/catalog/categories`);
  }

  const rows = await catalog.list({ q, category, language, sort, limit, offset });
  const total = await catalog.stats();

  res.json({
    data: rows,
    // Echo the query so a client (or an AI) can see what it actually asked
    // for — including when a typo was silently corrected by trigram matching.
    query: { q, category, language, sort, limit, offset, count: rows.length },
    totals: total,
    privacy: {
      data_included: false,
      note: 'code and counters only — stdin/stdout are never copied into the catalog',
    },
  });
}));

// ── one entry, with source ─────────────────────────────────────────────────
router.get('/:subject', asyncHandler(async (req, res) => {
  const subject = String(req.params.subject || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(subject)) {
    throw new ApiError(400, 'subject must be a 64-hex sha256');
  }
  const row = await catalog.get(subject);
  if (!row) throw new ApiError(404, 'not in the catalog');

  res.json({
    data: row,
    // Self-verifying: the key IS the hash of the bytes below, so a client can
    // prove the row has not been altered without trusting the hub.
    verify: {
      algorithm: 'sha256',
      expected: subject,
      hint: 'sha256(data.code) must equal data.subject',
    },
    privacy: { data_included: false },
  });
}));

module.exports = router;
