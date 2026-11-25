const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const {
  query,
  asyncHandler,
  ApiError,
  UPLOAD_DIR,
  MAX_BODY_SIZE
} = require('../lib/config');
const { generateMetadataTriples, saveTriples } = require('../services/tripleService');

const router = express.Router();

const MAX_FILE_SIZE = parseInt(process.env.MAX_FILE_SIZE) || 1073741824; // 1GB
const MAX_IP_QUOTA = parseInt(process.env.MAX_IP_QUOTA) || 1073741824; // 1GB
const MAX_UPLOAD_HOURS = parseInt(process.env.MAX_UPLOAD_HOURS) || 168; // 7 days
const MAX_UPLOAD_SPEED_MBPS = parseInt(process.env.MAX_UPLOAD_SPEED_MBPS) || 10;

// Helper: get safe directory name from IP (hash to prevent path traversal)
function getIpHash(ip) {
  return crypto.createHash('sha256').update(ip).digest('hex').substring(0, 32);
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const ip = req.ip || req.connection.remoteAddress || 'anonymous';
    // Hash IP to prevent path traversal attacks
    const ipHash = crypto.createHash('sha256').update(ip).digest('hex').substring(0, 32);
    const dir = path.join(UPLOAD_DIR, ipHash);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const uniqueId = crypto.randomBytes(12).toString('hex');
    // The extension comes straight from the client and ends up in a URL that the
    // homepage renders — allow only a short alnum suffix.
    const ext = path.extname(String(file.originalname || '')).toLowerCase()
      .replace(/[^a-z0-9.]/g, '').slice(0, 11);
    cb(null, `${uniqueId}${ext.startsWith('.') ? ext : ''}`);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 10
  }
});

async function getIpUsage(ip) {
  const result = await query(
    'SELECT COALESCE(SUM(file_size), 0) as total FROM quick_uploads WHERE ip_address = $1 AND created_at > NOW() - INTERVAL \'168 hours\'',
    [ip]
  );
  return parseInt(result.rows[0].total);
}

async function recordUpload(ip, filename, fileSize, originalName) {
  const id = `qu_${crypto.randomBytes(12).toString('hex')}`;
  await query(
    `INSERT INTO quick_uploads (id, ip_address, filename, original_name, file_size, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, NOW(), NOW() + INTERVAL '168 hours')`,
    [id, ip, filename, originalName, fileSize]
  );
  return id;
}

// POST /api/quick/upload - Upload a file
router.post('/', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) {
    throw new ApiError(400, 'No file provided');
  }

  const ip = req.ip || req.connection.remoteAddress || 'anonymous';
  const currentUsage = await getIpUsage(ip);
  const fileSize = req.file.size;

  if (currentUsage + fileSize > MAX_IP_QUOTA) {
    fs.unlinkSync(req.file.path);
    throw new ApiError(403, 'IP quota exceeded', {
      quota: {
        used: currentUsage,
        limit: MAX_IP_QUOTA,
        remaining: 0
      }
    });
  }

  const id = await recordUpload(ip, req.file.filename, fileSize, req.file.originalname);

  try {
    const ipHash = crypto.createHash('sha256').update(ip).digest('hex').substring(0, 16);
    const fileRecord = {
      id: `file_${id}`,
      filename: req.file.filename,
      original_name: req.file.originalname,
      size_bytes: fileSize,
      username: ipHash,
      created_at: new Date(),
      is_public: false
    };
    const metadataTriples = generateMetadataTriples(fileRecord, 'quick_upload');
    await saveTriples(metadataTriples);
  } catch (err) {
    console.error('[quick-upload] Failed to generate triples:', err.message);
  }

  const expiresAt = new Date(Date.now() + MAX_UPLOAD_HOURS * 60 * 60 * 1000);

  res.json({
    success: true,
    id,
    filename: req.file.originalname,
    size: fileSize,
    url: `/uploads/${getIpHash(ip)}/${req.file.filename}`,
    expires_in: `${MAX_UPLOAD_HOURS} hours`,
    expires_at: expiresAt.toISOString(),
    ip_quota: {
      used: currentUsage + fileSize,
      limit: MAX_IP_QUOTA,
      remaining: MAX_IP_QUOTA - currentUsage - fileSize
    }
  });
}));

// GET /api/quick/status - Get upload status for IP
router.get('/status', asyncHandler(async (req, res) => {
  const ip = req.ip || req.connection.remoteAddress || 'anonymous';
  const ipHash = getIpHash(ip);
  const used = await getIpUsage(ip);

  const result = await query(
    'SELECT id, filename, original_name, file_size, created_at, expires_at FROM quick_uploads WHERE ip_address = $1 AND expires_at > NOW() ORDER BY created_at DESC',
    [ip]
  );

  res.json({
    ipHash,
    used,
    limit: MAX_IP_QUOTA,
    remaining: MAX_IP_QUOTA - used,
    files: result.rows.map(f => ({
      id: f.id,
      filename: f.original_name,
      size: f.file_size,
      created: f.created_at,
      expires: f.expires_at,
      url: `/uploads/${ipHash}/${f.filename}`
    }))
  });
}));

// DELETE /api/quick/file/:id - Delete a file
router.delete('/file/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const ip = req.ip || req.connection.remoteAddress || 'anonymous';
  const ipHash = getIpHash(ip);

  const result = await query(
    'SELECT * FROM quick_uploads WHERE id = $1 AND ip_address = $2',
    [id, ip]
  );

  if (result.rows.length === 0) {
    throw new ApiError(404, 'File not found');
  }

  const file = result.rows[0];
  const filePath = path.join(UPLOAD_DIR, ipHash, file.filename);

  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }

  await query('DELETE FROM quick_uploads WHERE id = $1', [id]);

  res.json({ success: true });
}));

// GET /api/quick/:id/study - Get file content for AI study.
// Anonymous uploads are owned by the uploading IP: nobody else may read them.
router.get('/:id/study', asyncHandler(async (req, res) => {
  const { id } = req.params;

  const result = await query(
    'SELECT * FROM quick_uploads WHERE id = $1',
    [id]
  );

  if (result.rows.length === 0) {
    throw new ApiError(404, 'File not found');
  }

  const file = result.rows[0];
  const clientIp = req.ip || 'anonymous';
  if (file.ip_address !== clientIp) {
    throw new ApiError(403, 'This upload belongs to another client');
  }
  const ipHash = getIpHash(file.ip_address);
  const filePath = path.join(UPLOAD_DIR, ipHash, file.filename);

  if (!fs.existsSync(filePath)) {
    throw new ApiError(404, 'File content not found on disk');
  }

  const content = fs.readFileSync(filePath, 'utf-8');
  res.json({
    content,
    id: file.id,
    filename: file.original_name,
    mimeType: getMimeType(file.original_name),
    analyzed_at: new Date().toISOString()
  });
}));

function getMimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  const mimeTypes = {
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.xml': 'text/xml',
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.py': 'text/x-python',
    '.pdf': 'application/pdf'
  };
  return mimeTypes[ext] || 'text/plain';
}

// GET /api/quick/bandwidth - Get bandwidth config
router.get('/bandwidth', (req, res) => {
  res.json({
    max_upload_speed_mbps: MAX_UPLOAD_SPEED_MBPS,
    max_file_size_bytes: MAX_FILE_SIZE,
    quota_per_ip_bytes: MAX_IP_QUOTA,
    max_upload_duration_hours: MAX_UPLOAD_HOURS
  });
});

// POST /api/quick/cleanup - Cleanup expired files (operator only)
function requireAdmin(req, res, next) {
  const adminToken = process.env.BLNQ_ADMIN_TOKEN;
  if (!adminToken) return res.status(501).json({ error: 'BLNQ_ADMIN_TOKEN not configured' });
  const crypto = require('crypto');
  const got = (req.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const a = Buffer.from(String(got));
  const b = Buffer.from(String(adminToken));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'bad admin token' });
  }
  next();
}

router.post('/cleanup', requireAdmin, asyncHandler(async (req, res) => {
  const result = await query(
    'SELECT id, filename, ip_address FROM quick_uploads WHERE expires_at < NOW()'
  );

  let deleted = 0;
  for (const row of result.rows) {
    const ipHash = getIpHash(row.ip_address);
    const filePath = path.join(UPLOAD_DIR, ipHash, row.filename);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    await query('DELETE FROM quick_uploads WHERE id = $1', [row.id]);
    deleted++;
  }

  res.json({ deleted, message: `Cleaned up ${deleted} expired files` });
}));

module.exports = router;
