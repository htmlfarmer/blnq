const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Pool } = require('pg');

const router = express.Router();

// Single shared pool - created once at module level
const pool = new Pool({
  host: process.env.PG_HOST || 'localhost',
  port: process.env.PG_PORT || 5433,
  database: process.env.PG_DATABASE || 'blnq',
  user: process.env.PG_USER || 'jobrant',
  password: process.env.PG_PASSWORD // No fallback - fail if missing
});

const SPACE_DIR = process.env.SPACE_DIR || '/var/www/vhosts/blnq.org/public_html/space';
const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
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
  try {
    const id = `uf_${crypto.randomBytes(8).toString('hex')}`;
    const relativePath = `${req.user.username}/${req.file.filename}`;
    await pool.query(
      `INSERT INTO user_files (id, user_id, username, filename, original_name, path, size_bytes, mime_type, is_public)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, req.user.id, req.user.username, req.file.filename, req.file.originalname, relativePath, req.file.size, req.file.mimetype, false]
    );
    const result = await pool.query('SELECT * FROM user_files WHERE id = $1', [id]);
    res.json({ success: true, file: result.rows[0] });
  } catch (err) {
    console.error('Upload error:', err);
    if (req.file && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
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
    const content = fs.readFileSync(filePath, 'utf-8');
    const mimeType = result.rows[0].mime_type;

    // For Phase 1, only study text files
    const textTypes = ['text/plain', 'text/markdown', 'application/json', 'text/csv', 'application/xml', 'text/html', 'text/css', 'application/javascript'];
    if (!textTypes.includes(mimeType)) {
      return res.status(400).json({ error: 'Only text files can be studied currently. PDF support coming soon.' });
    }

    // Return content for frontend to send to Minimax
    res.json({
      content: content.slice(0, 50000), // Limit to 50k chars
      filename: filename,
      analyzed_at: new Date().toISOString()
    });
  } catch (err) {
    console.error('Study error:', err);
    res.status(500).json({ error: 'Failed to study file' });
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