const express = require('express');
const router = express.Router();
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
    res.status(500).json({ error: err.message });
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
    res.status(500).json({ error: err.message });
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

// POST /api/triples/generate/:fileId - Manually trigger AI generation
router.post('/generate/:fileId', async (req, res) => {
  try {
    const { fileId } = req.params;
    const { fileType = 'user_file' } = req.body;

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
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/triples/file/:fileId - Clear triples for a file
router.delete('/file/:fileId', async (req, res) => {
  try {
    const { fileId } = req.params;
    await deleteTriplesForFile(fileId);
    res.json({ message: 'Triples deleted', fileId });
  } catch (err) {
    console.error('Error deleting triples:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
