const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Pool } = require('pg');
const { generateMetadataTriples, saveTriples } = require('../services/tripleService');

const router = express.Router();

const UPLOAD_DIR = process.env.UPLOAD_DIR || '/var/www/vhosts/blnq.org/public_html/uploads';
const MAX_FILE_SIZE = parseInt(process.env.MAX_FILE_SIZE) || 1073741824; // 1GB
const MAX_IP_QUOTA = parseInt(process.env.MAX_IP_QUOTA) || 1073741824; // 1GB
const MAX_UPLOAD_HOURS = parseInt(process.env.MAX_UPLOAD_HOURS) || 168; // 7 days
const MAX_UPLOAD_SPEED_MBPS = parseInt(process.env.MAX_UPLOAD_SPEED_MBPS) || 10;

const pool = new Pool({
  host: process.env.PG_HOST || 'localhost',
  port: process.env.PG_PORT || 5432,
  database: process.env.PG_DATABASE || 'postgres',
  user: process.env.PG_USER || 'postgres',
  password: process.env.PG_PASSWORD || 'postgres'
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const ip = req.ip || req.connection.remoteAddress || 'anonymous';
    const safeIp = ip.replace(/[^a-z0-9]/gi, '_');
    const dir = path.join(UPLOAD_DIR, safeIp);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const uniqueId = crypto.randomBytes(12).toString('hex');
    const ext = path.extname(file.originalname);
    cb(null, `${uniqueId}${ext}`);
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
  const result = await pool.query(
    'SELECT COALESCE(SUM(file_size), 0) as total FROM quick_uploads WHERE ip_address = $1 AND created_at > NOW() - INTERVAL \'168 hours\'',
    [ip]
  );
  return parseInt(result.rows[0].total);
}

async function recordUpload(ip, filename, fileSize, originalName) {
  const id = `qu_${crypto.randomBytes(12).toString('hex')}`;
  await pool.query(
    `INSERT INTO quick_uploads (id, ip_address, filename, original_name, file_size, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, NOW(), NOW() + INTERVAL '168 hours')`,
    [id, ip, filename, originalName, fileSize]
  );
  return id;
}

// POST /api/quick/upload - Upload a file
router.post('/', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file provided' });
  }

  const ip = req.ip || req.connection.remoteAddress || 'anonymous';
  const currentUsage = await getIpUsage(ip);
  const fileSize = req.file.size;

  if (currentUsage + fileSize > MAX_IP_QUOTA) {
    // Delete the uploaded file
    fs.unlinkSync(req.file.path);
    return res.status(403).json({
      error: 'IP quota exceeded',
      quota: {
        used: currentUsage,
        limit: MAX_IP_QUOTA,
        remaining: 0
      }
    });
  }

  const id = await recordUpload(ip, req.file.filename, fileSize, req.file.originalname);

    // Generate metadata triples - don't fail upload if this fails
    try {
      const ipHash = crypto.createHash('sha256').update(ip).digest('hex').substring(0, 16);
      const fileRecord = {
        id: id,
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
    url: `/uploads/${ip.replace(/[^a-z0-9]/gi, '_')}/${req.file.filename}`,
    expires_in: `${MAX_UPLOAD_HOURS} hours`,
    expires_at: expiresAt.toISOString(),
    ip_quota: {
      used: currentUsage + fileSize,
      limit: MAX_IP_QUOTA,
      remaining: MAX_IP_QUOTA - currentUsage - fileSize
    }
  });
});

// GET /api/quick/status - Get upload status for IP
router.get('/status', async (req, res) => {
  const ip = req.ip || req.connection.remoteAddress || 'anonymous';
  const used = await getIpUsage(ip);

  const result = await pool.query(
    'SELECT id, filename, original_name, file_size, created_at, expires_at FROM quick_uploads WHERE ip_address = $1 AND expires_at > NOW() ORDER BY created_at DESC',
    [ip]
  );

  res.json({
    ip,
    used,
    limit: MAX_IP_QUOTA,
    remaining: MAX_IP_QUOTA - used,
    files: result.rows.map(f => ({
      id: f.id,
      filename: f.original_name,
      size: f.file_size,
      created: f.created_at,
      expires: f.expires_at,
      url: `/uploads/${ip.replace(/[^a-z0-9]/gi, '_')}/${f.filename}`
    }))
  });
});

// DELETE /api/quick/file/:id - Delete a file
router.delete('/file/:id', async (req, res) => {
  const { id } = req.params;
  const ip = req.ip || req.connection.remoteAddress || 'anonymous';

  const result = await pool.query(
    'SELECT * FROM quick_uploads WHERE id = $1 AND ip_address = $2',
    [id, ip]
  );

  if (result.rows.length === 0) {
    return res.status(404).json({ error: 'File not found' });
  }

  const file = result.rows[0];
  const filePath = path.join(UPLOAD_DIR, ip.replace(/[^a-z0-9]/gi, '_'), file.filename);

  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }

  await pool.query('DELETE FROM quick_uploads WHERE id = $1', [id]);

  res.json({ success: true });
});

// GET /api/quick/bandwidth - Get bandwidth config
router.get('/bandwidth', (req, res) => {
  res.json({
    max_upload_speed_mbps: MAX_UPLOAD_SPEED_MBPS,
    max_file_size_bytes: MAX_FILE_SIZE,
    quota_per_ip_bytes: MAX_IP_QUOTA,
    max_upload_duration_hours: MAX_UPLOAD_HOURS
  });
});

// POST /api/quick/cleanup - Cleanup expired files
router.post('/cleanup', async (req, res) => {
  const result = await pool.query(
    'SELECT id, filename, ip_address FROM quick_uploads WHERE expires_at < NOW()'
  );

  let deleted = 0;
  for (const row of result.rows) {
    const filePath = path.join(UPLOAD_DIR, row.ip_address.replace(/[^a-z0-9]/gi, '_'), row.filename);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    await pool.query('DELETE FROM quick_uploads WHERE id = $1', [row.id]);
    deleted++;
  }

  res.json({ deleted, message: `Cleaned up ${deleted} expired files` });
});

module.exports = router;
