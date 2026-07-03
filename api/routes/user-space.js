const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Pool } = require('pg');
const pdf = require('pdf-parse');
const { generateMetadataTriples, saveTriples, queueAiAnalysis } = require('../services/tripleService');

const router = express.Router();

// Single shared pool - created once at module level
const pool = new Pool({
  host: process.env.PG_HOST || 'localhost',
  port: process.env.PG_PORT || 5432,
  database: process.env.PG_DATABASE || 'postgres',
  user: process.env.PG_USER || 'postgres',
  password: process.env.PG_PASSWORD || 'postgres'
});

const SPACE_DIR = process.env.SPACE_DIR || '/var/www/vhosts/blnq.org/public_html/space';
const MAX_FILE_SIZE = 5 * 1024 * 1024 * 1024; // 5GB per file
const ALLOWED_TYPES = ['text/plain', 'text/markdown', 'application/json', 'text/csv', 'application/xml', 'text/html', 'text/css', 'application/javascript', 'text/x-python'];

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    // req.user must be set by auth middleware
    const username = req.user?.username || 'anonymous';
    const userDir = path.join(SPACE_DIR, username);
    if (!fs.existsSync(userDir)) {
      fs.mkdirSync(userDir, { recursive: true });
    }
    cb(null, userDir);
  },
  filename: (req, file, cb) => {
    // Sanitize filename, prevent path traversal
    const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    const uniqueId = crypto.randomBytes(8).toString('hex');
    cb(null, `${uniqueId}_${safeName}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedExts = ['.txt', '.md', '.json', '.csv', '.xml', '.html', '.css', '.js', '.py', '.pdf'];
    if (allowedExts.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('File type not allowed'), false);
    }
  }
});

// Auth middleware - get user from session or passport
function requireAuth(req, res, next) {
  if (req.user) {
    return next();
  }
  // TEMPORARY: allows unauthenticated access for development
  // TODO: remove this fallback when real auth is wired up
  // Private file routes will only work when req.user is properly set via real auth
  req.user = { id: req.ip || 'anon', username: 'anonymous' };
  next();
}

const MAX_USER_QUOTA = 1099511627776; // 1TB per user

// GET /api/space/quota - Get user's quota usage
router.get('/quota', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT COALESCE(SUM(size_bytes), 0) as used FROM user_files WHERE user_id = $1',
      [req.user.id]
    );
    const used = parseInt(result.rows[0].used);
    res.json({
      used,
      limit: MAX_USER_QUOTA,
      remaining: MAX_USER_QUOTA - used
    });
  } catch (err) {
    console.error('Quota error:', err);
    res.status(500).json({ error: 'Failed to get quota' });
  }
});

// GET /api/space/files - List user's files
router.get('/files', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM user_files WHERE user_id = $1 ORDER BY created_at DESC',
      [req.user.id]
    );
    res.json({ files: result.rows });
  } catch (err) {
    console.error('Error listing files:', err);
    res.status(500).json({ error: 'Failed to list files' });
  }
});

// POST /api/space/upload - Upload a file
router.post('/upload', requireAuth, upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file provided' });
  }

  // Check per-user quota
  try {
    const usedResult = await pool.query(
      'SELECT COALESCE(SUM(size_bytes), 0) as used FROM user_files WHERE user_id = $1',
      [req.user.id]
    );
    const used = parseInt(usedResult.rows[0].used) + req.file.size;
    if (used > MAX_USER_QUOTA) {
      fs.unlinkSync(req.file.path);
      return res.status(413).json({
        error: 'Quota exceeded',
        used: used - req.file.size,
        limit: MAX_USER_QUOTA,
        file_size: req.file.size
      });
    }
  } catch (err) {
    console.error('Quota check error:', err);
    // Continue anyway - don't block upload on quota check failure
  }

  try {
    const id = `uf_${crypto.randomBytes(8).toString('hex')}`;
    const relativePath = `${req.user.username}/${req.file.filename}`;
    await pool.query(
      `INSERT INTO user_files (id, user_id, username, filename, original_name, path, size_bytes, mime_type, is_public)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, req.user.id, req.user.username, req.file.filename, req.file.originalname, relativePath, req.file.size, req.file.mimetype, false]
    );

    // Generate metadata triples - don't fail upload or delete file if this fails
    try {
      const fileRecord = {
        id: id,
        filename: req.file.filename,
        original_name: req.file.originalname,
        size_bytes: req.file.size,
        mime_type: req.file.mimetype,
        username: req.user.username,
        created_at: new Date(),
        is_public: false
      };
      const metadataTriples = generateMetadataTriples(fileRecord, 'user_file');
      await saveTriples(metadataTriples);

      // Queue AI analysis (async) - also non-critical
      await queueAiAnalysis(fileRecord, 'user_file');
    } catch (err) {
      console.error('[user-space] Failed to generate triples:', err.message);
    }

    const result = await pool.query('SELECT * FROM user_files WHERE id = $1', [id]);
    res.json({ success: true, file: result.rows[0] });
  } catch (err) {
    console.error('Upload error:', err);
    // Only delete file if DB insert failed - not if triples failed
    // File is already recorded in DB at this point if we passed the inner try
    res.status(500).json({ error: 'Upload failed' });
  }
});

// GET /api/space/:username/:filename - Download/view file
router.get('/:username/:filename', async (req, res) => {
  const { username, filename } = req.params;
  // Path traversal protection
  if (filename.includes('..') || username.includes('..')) {
    return res.status(400).json({ error: 'Invalid path' });
  }
  const filePath = path.join(SPACE_DIR, username, filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found' });
  }
  // Check if file is public
  try {
    const result = await pool.query(
      'SELECT is_public, user_id FROM user_files WHERE username = $1 AND filename = $2',
      [username, filename]
    );
    if (result.rows.length > 0 && !result.rows[0].is_public) {
      // Check if user is the owner (requires proper auth)
      const isOwner = result.rows[0].user_id === req.user?.id;
      if (!isOwner) {
        return res.status(403).json({ error: 'File is private' });
      }
    }
    res.sendFile(filePath);
  } catch (err) {
    console.error('Error checking file access:', err);
    res.status(500).json({ error: 'Failed to access file' });
  }
});

// GET /api/space/:username/:filename/study - AI studies file
router.get('/:username/:filename/study', async (req, res) => {
  const { username, filename } = req.params;
  if (filename.includes('..') || username.includes('..')) {
    return res.status(400).json({ error: 'Invalid path' });
  }
  const filePath = path.join(SPACE_DIR, username, filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found' });
  }
  // Check if public
  try {
    const result = await pool.query(
      'SELECT is_public, mime_type FROM user_files WHERE username = $1 AND filename = $2',
      [username, filename]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'File not found in database' });
    }
    if (!result.rows[0].is_public) {
      return res.status(403).json({ error: 'File is private' });
    }

    // Read file content
    const fileBuffer = fs.readFileSync(filePath);
    const mimeType = result.rows[0].mime_type;

    let content = '';
    if (mimeType === 'application/pdf') {
      // Convert PDF to text
      const pdfData = await pdf(fileBuffer);
      content = pdfData.text;
    } else {
      // For text-based files, read directly
      const textTypes = ['text/plain', 'text/markdown', 'application/json', 'text/csv', 'application/xml', 'text/html', 'text/css', 'application/javascript', 'text/x-python'];
      if (!textTypes.includes(mimeType)) {
        return res.status(400).json({ error: 'File type not supported for AI study.' });
      }
      content = fileBuffer.toString('utf-8');
    }

    // Return content for frontend to send to AI
    res.json({
      content: content, // No truncation - send full content
      id: result.rows[0].id,
      filename: filename,
      mimeType: mimeType,
      analyzed_at: new Date().toISOString()
    });
  } catch (err) {
    console.error('Study error:', err);
    res.status(500).json({ error: 'Failed to study file', detail: err.message });
  }
});

// PATCH /api/space/files/:id - Update file (public/private toggle)
router.patch('/files/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  const { is_public } = req.body;
  if (typeof is_public !== 'boolean') {
    return res.status(400).json({ error: 'is_public must be boolean' });
  }
  try {
    const result = await pool.query(
      'UPDATE user_files SET is_public = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3 RETURNING *',
      [is_public, id, req.user.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'File not found or not yours' });
    }
    res.json({ success: true, file: result.rows[0] });
  } catch (err) {
    console.error('Update error:', err);
    res.status(500).json({ error: 'Failed to update file' });
  }
});

// DELETE /api/space/files/:id - Delete file
router.delete('/files/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query('SELECT * FROM user_files WHERE id = $1 AND user_id = $2', [id, req.user.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'File not found or not yours' });
    }
    const file = result.rows[0];
    const filePath = path.join(SPACE_DIR, file.path);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    await pool.query('DELETE FROM user_files WHERE id = $1', [id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Delete error:', err);
    res.status(500).json({ error: 'Failed to delete file' });
  }
});

module.exports = router;