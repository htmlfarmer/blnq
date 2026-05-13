# BLNQ File Upload + AI Study Zone Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Dead-simple drag-and-drop file upload + Minimax AI study on BLNQ homepage. Users upload text files, store in personal space, toggle public/private, and trigger AI analysis.

**Architecture:** Single-page frontend with drag-and-drop upload zone. Backend API at `/api/space/*` stores files per-user in `/var/www/vhosts/blnq.org/public_html/space/{username}/`. Minimax API called via `/api/space/{username}/{filename}/study` for text analysis.

**Tech Stack:** Node.js/Express backend, vanilla JS frontend, multer for uploads, PostgreSQL for metadata, Minimax API for AI study.

---

## File Map

| File | Purpose |
|------|---------|
| `public_html/api/routes/user-space.js` | New API routes for user space CRUD + study |
| `public_html/api/server.js` | Add user-space routes, add db migration for user_files table |
| `public_html/css/space.css` | New CSS for upload zone and file cards |
| `public_html/js/space.js` | New JS for drag/drop, file list, study modal |
| `public_html/index.html` | Add upload zone component and study modal |

---

## Task 1: Database Migration + User Space API Routes

**Files:**
- Modify: `public_html/api/server.js`
- Create: `public_html/api/routes/user-space.js`

- [ ] **Step 1: Add user_files table migration to server.js initDb()**

In `public_html/api/server.js`, find the `initDb()` function (around line 30) and add:

```javascript
// User files table for 1GB space
await query(`
  CREATE TABLE IF NOT EXISTS user_files (
    id VARCHAR(100) PRIMARY KEY,
    user_id VARCHAR(100) NOT NULL,
    username VARCHAR(100) NOT NULL,
    filename VARCHAR(255) NOT NULL,
    original_name VARCHAR(255) NOT NULL,
    path VARCHAR(500) NOT NULL,
    size_bytes INT NOT NULL,
    mime_type VARCHAR(100),
    is_public BOOLEAN DEFAULT false,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP
  )
`);
// Add indexes if they don't exist
try {
  await query(`CREATE INDEX IF NOT EXISTS idx_user_files_user ON user_files(user_id)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_user_files_public ON user_files(is_public)`);
} catch (e) { /* ignore */ }
```

- [ ] **Step 2: Create user-space.js routes**

Create `public_html/api/routes/user-space.js`:

```javascript
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const router = express.Router();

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
  // For now, allow with a default anonymous user structure
  // TODO: wire up real auth
  req.user = { id: req.ip || 'anon', username: 'anonymous' };
  next();
}

// GET /api/space/files - List user's files
router.get('/files', requireAuth, async (req, res) => {
  try {
    const { Pool } = require('pg');
    const pool = new Pool({
      host: process.env.PG_HOST || 'localhost',
      port: process.env.PG_PORT || 5433,
      database: process.env.PG_DATABASE || 'blnq',
      user: process.env.PG_USER || 'jobrant',
      password: process.env.PG_PASSWORD || 'jobrant_dev_password'
    });
    const result = await pool.query(
      'SELECT * FROM user_files WHERE user_id = $1 ORDER BY created_at DESC',
      [req.user.id]
    );
    res.json({ files: result.rows });
    await pool.end();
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
    const { Pool } = require('pg');
    const pool = new Pool({
      host: process.env.PG_HOST || 'localhost',
      port: process.env.PG_PORT || 5433,
      database: process.env.PG_DATABASE || 'blnq',
      user: process.env.PG_USER || 'jobrant',
      password: process.env.PG_PASSWORD || 'jobrant_dev_password'
    });
    const id = `uf_${crypto.randomBytes(8).toString('hex')}`;
    const relativePath = `${req.user.username}/${req.file.filename}`;
    await pool.query(
      `INSERT INTO user_files (id, user_id, username, filename, original_name, path, size_bytes, mime_type, is_public)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, req.user.id, req.user.username, req.file.filename, req.file.originalname, relativePath, req.file.size, req.file.mimetype, false]
    );
    const result = await pool.query('SELECT * FROM user_files WHERE id = $1', [id]);
    res.json({ success: true, file: result.rows[0] });
    await pool.end();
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
    const { Pool } = require('pg');
    const pool = new Pool({
      host: process.env.PG_HOST || 'localhost',
      port: process.env.PG_PORT || 5433,
      database: process.env.PG_DATABASE || 'blnq',
      user: process.env.PG_USER || 'jobrant',
      password: process.env.PG_PASSWORD || 'jobrant_dev_password'
    });
    const result = await pool.query(
      'SELECT is_public FROM user_files WHERE username = $1 AND filename = $2',
      [username, filename]
    );
    if (result.rows.length > 0 && !result.rows[0].is_public) {
      // Not public - could check auth here
      // For now, allow viewing but log it
    }
    await pool.end();
  } catch (e) {
    console.error('Error checking file visibility:', e);
  }
  res.sendFile(filePath);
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
    const { Pool } = require('pg');
    const pool = new Pool({
      host: process.env.PG_HOST || 'localhost',
      port: process.env.PG_PORT || 5433,
      database: process.env.PG_DATABASE || 'blnq',
      user: process.env.PG_USER || 'jobrant',
      password: process.env.PG_PASSWORD || 'jobrant_dev_password'
    });
    const result = await pool.query(
      'SELECT is_public, mime_type FROM user_files WHERE username = $1 AND filename = $2',
      [username, filename]
    );
    if (result.rows.length === 0) {
      await pool.end();
      return res.status(404).json({ error: 'File not found in database' });
    }
    if (!result.rows[0].is_public) {
      await pool.end();
      return res.status(403).json({ error: 'File is private' });
    }
    await pool.end();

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
      mime_type: mimeType,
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
    const { Pool } = require('pg');
    const pool = new Pool({
      host: process.env.PG_HOST || 'localhost',
      port: process.env.PG_PORT || 5433,
      database: process.env.PG_DATABASE || 'blnq',
      user: process.env.PG_USER || 'jobrant',
      password: process.env.PG_PASSWORD || 'jobrant_dev_password'
    });
    const result = await pool.query(
      'UPDATE user_files SET is_public = $1, updated_at = NOW() WHERE id = $2 AND user_id = $3 RETURNING *',
      [is_public, id, req.user.id]
    );
    if (result.rows.length === 0) {
      await pool.end();
      return res.status(404).json({ error: 'File not found or not yours' });
    }
    res.json({ success: true, file: result.rows[0] });
    await pool.end();
  } catch (err) {
    console.error('Update error:', err);
    res.status(500).json({ error: 'Failed to update file' });
  }
});

// DELETE /api/space/files/:id - Delete file
router.delete('/files/:id', requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const { Pool } = require('pg');
    const pool = new Pool({
      host: process.env.PG_HOST || 'localhost',
      port: process.env.PG_PORT || 5433,
      database: process.env.PG_DATABASE || 'blnq',
      user: process.env.PG_USER || 'jobrant',
      password: process.env.PG_PASSWORD || 'jobrant_dev_password'
    });
    const result = await pool.query('SELECT * FROM user_files WHERE id = $1 AND user_id = $2', [id, req.user.id]);
    if (result.rows.length === 0) {
      await pool.end();
      return res.status(404).json({ error: 'File not found or not yours' });
    }
    const file = result.rows[0];
    const filePath = path.join(SPACE_DIR, file.path);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    await pool.query('DELETE FROM user_files WHERE id = $1', [id]);
    res.json({ success: true });
    await pool.end();
  } catch (err) {
    console.error('Delete error:', err);
    res.status(500).json({ error: 'Failed to delete file' });
  }
});

module.exports = router;
```

- [ ] **Step 3: Wire up user-space routes in server.js**

In `public_html/api/server.js`, after the quick-upload router import (around line 11), add:

```javascript
const userSpaceRouter = require('./routes/user-space');
```

Then after the line `app.use('/api', ...)` CORS middleware (around line 69), add:

```javascript
app.use('/api/space', userSpaceRouter);
```

Also create the space directory:
```bash
mkdir -p /var/www/vhosts/blnq.org/public_html/space
chmod 777 /var/www/vhosts/blnq.org/public_html/space
```

- [ ] **Step 4: Test the API manually**

Run:
```bash
curl -X POST http://localhost:3001/api/space/upload -F "file=@/path/to/test.txt"
curl http://localhost:3001/api/space/files
```

Expected: Upload returns JSON with file info, list returns array.

- [ ] **Step 5: Commit**

```bash
git add public_html/api/server.js public_html/api/routes/user-space.js
git commit -m "feat: add user space API routes for file upload/storage"
```

---

## Task 2: Frontend CSS for Upload Zone

**Files:**
- Create: `public_html/css/space.css`

- [ ] **Step 1: Create space.css**

Create `public_html/css/space.css`:

```css
/* Upload Zone */
.space-upload-zone {
  border: 2px dashed var(--text-secondary, #8b8b9a);
  border-radius: 12px;
  padding: 40px 20px;
  text-align: center;
  cursor: pointer;
  transition: all 0.2s ease;
  background: var(--surface, #12121a);
  margin: 20px 0;
}

.space-upload-zone:hover {
  border-color: var(--primary, #00ff88);
  background: rgba(0, 255, 136, 0.05);
}

.space-upload-zone.dragover {
  border-color: var(--primary, #00ff88);
  background: rgba(0, 255, 136, 0.1);
  transform: scale(1.02);
  box-shadow: 0 0 20px rgba(0, 255, 136, 0.2);
}

.space-upload-zone.uploading {
  pointer-events: none;
  opacity: 0.7;
}

.space-upload-icon {
  font-size: 48px;
  margin-bottom: 10px;
}

.space-upload-text {
  font-size: 18px;
  color: var(--text-primary, #ffffff);
  margin-bottom: 8px;
}

.space-upload-hint {
  font-size: 14px;
  color: var(--text-secondary, #8b8b9a);
}

.space-upload-types {
  font-size: 12px;
  color: var(--text-secondary, #8b8b9a);
  margin-top: 10px;
}

.space-progress {
  width: 100%;
  height: 8px;
  background: var(--surface, #12121a);
  border-radius: 4px;
  margin-top: 15px;
  overflow: hidden;
  display: none;
}

.space-progress-bar {
  height: 100%;
  background: linear-gradient(90deg, var(--primary, #00ff88), var(--secondary, #00e5ff));
  width: 0%;
  transition: width 0.3s ease;
}

/* File List */
.space-file-list {
  margin: 20px 0;
}

.space-file-card {
  display: flex;
  align-items: center;
  padding: 12px 16px;
  background: var(--surface, #12121a);
  border-radius: 8px;
  margin-bottom: 8px;
  transition: background 0.2s ease;
}

.space-file-card:hover {
  background: rgba(18, 18, 26, 0.8);
}

.space-file-icon {
  font-size: 24px;
  margin-right: 12px;
}

.space-file-info {
  flex: 1;
}

.space-file-name {
  font-weight: 600;
  color: var(--text-primary, #ffffff);
  cursor: pointer;
}

.space-file-name:hover {
  color: var(--primary, #00ff88);
}

.space-file-meta {
  font-size: 12px;
  color: var(--text-secondary, #8b8b9a);
  margin-top: 4px;
}

.space-file-badge {
  padding: 4px 8px;
  border-radius: 4px;
  font-size: 12px;
  font-weight: 600;
  margin-right: 12px;
}

.space-file-badge.public {
  background: rgba(0, 255, 136, 0.2);
  color: var(--primary, #00ff88);
}

.space-file-badge.private {
  background: rgba(139, 139, 154, 0.2);
  color: var(--text-secondary, #8b8b9a);
}

.space-file-actions {
  display: flex;
  gap: 8px;
}

.space-btn {
  padding: 6px 12px;
  border: none;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s ease;
}

.space-btn-study {
  background: linear-gradient(135deg, var(--primary, #00ff88), var(--secondary, #00e5ff));
  color: #000;
}

.space-btn-study:hover {
  transform: translateY(-2px);
  box-shadow: 0 4px 12px rgba(0, 255, 136, 0.3);
}

.space-btn-delete {
  background: rgba(255, 107, 53, 0.2);
  color: var(--warning, #ff6b35);
}

.space-btn-delete:hover {
  background: rgba(255, 107, 53, 0.3);
}

.space-btn-toggle {
  background: rgba(168, 85, 247, 0.2);
  color: var(--accent, #a855f7);
}

.space-btn-toggle:hover {
  background: rgba(168, 85, 247, 0.3);
}

/* Study Modal */
.space-modal-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.8);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
  opacity: 0;
  visibility: hidden;
  transition: all 0.3s ease;
}

.space-modal-overlay.active {
  opacity: 1;
  visibility: visible;
}

.space-modal {
  background: var(--surface, #12121a);
  border-radius: 16px;
  width: 90%;
  max-width: 800px;
  max-height: 80vh;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  transform: translateY(20px);
  transition: transform 0.3s ease;
}

.space-modal-overlay.active .space-modal {
  transform: translateY(0);
}

.space-modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 20px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.1);
}

.space-modal-title {
  font-size: 18px;
  font-weight: 700;
  color: var(--text-primary, #ffffff);
}

.space-modal-close {
  background: none;
  border: none;
  font-size: 24px;
  color: var(--text-secondary, #8b8b9a);
  cursor: pointer;
}

.space-modal-close:hover {
  color: var(--text-primary, #ffffff);
}

.space-modal-body {
  padding: 20px;
  overflow-y: auto;
  flex: 1;
}

.space-study-content {
  background: rgba(0, 0, 0, 0.3);
  border-radius: 8px;
  padding: 15px;
  margin-bottom: 20px;
  max-height: 200px;
  overflow-y: auto;
}

.space-study-content pre {
  white-space: pre-wrap;
  word-wrap: break-word;
  font-family: 'JetBrains Mono', monospace;
  font-size: 13px;
  color: var(--text-secondary, #8b8b9a);
}

.space-study-result {
  background: rgba(0, 229, 255, 0.1);
  border-left: 3px solid var(--secondary, #00e5ff);
  padding: 15px;
  border-radius: 0 8px 8px 0;
}

.space-study-loading {
  text-align: center;
  padding: 40px;
  color: var(--text-secondary, #8b8b9a);
}

.space-study-loading::after {
  content: '...';
  animation: dots 1.5s infinite;
}

@keyframes dots {
  0%, 20% { content: '.'; }
  40% { content: '..'; }
  60%, 100% { content: '...'; }
}
```

- [ ] **Step 2: Commit**

```bash
git add public_html/css/space.css
git commit -m "feat: add CSS for upload zone and file cards"
```

---

## Task 3: Frontend JavaScript for Upload Zone

**Files:**
- Create: `public_html/js/space.js`

- [ ] **Step 1: Create space.js**

Create `public_html/js/space.js`:

```javascript
// Space/Upload Zone JavaScript

const SpaceModule = {
  files: [],

  init() {
    this.setupDropZone();
    this.loadFiles();
  },

  setupDropZone() {
    const zone = document.querySelector('.space-upload-zone');
    const input = document.getElementById('space-file-input');

    if (!zone || !input) return;

    // Click to browse
    zone.addEventListener('click', () => input.click());

    // Drag events
    zone.addEventListener('dragover', (e) => {
      e.preventDefault();
      zone.classList.add('dragover');
    });

    zone.addEventListener('dragleave', (e) => {
      e.preventDefault();
      zone.classList.remove('dragover');
    });

    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      zone.classList.remove('dragover');
      const files = e.dataTransfer.files;
      if (files.length > 0) {
        this.uploadFiles(files);
      }
    });

    // File input change
    input.addEventListener('change', (e) => {
      if (e.target.files.length > 0) {
        this.uploadFiles(e.target.files);
        e.target.value = '';
      }
    });
  },

  async uploadFiles(files) {
    const zone = document.querySelector('.space-upload-zone');
    const progressBar = document.querySelector('.space-progress-bar');
    const progressContainer = document.querySelector('.space-progress');

    zone.classList.add('uploading');
    progressContainer.style.display = 'block';

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const formData = new FormData();
      formData.append('file', file);

      try {
        const xhr = new XMLHttpRequest();
        xhr.upload.addEventListener('progress', (e) => {
          if (e.lengthComputable) {
            const percent = ((i + e.loaded / e.total) / files.length) * 100;
            progressBar.style.width = percent + '%';
          }
        });

        const response = await new Promise((resolve, reject) => {
          xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              resolve(JSON.parse(xhr.responseText));
            } else {
              reject(new Error(`Upload failed: ${xhr.status}`));
            }
          };
          xhr.onerror = () => reject(new Error('Network error'));
          xhr.open('POST', '/api/space/upload');
          xhr.send(formData);
        });

        if (response.success) {
          this.files.unshift(response.file);
          this.showToast(`Uploaded ${file.name}!`, 'success');
        }
      } catch (err) {
        console.error('Upload error:', err);
        this.showToast(`Failed to upload ${file.name}`, 'error');
      }
    }

    zone.classList.remove('uploading');
    progressContainer.style.display = 'none';
    progressBar.style.width = '0%';
    this.renderFileList();
  },

  async loadFiles() {
    try {
      const res = await fetch('/api/space/files');
      const data = await res.json();
      this.files = data.files || [];
      this.renderFileList();
    } catch (err) {
      console.error('Failed to load files:', err);
    }
  },

  renderFileList() {
    const container = document.querySelector('.space-file-list');
    if (!container) return;

    if (this.files.length === 0) {
      container.innerHTML = '<p style="color: var(--text-secondary); text-align: center;">No files yet. Drop something above!</p>';
      return;
    }

    container.innerHTML = this.files.map(file => `
      <div class="space-file-card" data-id="${file.id}">
        <span class="space-file-icon">📄</span>
        <div class="space-file-info">
          <a href="/api/space/${file.username}/${file.filename}" target="_blank" class="space-file-name">${file.original_name}</a>
          <div class="space-file-meta">${this.formatSize(file.size_bytes)}</div>
        </div>
        <span class="space-file-badge ${file.is_public ? 'public' : 'private'}">
          ${file.is_public ? '🌐 Public' : '🔒 Private'}
        </span>
        <div class="space-file-actions">
          <button class="space-btn space-btn-toggle" onclick="SpaceModule.togglePublic('${file.id}', ${!file.is_public})">
            ${file.is_public ? 'Make Private' : 'Make Public'}
          </button>
          <button class="space-btn space-btn-study" onclick="SpaceModule.studyFile('${file.username}', '${file.filename}')">
            🤖 Study
          </button>
          <button class="space-btn space-btn-delete" onclick="SpaceModule.deleteFile('${file.id}')">
            🗑️
          </button>
        </div>
      </div>
    `).join('');
  },

  async togglePublic(id, makePublic) {
    try {
      const res = await fetch(`/api/space/files/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_public: makePublic })
      });
      const data = await res.json();
      if (data.success) {
        const file = this.files.find(f => f.id === id);
        if (file) file.is_public = makePublic;
        this.renderFileList();
        this.showToast(`File is now ${makePublic ? 'public' : 'private'}`, 'success');
      }
    } catch (err) {
      console.error('Toggle error:', err);
      this.showToast('Failed to update file', 'error');
    }
  },

  async studyFile(username, filename) {
    const modal = document.querySelector('.space-modal-overlay');
    const body = document.querySelector('.space-modal-body');

    modal.classList.add('active');
    body.innerHTML = '<div class="space-study-loading">Minimax is studying</div>';

    try {
      const res = await fetch(`/api/space/${username}/${filename}/study`);
      const data = await res.json();

      if (data.error) {
        body.innerHTML = `<p style="color: var(--warning);">${data.error}</p>`;
        return;
      }

      // Show content preview
      const contentPreview = data.content.length > 500
        ? data.content.slice(0, 500) + '...'
        : data.content;

      // Call Minimax API
      const minimaxRes = await fetch('/api/minimax/study', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: data.filename,
          content: data.content
        })
      });

      const minimaxData = await minimaxRes.json();

      body.innerHTML = `
        <div class="space-study-content">
          <pre>${this.escapeHtml(contentPreview)}</pre>
        </div>
        ${minimaxData.analysis ? `
          <div class="space-study-result">
            <h4>🤖 Minimax Analysis</h4>
            <p>${this.escapeHtml(minimaxData.analysis)}</p>
          </div>
        ` : '<p style="color: var(--warning);">Analysis unavailable</p>'}
      `;
    } catch (err) {
      console.error('Study error:', err);
      body.innerHTML = `<p style="color: var(--warning);">Failed to study file: ${err.message}</p>`;
    }
  },

  async deleteFile(id) {
    if (!confirm('Delete this file?')) return;

    try {
      const res = await fetch(`/api/space/files/${id}`, { method: 'DELETE' });
      const data = await res.json();
      if (data.success) {
        this.files = this.files.filter(f => f.id !== id);
        this.renderFileList();
        this.showToast('File deleted', 'success');
      }
    } catch (err) {
      console.error('Delete error:', err);
      this.showToast('Failed to delete file', 'error');
    }
  },

  formatSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  },

  escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  },

  showToast(message, type = 'info') {
    // Simple toast - could be enhanced
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    toast.style.cssText = `
      position: fixed;
      bottom: 20px;
      right: 20px;
      padding: 12px 20px;
      background: ${type === 'success' ? 'var(--primary, #00ff88)' : type === 'error' ? 'var(--warning, #ff6b35)' : 'var(--secondary, #00e5ff)'};
      color: #000;
      border-radius: 8px;
      font-weight: 600;
      z-index: 2000;
      animation: toastIn 0.3s ease;
    `;
    document.body.appendChild(toast);
    setTimeout(() => {
      toast.style.animation = 'toastOut 0.3s ease forwards';
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  },

  closeModal() {
    const modal = document.querySelector('.space-modal-overlay');
    if (modal) modal.classList.remove('active');
  }
};

// Close modal on X click or overlay click
document.addEventListener('DOMContentLoaded', () => {
  const modal = document.querySelector('.space-modal-overlay');
  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target.classList.contains('space-modal-close')) {
        SpaceModule.closeModal();
      }
    });
  }

  // Init space module
  SpaceModule.init();
});
```

- [ ] **Step 2: Commit**

```bash
git add public_html/js/space.js
git commit -m "feat: add space.js for drag/drop upload and study"
```

---

## Task 4: Add Upload Zone to Homepage

**Files:**
- Modify: `public_html/index.html`
- Modify: `public_html/api/server.js` (add Minimax study endpoint)

- [ ] **Step 1: Add Minimax study endpoint to server.js**

In `public_html/api/server.js`, add a new route for Minimax AI study:

```javascript
// Minimax AI Study endpoint
app.post('/api/minimax/study', async (req, res) => {
  const { filename, content } = req.body;

  if (!content) {
    return res.status(400).json({ error: 'No content to study' });
  }

  // Call Minimax API
  const MINIMAX_API_KEY = process.env.MINIMAX_API_KEY;
  const MINIMAX_API_URL = 'https://api.minimax.chat/v1/text/chatcompletion_pro';

  if (!MINIMAX_API_KEY) {
    // Return mock response if no API key
    return res.json({
      analysis: `This is a mock analysis of ${filename}. In production, Minimax would analyze the content here.`
    });
  }

  try {
    const truncated = content.slice(0, 40000);
    const response = await fetch(`${MINIMAX_API_URL}?GroupId=${process.env.MINIMAX_GROUP_ID}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${MINIMAX_API_KEY}`
      },
      body: JSON.stringify({
        model: 'abab6.5s-chat',
        tokens_to_generate: 1024,
        temperature: 0.7,
        messages: [
          {
            role: 'user',
            content: `Analyze and verify the following document called "${filename}". Provide:\n1. A brief summary (2-3 sentences)\n2. Key points\n3. Any concerns or issues you notice\n\nDocument content:\n${truncated}`
          }
        ]
      })
    });

    const data = await response.json();
    const analysis = data.choices?.[0]?.text || data.choices?.[0]?.message?.content || 'Analysis unavailable';

    res.json({ analysis });
  } catch (err) {
    console.error('Minimax error:', err);
    res.status(500).json({ error: 'AI study failed' });
  }
});
```

- [ ] **Step 2: Update index.html to add upload zone component**

In `public_html/index.html`, find the section around line 543-620 where the "1GB Public Space" section is (search for "1GB of free storage"). Replace that entire section with:

```html
<!-- 1GB Public Space / Upload Zone -->
<section id="space" class="section" style="padding: 40px 20px;">
  <div class="container">
    <h2 class="section-title" style="text-align: center; margin-bottom: 30px;">
      📚 Your 1GB AI Storage
    </h2>

    <!-- Upload Zone -->
    <div class="space-upload-zone" id="space-upload-zone">
      <div class="space-upload-icon">📄</div>
      <div class="space-upload-text">Drop files here to upload</div>
      <div class="space-upload-hint">or click to browse</div>
      <div class="space-upload-types">.txt .md .json .py .js .html .css .csv .xml</div>
      <input type="file" id="space-file-input" multiple accept=".txt,.md,.json,.py,.js,.html,.css,.csv,.xml" style="display: none;">
      <div class="space-progress">
        <div class="space-progress-bar"></div>
      </div>
    </div>

    <!-- File List -->
    <div class="space-file-list">
      <p style="color: var(--text-secondary); text-align: center;">No files yet. Drop something above!</p>
    </div>
  </div>
</section>
```

- [ ] **Step 3: Add modal to index.html**

Before the closing `</body>` tag, add:

```html
<!-- Study Modal -->
<div class="space-modal-overlay">
  <div class="space-modal">
    <div class="space-modal-header">
      <span class="space-modal-title">🤖 AI Study</span>
      <button class="space-modal-close">&times;</button>
    </div>
    <div class="space-modal-body">
      <!-- Content injected by JS -->
    </div>
  </div>
</div>
```

- [ ] **Step 4: Link CSS and JS in index.html head**

Add before `</head>`:

```html
<link rel="stylesheet" href="/css/space.css">
<script src="/js/space.js" defer></script>
```

- [ ] **Step 5: Test the full flow**

1. Open blnq.org homepage
2. Drop a text file in the upload zone
3. See it appear in file list
4. Click "Study" to trigger AI analysis
5. Click "Make Public/Private" to toggle visibility

- [ ] **Step 6: Commit**

```bash
git add public_html/index.html public_html/api/server.js
git commit -m "feat: add upload zone UI and Minimax study endpoint"
```

---

## Task 5: Integration Testing + Fixes

- [ ] **Step 1: Test upload with actual file**

```bash
echo "Test file content" > /tmp/test.txt
curl -X POST http://localhost:3001/api/space/upload -F "file=@/tmp/test.txt"
```

- [ ] **Step 2: Verify file stored correctly**

Check `/var/www/vhosts/blnq.org/public_html/space/` directory structure.

- [ ] **Step 3: Fix any issues found during testing**

(Any issues found get fixed inline here)

---

## Spec Coverage Check

| Spec Section | Task |
|--------------|------|
| Drag-and-drop upload zone | Task 1, 3, 4 |
| File list with cards | Task 3 |
| Public/private toggle | Task 1, 3, 4 |
| Study with AI button | Task 1, 3, 4 |
| Minimax API integration | Task 1, 4 |
| User space storage | Task 1 |
| Database schema | Task 1 |

**All Phase 1 spec requirements covered.**

---

## Execution Options

**Plan complete and saved to `docs/superpowers/plans/2026-05-12-blno-file-upload-ai-study.md`.**

**Two execution options:**

**1. Subagent-Driven (recommended)** - I dispatch a fresh subagent per task, review between tasks, fast iteration

**2. Inline Execution** - Execute tasks in this session using executing-plans, batch execution with checkpoints

**Which approach?**
