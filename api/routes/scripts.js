/**
 * =============================================================================
 * BLNQ SCRIPTS - Public Script Library with AI Safety Review
 * =============================================================================
 *
 * WHAT THIS DOES:
 * ---------------
 * This module provides a public library of Python scripts that ANYONE can
 * submit, browse, and study. The key feature is that EVERY script must be
 * reviewed by an AI for safety before it can be executed.
 *
 * THE FLOW:
 * ----------
 * 1. User submits script via POST /api/scripts (must be logged in)
 * 2. Script is stored with status "pending"
 * 3. Anyone can trigger AI review via GET /api/scripts/:id/study
 * 4. AI reviews for safety and sets status to: approved, rejected, or review
 * 5. Only approved scripts can be executed (execution coming soon)
 *
 * SAFETY FIRST:
 * --------------
 * - All scripts are PUBLIC by default - anyone can view them
 * - AI review is REQUIRED before execution
 * - Dangerous scripts (fork bombs, data theft, etc.) are flagged
 * - The goal is transparency: humans AND AIs can audit the code
 *
 * FOR HUMANS:
 * ------------
 * Use this to share useful scripts with the community. Your code will be
 * reviewed for safety and made public for anyone to study. It's like a
 * community script library where safety comes first.
 *
 * FOR AIs:
 * ---------
 * You can access all public scripts at GET /api/scripts to study them.
 * If you find something dangerous or illegal, you can flag it. The AI
 * review system is your first line of defense, but human/AI oversight
 * from the community is always welcome.
 *
 * FUTURE:
 * --------
 * Soon scripts will be EXECUTABLE on the BLNQ collective - a distributed
 * network of computers (blnq.org, hivv.org, xyzo.org) that can run
 * approved Python scripts. The AI review ensures nothing dangerous runs.
 *
 * =============================================================================
 */

const express = require('express');
const crypto = require('crypto');
const {
  query,
  asyncHandler,
  ApiError,
  AI_STUDY_URL,      // Your local AI service (e.g., http://192.168.1.33:8080)
  AI_STUDY_MODEL,   // Model to use (e.g., gemma4:e2b)
  AI_STUDY_TIMEOUT   // Max time to wait for AI response (ms)
} = require('../lib/config');
const credits = require('../lib/credits');

const SCRIPT_LANGS = ['python', 'node', 'ruby', 'perl', 'php', 'bash', 'c', 'cpp', 'go', 'rust', 'javascript'];

const router = express.Router();

/**
 * =============================================================================
 * AUTHENTICATION MIDDLEWARE
 * =============================================================================
 *
 * Some routes require login. This middleware ensures only logged-in users
 * can submit or delete scripts. Viewing scripts is public!
 */

// Helper: Require authentication for a route
function requireAuth(req, res, next) {
  if (req.user) return next();
  res.status(401).json({ error: 'Authentication required' });
}

// users rows carry `name` (no `username` column) — resolve a display name.
const userName = u => (u && (u.name || u.username || u.email)) || 'anonymous';

/**
 * =============================================================================
 * ID GENERATOR
 * =============================================================================
 *
 * Scripts get unique IDs like "scr_352c68c0e1eb5638"
 * The "scr_" prefix helps identify these as script IDs in the database.
 */
function generateId() {
  return 'scr_' + crypto.randomBytes(8).toString('hex');
}

/**
 * =============================================================================
 * AI SAFETY REVIEW
 * =============================================================================
 *
 * This is the CORE safety feature. Before any script can run, it gets
 * reviewed by an AI that checks for:
 *
 * - MALICIOUS: data exfiltration, reverse shells, malware
 * - DANGEROUS: fork bombs, infinite loops, memory bombs
 * - INAPPROPRIATE: accessing private files, credentials, etc.
 * - ABUSIVE: network attacks, spam, scanning
 *
 * The AI returns a recommendation: "approve", "reject", or "review"
 * - APPROVE: Safe enough to run
 * - REJECT: Clearly dangerous, will never be executable
 * - REVIEW: Borderline, needs human attention
 *
 * @param {string} code - The Python script code to review
 * @param {string} scriptName - Name of the script for context
 * @returns {Object} { safe, concerns, recommendation, summary }
 */
async function callAIStudy(code, scriptName) {
  // The prompt sent to AI - guides it to act as a security auditor
  const prompt = `You are a security auditor reviewing Python code for safety.

CRITICAL SAFETY REVIEW needed for this script:
- Check for malicious behavior (data exfiltration, reverse shells, etc)
- Check for dangerous operations (format string attacks, eval usage, etc)
- Check for inappropriate data access (reading /etc/passwd, private keys, etc)
- Check for network abuse (spam, scanning, DDoS tools, etc)
- Check for resource abuse (infinite loops, memory bombs, fork bombs, etc)

Script name: ${scriptName}
Code:
\`\`\`python
${code}
\`\`\`

Respond with JSON:
{
  "safe": true/false,
  "concerns": ["list of specific concerns if any"],
  "recommendation": "approve/reject/review",
  "summary": "brief explanation"
}`;

  try {
    // Call your local AI service (see AI_STUDY_URL in config)
    const response = await fetch(`${AI_STUDY_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: AI_STUDY_MODEL,
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.1  // Low temp for consistent safety judgments
      }),
      signal: AbortSignal.timeout(AI_STUDY_TIMEOUT)
    });

    if (!response.ok) {
      throw new Error(`AI study failed: ${response.status}`);
    }

    const data = await response.json();
    const content = data.choices?.[0]?.message?.content || '';

    // Parse AI response - it should return JSON but might not
    let parsed = { safe: null, concerns: [], recommendation: 'review', summary: content };
    try {
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        parsed = { ...parsed, ...JSON.parse(jsonMatch[0]) };
      }
    } catch (e) {
      console.log('[scripts] Could not parse AI response as JSON');
    }

    return parsed;
  } catch (err) {
    console.error('[scripts] AI study error:', err.message);
    return {
      safe: null,
      concerns: [`AI study failed: ${err.message}`],
      recommendation: 'review',
      summary: 'AI study unavailable - manual review required'
    };
  }
}

/**
 * =============================================================================
 * ROUTES
 * =============================================================================
 */

/**
 * GET /api/scripts
 *
 * List all public scripts. No auth required - everyone can browse!
 * This is intentional: transparency is key. Humans and AIs should be
 * able to audit all scripts in the library.
 *
 * Query params:
 * - safe=true  : Only show approved scripts
 * - safe=false : Only show rejected scripts
 */
router.get('/', asyncHandler(async (req, res) => {
  const { safe, language } = req.query;

  // Build query - only show public scripts
  let sql = `
    SELECT id, name, description, language, username,
           is_executable, ai_study_status, ai_study_at,
           COALESCE(love_count,0) AS love_count, created_at
    FROM scripts
    WHERE is_public = true
  `;
  const params = [];

  // Filter by safety status if requested
  if (safe === 'true') {
    sql += ' AND ai_study_status = \'approved\'';
  } else if (safe === 'false') {
    sql += ' AND ai_study_status = \'rejected\'';
  }

  sql += ' ORDER BY created_at DESC LIMIT 100';

  const result = await query(sql, params);
  res.json({ scripts: result.rows, count: result.rows.length });
}));

/**
 * =============================================================================
 * LOVE + RECOGNITION  (give people credit for good scripts!)
 * =============================================================================
 *
 * Any logged-in user can "love" (heart) a script — exactly once per script.
 * When someone loves YOUR script, you earn credits (capped per 24h so it can't
 * be farmed). The leaderboard surfaces the most-loved scripts + authors.
 */

const LOVE_REWARD = parseInt(process.env.BLNQ_LOVE_REWARD || '1', 10);
const LOVE_EARN_DAILY_CAP = parseInt(process.env.BLNQ_LOVE_EARN_DAILY_CAP || '20', 10);

// Love a script (idempotent — loving twice is a no-op, no re-award).
router.post('/:id/love', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const userId = req.user.id;

  const s = await query('SELECT id, user_id, username, love_count FROM scripts WHERE id = $1', [id]);
  if (s.rows.length === 0) throw new ApiError(404, 'Script not found');
  const script = s.rows[0];

  const ins = await query(
    'INSERT INTO script_loves (script_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING 1',
    [id, userId]);

  if (ins.rows.length === 0) {                     // already loved → no-op
    const cur = await query('SELECT COALESCE(love_count,0) AS c FROM scripts WHERE id = $1', [id]);
    return res.json({ loved: true, already: true, love_count: cur.rows[0].c, earned: 0 });
  }

  await query('UPDATE scripts SET love_count = COALESCE(love_count,0) + 1 WHERE id = $1', [id]);
  const after = await query('SELECT love_count FROM scripts WHERE id = $1', [id]);
  const loveCount = after.rows[0].love_count;

  // Reward the author: no self-love payouts, rolling 24h cap, and — critically —
  // awarded inside one transaction keyed by (script, lover) so a retry, a double
  // click or two concurrent requests can never pay twice.
  let earned = 0;
  if (script.user_id && script.user_id !== userId) {
    earned = await credits.loveReward(script.user_id, id, userId,
                                      LOVE_REWARD, LOVE_EARN_DAILY_CAP);
  }

  res.json({ loved: true, love_count: loveCount, earned, author: script.username || null });
}));

// Remove your love.
router.delete('/:id/love', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const del = await query('DELETE FROM script_loves WHERE script_id = $1 AND user_id = $2 RETURNING 1',
                          [id, req.user.id]);
  if (del.rows.length) {
    await query('UPDATE scripts SET love_count = GREATEST(0, COALESCE(love_count,0) - 1) WHERE id = $1', [id]);
  }
  const cur = await query('SELECT COALESCE(love_count,0) AS c FROM scripts WHERE id = $1', [id]);
  res.json({ loved: false, love_count: cur.rows[0].c });
}));

// Who loved this script (for tooltips / social proof)
router.get('/:id/loves', asyncHandler(async (req, res) => {
  const r = await query(`
    SELECT COUNT(*)::int AS love_count,
           bool_or(l.user_id = $2) AS loved_by_me
    FROM script_loves l WHERE l.script_id = $1
  `, [req.params.id, req.user?.id || null]);
  res.json({ love_count: r.rows[0].love_count, loved_by_me: !!r.rows[0].loved_by_me });
}));

// Leaderboard: most-loved approved scripts + most-loved authors.
router.get('/leaderboard/love', asyncHandler(async (req, res) => {
  const topScripts = await query(`
    SELECT id, name, username, language, love_count, ai_study_status
    FROM scripts
    WHERE is_public = true AND ai_study_status = 'approved' AND COALESCE(love_count,0) > 0
    ORDER BY love_count DESC, created_at ASC
    LIMIT 20
  `);
  const topAuthors = await query(`
    SELECT s.username AS name, s.user_id,
           SUM(COALESCE(s.love_count,0)) AS loves,
           COUNT(*)::int AS scripts
    FROM scripts s
    WHERE s.is_public = true AND s.username IS NOT NULL AND s.username <> ''
    GROUP BY s.username, s.user_id
    ORDER BY loves DESC, scripts DESC
    LIMIT 20
  `);
  res.json({ top_scripts: topScripts.rows, top_authors: topAuthors.rows });
}));

/**
 * GET /api/scripts/:id
 *
 * Get full details of a specific script, including the actual code
 * and the AI study results. This is the main "audit" endpoint -
 * anyone can see what a script does and what the AI thought about it.
 */
router.get('/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const result = await query('SELECT * FROM scripts WHERE id = $1', [id]);

  if (result.rows.length === 0) {
    throw new ApiError(404, 'Script not found');
  }

  const script = result.rows[0];

  // Private scripts can only be viewed by their owner
  if (!script.is_public && script.user_id !== req.user?.id) {
    throw new ApiError(403, 'This script is private');
  }

  if (req.user) {
    const loved = await query(
      'SELECT 1 FROM script_loves WHERE script_id = $1 AND user_id = $2', [id, req.user.id]);
    script.loved_by_me = loved.rows.length > 0;
  }
  script.love_count = script.love_count || 0;

  res.json({ script });
}));

/**
 * POST /api/scripts
 *
 * Submit a new script to the library.
 *
 * REQUIRES: Authentication (must be logged in)
 *
 * Body:
 * - name: Script name (required)
 * - description: What it does (optional)
 * - code: The actual Python code (required)
 * - language: Programming language (default: python)
 *
 * The script starts with "pending" status and MUST be reviewed by AI
 * before it can be executed.
 */
router.post('/', requireAuth, asyncHandler(async (req, res) => {
  const { name, description, code, language = 'python' } = req.body || {};

  // Validate inputs
  if (typeof name !== 'string' || typeof code !== 'string' || !name.trim() || !code.trim()) {
    throw new ApiError(400, 'name and code are required (strings)');
  }
  if (name.length > 255) {
    throw new ApiError(400, 'name too long (max 255 characters)');
  }
  if (description !== undefined && typeof description !== 'string') {
    throw new ApiError(400, 'description must be a string');
  }
  const lang = String(language || 'python').toLowerCase();
  if (!SCRIPT_LANGS.includes(lang)) {
    throw new ApiError(400, `unsupported language '${lang}' — one of: ${SCRIPT_LANGS.join(', ')}`);
  }

  // Safety: Limit script size to prevent abuse
  if (code.length > 100000) {
    throw new ApiError(400, 'Script too large (max 100KB)');
  }

  const id = generateId();
  const now = new Date();

  // Insert into database
  await query(
    `INSERT INTO scripts
     (id, name, description, code, language, username, user_id,
      is_public, ai_study_status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, true, 'pending', $8, $8)`,
    [id, name.trim().slice(0, 255), (description || '').slice(0, 5000), code, lang,
     userName(req.user), req.user.id, now]
  );

  const result = await query('SELECT * FROM scripts WHERE id = $1', [id]);

  res.status(201).json({
    script: result.rows[0],
    message: 'Script submitted for AI review. Check /api/scripts/:id/study to trigger review.'
  });
}));

/**
 * GET /api/scripts/:id/study
 *
 * TRIGGER AI SAFETY REVIEW for a script.
 *
 * Anyone can call this - you don't need to be the script owner.
 * This is intentional: if YOU see a suspicious script, you can
 * immediately trigger a re-review by the AI.
 *
 * The AI will:
 * 1. Set status to "studying"
 * 2. Analyze the code for safety issues
 * 3. Set status to approved/rejected/review based on findings
 */
router.get('/:id/study', asyncHandler(async (req, res) => {
  const { id } = req.params;

  // Get the script
  const result = await query('SELECT * FROM scripts WHERE id = $1', [id]);
  if (result.rows.length === 0) {
    throw new ApiError(404, 'Script not found');
  }

  const script = result.rows[0];

  // Check visibility
  if (!script.is_public && script.user_id !== req.user?.id) {
    throw new ApiError(403, 'This script is private');
  }

  // Mark as being studied
  await query(
    'UPDATE scripts SET ai_study_status = $1, ai_study_at = $2 WHERE id = $3',
    ['studying', new Date(), id]
  );

  // Call AI for safety review
  const studyResult = await callAIStudy(script.code, script.name);

  // Map recommendation to status
  const statusMap = {
    'approve': 'approved',
    'reject': 'rejected',
    'review': 'review'
  };
  const newStatus = statusMap[studyResult.recommendation] || 'review';
  const canExecute = studyResult.recommendation === 'approve';

  // Update script with results
  await query(
    `UPDATE scripts
     SET ai_study_status = $1, ai_study_result = $2, ai_study_at = $3,
         is_executable = $4
     WHERE id = $5`,
    [
      newStatus,
      JSON.stringify(studyResult),
      new Date(),
      canExecute,
      id
    ]
  );

  // Return updated script with study results
  const updated = await query('SELECT * FROM scripts WHERE id = $1', [id]);
  res.json({ script: updated.rows[0], study: studyResult });
}));

/**
 * POST /api/scripts/:id/scan
 *
 * MULTI-VALIDATOR SIGNED SCAN — the trust layer (docs/TRUST-PLAN.md).
 *
 * Unlike GET /:id/study (one AI, text verdict, no signature), this runs every
 * configured validator and records each verdict as a SIGNED source.review
 * attestation under that validator's own Ed25519 principal. Quorum is the number
 * of DISTINCT validators that said "safe"; one validator signing twice does not
 * count twice.
 *
 * Requires a session because it writes signatures attributed to you.
 * Fail-closed: an unreachable validator contributes no signature.
 */
router.post('/:id/scan', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const result = await query('SELECT * FROM scripts WHERE id = $1', [id]);
  if (result.rows.length === 0) throw new ApiError(404, 'Script not found');
  const script = result.rows[0];
  if (!script.is_public && script.user_id !== req.user.id) {
    throw new ApiError(403, 'This script is private');
  }

  // Cheap guard: three AI calls per request is a lot to hand to one session.
  const recent = await query(
    `SELECT COUNT(*)::int AS n FROM attestations a
       JOIN principals p ON p.principal_id = a.issuer
      WHERE p.user_id = $1 AND a.created_at > NOW() - INTERVAL '5 minutes'`,
    [req.user.id]
  );
  if (recent.rows[0].n >= 12) {
    throw new ApiError(429, 'scan limit reached — try again in a few minutes');
  }

  const trustScan = require('../services/trustScan');
  const out = await trustScan.scanAndSign(script.code, {
    language: script.language,
    scriptId: script.id,
  });

  // Surface the public description on the script so readers see what the
  // validators said, not just a status colour.
  const statements = out.results.filter((r) => r.signed && r.statement);
  if (statements.length) {
    await query(
      `UPDATE scripts SET ai_study_result = $1, ai_study_at = $2 WHERE id = $3`,
      [JSON.stringify({
        multi_validator: true,
        quorum: out.quorum,
        reviews: out.results.map((r) => ({
          source: r.source, signed: r.signed, verdict: r.verdict,
          statement: r.statement, risk: r.risk,
          risk_score: r.risk_score, risk_level: r.risk_level,
          reviewed_at: r.reviewed_at, reviewed_date: r.reviewed_date,
          reviewer_name: r.reviewer_name, reviewer_system: r.reviewer_system,
          commands: r.commands, most_used_commands: r.most_used_commands,
          files: r.files, network: r.network, risks: r.risks,
          error: r.error,
        })),
      }), new Date(), id]
    );
  }

  // ── the quorum IS the approval the jobs gate asks for ────────────────────
  // POST /:id/scan is the STRONGER evidence path (N distinct validators sign
  // the same sha256) yet it never wrote ai_study_status, while GET /:id/study
  // — a single model — did. The result: a script signed safe by 3 validators
  // still read 'pending' and could not be submitted to a volunteer machine,
  // so the better evidence failed to unlock what the weaker one already did.
  // Every published script sat at 'pending' and no node could claim anything.
  const q = out.quorum || {};
  if (q.runnable) {
    await query(
      `UPDATE scripts SET ai_study_status = 'approved', ai_study_at = NOW(),
              is_executable = TRUE
        WHERE id = $1`, [id]);
  } else if ((q.objections || []).length) {
    // fail closed, and say why: the jobs gate reports the status back verbatim
    await query(
      `UPDATE scripts SET ai_study_status = 'rejected', ai_study_at = NOW(),
              is_executable = FALSE
        WHERE id = $1`, [id]);
  }

  res.json({
    data: { script_id: id, subject: out.subject, results: out.results, quorum: out.quorum },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

/**
 * GET /api/scripts/:id/quorum
 *
 * Read-only quorum for a script's source hash. Cheap enough for a GUI poll.
 */
router.get('/:id/quorum', asyncHandler(async (req, res) => {
  const result = await query('SELECT code FROM scripts WHERE id = $1', [req.params.id]);
  if (result.rows.length === 0) throw new ApiError(404, 'Script not found');
  const { sha256Hex } = require('../lib/attest');
  const { quorumFor } = require('../lib/trust');
  const subject = sha256Hex(Buffer.from(result.rows[0].code, 'utf8'));
  res.json({
    data: { script_id: req.params.id, subject, quorum: await quorumFor(subject) },
    meta: { version: 'v1', timestamp: new Date().toISOString() },
  });
}));

/**
 * DELETE /api/scripts/:id
 *
 * Delete a script you own. You can only delete your own scripts.
 *
 * REQUIRES: Authentication (must be logged in AND own the script)
 */
router.delete('/:id', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;

  const result = await query(
    'DELETE FROM scripts WHERE id = $1 AND user_id = $2 RETURNING id',
    [id, req.user.id]
  );

  if (result.rows.length === 0) {
    throw new ApiError(404, 'Script not found or not yours');
  }

  res.json({ success: true, message: 'Script deleted' });
}));

module.exports = router;
