// api/routes/user-space.js — authenticated per-user file storage ("1GB space").
//
// Storage layout: <SPACE_DIR>/<slug>/<storedName> where <slug> is derived from the
// immutable user id (never from a display name, which is neither unique nor
// sanitized) and <storedName> is "<16hex>_<sanitized original name>".
//
// Invariants enforced here:
//   * nothing is ever served from disk unless a user_files row authorizes it
//     (fail CLOSED — previously a missing row meant "serve it");
//   * private files are readable only by their owner;
//   * user content is always served as an attachment so an uploaded .html cannot
//     execute script in this origin;
//   * quota is computed from the database, and a failed insert never leaves an
//     orphan file behind.

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const pdf = require('pdf-parse');
const {
  query,
  asyncHandler,
  ApiError,
  SPACE_DIR,
  MAX_BODY_SIZE
} = require('../lib/config');
const { generateMetadataTriples, saveTriples, queueAiAnalysis } = require('../services/tripleService');

const router = express.Router();

const MAX_FILE_SIZE = parseInt(process.env.SPACE_MAX_FILE_BYTES || String(5 * 1024 * 1024 * 1024), 10);
const MAX_USER_QUOTA = parseInt(process.env.SPACE_USER_QUOTA || String(1024 * 1024 * 1024 * 1024), 10); // 1TB
const ALLOWED_EXTS = ['.txt', '.md', '.json', '.csv', '.xml', '.html', '.css', '.js', '.py', '.pdf'];
// Declared MIME types that must never be accepted, whatever the extension says.
const BLOCKED_MIME = /^(application\/x-(msdownload|executable|sh|elf)|application\/x-dosexec|application\/vnd\.)/i;
const TEXT_MIME = ['text/plain', 'text/markdown', 'application/json', 'text/csv', 'application/xml',
                   'text/html', 'text/css', 'application/javascript', 'text/x-python'];

// users rows carry `name` (no `username` column) — resolve a display name.
const userName = u => (u && (u.name || u.username || u.email)) || String((u && u.id) || 'anonymous');

// Filesystem slug: unique per account, path-safe, and stable for the public URL
// contract (/api/space/:slug/:filename) used by the frontend.
function userSlug(user) {
  const raw = String((user && user.id) || 'anonymous').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  return `u-${raw}` || 'u-anonymous';
}

function safeName(name) {
  return String(name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 180) || 'file';
}

// Resolve a stored path and refuse anything that escapes SPACE_DIR.
function resolveInside(...parts) {
  const root = path.resolve(SPACE_DIR);
  const target = path.resolve(root, ...parts);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  return target;
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const slug = userSlug(req.user);
    const userDir = resolveInside(slug);
    if (!userDir) return cb(new Error('Invalid storage path'));
    try {
      fs.mkdirSync(userDir, { recursive: true });
    } catch (e) {
      return cb(e);
    }
    cb(null, userDir);
  },
  filename: (req, file, cb) => {
    const uniqueId = crypto.randomBytes(8).toString('hex');
    cb(null, `${uniqueId}_${safeName(file.originalname)}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE, files: 1 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_EXTS.includes(ext)) {
      return cb(new Error(`File type not allowed (allowed: ${ALLOWED_EXTS.join(', ')})`), false);
    }
    if (file.mimetype && BLOCKED_MIME.test(file.mimetype)) {
      return cb(new Error('File type not allowed'), false);
    }
    cb(null, true);
  }
});

// Auth middleware - get user from session or passport
function requireAuth(req, res, next) {
  if (req.user) {
    return next();
  }
  res.status(401).json({ error: 'Authentication required' });
}

async function usedBytes(userId) {
  const r = await query(
    'SELECT COALESCE(SUM(size_bytes), 0)::bigint AS used FROM user_files WHERE user_id = $1',
    [userId]);
  return parseInt(r.rows[0].used, 10) || 0;
}

// GET /api/space/quota - Get user's quota usage
router.get('/quota', requireAuth, asyncHandler(async (req, res) => {
  const used = await usedBytes(req.user.id);
  res.json({
    used,
    limit: MAX_USER_QUOTA,
    remaining: Math.max(0, MAX_USER_QUOTA - used)
  });
}));

// GET /api/space/files - List user's files
router.get('/files', requireAuth, asyncHandler(async (req, res) => {
  const result = await query(
    `SELECT id, username, filename, original_name, size_bytes, mime_type, is_public,
            created_at, updated_at
       FROM user_files WHERE user_id = $1 ORDER BY created_at DESC LIMIT 2000`,
    [req.user.id]
  );
  res.json({ files: result.rows, used: await usedBytes(req.user.id), limit: MAX_USER_QUOTA });
}));

// POST /api/space/upload - Upload a file
router.post('/upload', requireAuth, upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) {
    throw new ApiError(400, 'No file provided');
  }

  const slug = userSlug(req.user);
  let storedPath = null;
  try {
    const used = await usedBytes(req.user.id);
    if (used + req.file.size > MAX_USER_QUOTA) {
      throw new ApiError(413, 'Quota exceeded', {
        used, limit: MAX_USER_QUOTA, file_size: req.file.size
      });
    }

    const id = `uf_${crypto.randomBytes(8).toString('hex')}`;
    const relativePath = `${slug}/${req.file.filename}`;
    storedPath = resolveInside(relativePath);

    await query(
      `INSERT INTO user_files
         (id, user_id, username, filename, original_name, path, size_bytes, mime_type, is_public)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false)`,
      [id, req.user.id, slug, req.file.filename,
       String(req.file.originalname).slice(0, 255), relativePath,
       req.file.size, req.file.mimetype || null]
    );

    try {
      const fileRecord = {
        id: `file_${id}`,
        filename: req.file.filename,
        original_name: req.file.originalname,
        size_bytes: req.file.size,
        mime_type: req.file.mimetype,
        username: slug,
        created_at: new Date(),
        is_public: false
      };
      await saveTriples(generateMetadataTriples(fileRecord, 'user_file'));
      await queueAiAnalysis(fileRecord, 'user_file');
    } catch (err) {
      console.error('[user-space] triple generation failed:', err.message);
    }

    const result = await query('SELECT * FROM user_files WHERE id = $1', [id]);
    res.json({ success: true, file: result.rows[0] });
  } catch (err) {
    // never leave an orphaned file behind when the row did not land
    if (req.file && req.file.path) {
      fs.promises.unlink(req.file.path).catch(() => {});
    } else if (storedPath) {
      fs.promises.unlink(storedPath).catch(() => {});
    }
    throw err;
  }
}));

// GET /api/space/files/:id/download - authorized download by file id
router.get('/files/:id/download', requireAuth, asyncHandler(async (req, res) => {
  const r = await query('SELECT * FROM user_files WHERE id = $1', [req.params.id]);
  const file = r.rows[0];
  if (!file) throw new ApiError(404, 'File not found');
  if (!file.is_public && file.user_id !== req.user.id) throw new ApiError(403, 'File is private');

  const filePath = resolveInside(file.path);
  if (!filePath || !fs.existsSync(filePath)) throw new ApiError(404, 'File content not found');

  res.setHeader('Content-Type', file.mime_type || 'application/octet-stream');
  res.setHeader('Content-Disposition',
    `attachment; filename="${safeName(file.original_name).replace(/"/g, '')}"`);
  res.setHeader('Content-Length', String(file.size_bytes));
  fs.createReadStream(filePath).pipe(res);
}));

// Shared authorization for path-based reads: the row MUST exist and must allow it.
async function authorizedFile(username, filename, req) {
  const result = await query(
    'SELECT * FROM user_files WHERE username = $1 AND filename = $2 ORDER BY created_at DESC LIMIT 1',
    [username, filename]
  );
  if (result.rows.length === 0) return { error: new ApiError(404, 'File not found') };
  const file = result.rows[0];
  if (!file.is_public && file.user_id !== (req.user && req.user.id)) {
    return { error: new ApiError(403, 'File is private') };
  }
  const filePath = resolveInside(file.path);
  if (!filePath || !fs.existsSync(filePath)) {
    return { error: new ApiError(404, 'File content not found') };
  }
  return { file, filePath };
}

// GET /api/space/:username/:filename - Download/view file
router.get('/:username/:filename', asyncHandler(async (req, res) => {
  const { username, filename } = req.params;
  if (filename.includes('..') || username.includes('..') || username.includes('/') ||
      filename.includes('/')) {
    throw new ApiError(400, 'Invalid path');
  }
  const auth = await authorizedFile(username, filename, req);
  if (auth.error) throw auth.error;

  // Force a download: serving user-authored HTML/CSS/SVG inline would let an
  // uploaded file run script in this origin.
  res.setHeader('Content-Disposition',
    `attachment; filename="${safeName(auth.file.original_name).replace(/"/g, '')}"`);
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.sendFile(auth.filePath);
}));

// GET /api/space/:username/:filename/study - AI studies file
router.get('/:username/:filename/study', asyncHandler(async (req, res) => {
  const { username, filename } = req.params;
  if (filename.includes('..') || username.includes('..') || username.includes('/') ||
      filename.includes('/')) {
    throw new ApiError(400, 'Invalid path');
  }
  const auth = await authorizedFile(username, filename, req);
  if (auth.error) throw auth.error;
  const file = auth.file;

  const mimeType = file.mime_type || '';
  const isPdf = mimeType === 'application/pdf' || path.extname(file.original_name).toLowerCase() === '.pdf';

  let content = '';
  if (isPdf) {
    const pdfData = await pdf(fs.readFileSync(auth.filePath));
    content = pdfData.text;
  } else if (TEXT_MIME.includes(mimeType) || /\.(txt|md|json|csv|xml|html|css|js|py)$/i.test(file.filename)) {
    content = fs.readFileSync(auth.filePath, 'utf-8').slice(0, 5_000_000);
  } else {
    throw new ApiError(400, 'File type not supported for AI study.');
  }

  res.json({
    content,
    id: file.id,
    filename: file.filename,
    original_name: file.original_name,
    mimeType: mimeType,
    is_public: file.is_public,
    analyzed_at: new Date().toISOString()
  });
}));

// PATCH /api/space/files/:id - Update file (public/private toggle)
router.patch('/files/:id', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { is_public } = req.body || {};
  if (typeof is_public !== 'boolean') {
    throw new ApiError(400, 'is_public must be boolean');
  }
  const result = await query(
    'UPDATE user_files SET is_public = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3 RETURNING *',
    [is_public, id, req.user.id]
  );
  if (result.rows.length === 0) {
    throw new ApiError(404, 'File not found or not yours');
  }
  res.json({ success: true, file: result.rows[0] });
}));

// DELETE /api/space/files/:id - Delete file
router.delete('/files/:id', requireAuth, asyncHandler(async (req, res) => {
  const { id } = req.params;
  const result = await query(
    'DELETE FROM user_files WHERE id = $1 AND user_id = $2 RETURNING *', [id, req.user.id]);
  if (result.rows.length === 0) {
    throw new ApiError(404, 'File not found or not yours');
  }
  const file = result.rows[0];
  const filePath = resolveInside(file.path);
  if (filePath && fs.existsSync(filePath)) {
    try { fs.unlinkSync(filePath); } catch (e) {
      console.error('[user-space] unlink failed:', e.message);
    }
  }
  res.json({ success: true, used: await usedBytes(req.user.id), limit: MAX_USER_QUOTA });
}));

module.exports = router;
