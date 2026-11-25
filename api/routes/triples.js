const express = require('express');
const router = express.Router();

function requireAuth(req, res, next) {
  if (req.user) return next();
  res.status(401).json({ error: 'Authentication required' });
}

// Resolve whether the caller owns the file a triple set belongs to.
// Triple file_ids are stored as `file_<user_files.id>` (user space) or
// `file_<quick_uploads.id>` (anonymous uploads).
async function ownsFile(req, fileId) {
  const { query } = require('../lib/config');
  const bare = String(fileId).replace(/^file_/, '');
  const uf = await query('SELECT user_id FROM user_files WHERE id = $1', [bare]);
  if (uf.rows.length) return uf.rows[0].user_id === (req.user && req.user.id);
  const qu = await query('SELECT ip_address FROM quick_uploads WHERE id = $1', [bare]);
  if (qu.rows.length) return qu.rows[0].ip_address === req.ip;
  return false;
}

const {
  getTriplesForFile,
  searchTriples,
  getTripleStats,
  deleteTriplesForFile,
  queueAiAnalysis
} = require('../services/tripleService');

// GET /api/triples/file/:fileId - Get all triples for a file
router.get('/file/:fileId', async (req, res) => {
  try {
    const { fileId } = req.params;
    const result = await getTriplesForFile(fileId);
    res.json({
      fileId,
      ...result
    });
  } catch (err) {
    console.error('Error getting triples:', err);
    res.status(500).json({ error: 'Failed to load triples' });
  }
});

// GET /api/triples/search?q=python - Search triples
router.get('/search', async (req, res) => {
  try {
    const { q, limit } = req.query;
    if (!q) {
      return res.status(400).json({ error: 'Query parameter q is required' });
    }
    const triples = await searchTriples(q, parseInt(limit) || 50);
    res.json({ triples, count: triples.length });
  } catch (err) {
    console.error('Error searching triples:', err);
    res.status(500).json({ error: 'Failed to search triples' });
  }
});

// GET /api/triples/stats - Get aggregate stats
router.get('/stats', async (req, res) => {
  try {
    const stats = await getTripleStats();
    res.json(stats);
  } catch (err) {
    console.error('Error getting triple stats:', err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/triples/generate/:fileId - Manually trigger AI generation (owner only)
router.post('/generate/:fileId', requireAuth, async (req, res) => {
  try {
    const { fileId } = req.params;
    const { fileType = 'user_file' } = req.body || {};
    if (!(await ownsFile(req, fileId))) {
      return res.status(403).json({ error: 'Not your file' });
    }

    // Get file info from database
    let file;
    if (fileType === 'user_file') {
      const result = await require('../services/tripleService').query(
        'SELECT * FROM user_files WHERE id = $1', [fileId]
      );
      file = result.rows[0];
    } else {
      const result = await require('../services/tripleService').query(
        'SELECT * FROM quick_uploads WHERE id = $1', [fileId]
      );
      file = result.rows[0];
    }

    if (!file) {
      return res.status(404).json({ error: 'File not found' });
    }

    // Queue for AI analysis
    await queueAiAnalysis(file, fileType);

    res.json({ message: 'AI analysis queued', fileId, fileType });
  } catch (err) {
    console.error('Error generating triples:', err);
    res.status(500).json({ error: 'Failed to generate triples' });
  }
});

// DELETE /api/triples/file/:fileId - Clear triples for a file (owner only)
router.delete('/file/:fileId', requireAuth, async (req, res) => {
  try {
    const { fileId } = req.params;
    if (!(await ownsFile(req, fileId))) {
      return res.status(403).json({ error: 'Not your file' });
    }
    await deleteTriplesForFile(fileId);
    res.json({ message: 'Triples deleted', fileId });
  } catch (err) {
    console.error('Error deleting triples:', err);
    res.status(500).json({ error: 'Failed to delete triples' });
  }
});

module.exports = router;
