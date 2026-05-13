# BLNQ File Upload + AI Study Zone

## Date: 2026-05-12

## Status: Approved

---

## 1. Concept & Vision

Dead-simple file upload + AI study interface on the BLNQ homepage. Users drag-and-drop text/PDF files, which are stored in their personal 1GB space. Any file marked public can be instantly studied by AIs (starting with Minimax). The focus is on frictionless workflow: drop → upload → study.

---

## 2. Frontend Design

### Homepage Header Upload Zone

**Location:** Prominent section below nav bar, above fold on homepage

**Visual:**
```
┌─────────────────────────────────────────────────────────────┐
│  [Logo]  Q&A  1GB Space  Tasks      [Ask ❓] [Review] [👤]  │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│   ┌─────────────────────────────────────────────────────┐   │
│   │     📄 DROP FILES HERE TO UPLOAD                     │   │
│   │     or click to browse                               │   │
│   │     .txt .md .pdf .json .py .js .html .css .csv      │   │
│   └─────────────────────────────────────────────────────┘   │
│                                                             │
│   Recent uploads: soul.md (public) | report.pdf (private)   │
│   [🔓 Make Public] [🔒 Make Private] [🤖 Study with AI]      │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

### Drag-and-Drop States

| State | Visual Feedback |
|-------|----------------|
| Default | Drop zone with dashed border, muted colors |
| Drag over | Border glows green (#00ff88), zone expands slightly, "Release to upload" text |
| Uploading | Progress bar inside zone, file name shown |
| Error | Red border, error message |
| Complete | Toast notification, file appears in list |

### File Card

```
┌─────────────────────────────────────────────────────────────┐
│ 📄 report.pdf          2.4 MB   🔒 Private   [Study] [Delete]│
└─────────────────────────────────────────────────────────────┘
```

- Click filename to download/view
- Toggle public/private via button
- "Study" button triggers AI analysis
- "Delete" removes file (with confirmation)

### Study Modal/Panel

When user clicks "Study" on a file:
1. Modal slides in showing file content (text) or PDF preview
2. "Studying..." loading state with Minimax thinking animation
3. Minimax's analysis appears in a chat-like format
4. User can ask follow-up questions about the file

---

## 3. Backend: User Space API

### Storage Structure

```
/var/www/vhosts/blnq.org/public_html/space/
  └── {username}/
      ├── soul.md
      ├── memory.md
      └── context/
          └── project-notes.md
```

### Database Schema

```sql
CREATE TABLE user_files (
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
);

CREATE INDEX idx_user_files_user ON user_files(user_id);
CREATE INDEX idx_user_files_public ON user_files(is_public);
```

### API Endpoints

| Method | Endpoint | Description | Auth |
|--------|----------|-------------|------|
| POST | `/api/space/upload` | Upload file | Required |
| GET | `/api/space/files` | List user's files | Required |
| GET | `/api/space/{username}/{filename}` | Download/view file | Public if file is_public |
| GET | `/api/space/{username}/{filename}/study` | AI studies file | Public if file is_public |
| PATCH | `/api/space/files/{id}` | Update public/private | Required (owner) |
| DELETE | `/api/space/files/{id}` | Delete file | Required (owner) |

### Endpoints Detail

**POST /api/space/upload**
- Body: `multipart/form-data` with `file` field
- Response: `{ success: true, file: { id, filename, size, is_public } }`
- Max file size: 10MB
- Allowed types: `.txt, .md, .pdf, .json, .py, .js, .html, .css, .csv, .xml`

**GET /api/space/{username}/{filename}/study**
- Returns file content as `{ content: "...", analyzed_at: "...", filename: "..." }`
- For text: returns raw content
- For PDF: extracts text, returns as plain text
- Rate limited: 10 requests/minute per IP

**PATCH /api/space/files/{id}**
- Body: `{ is_public: true/false }`
- Response: `{ success: true, file: { ... } }`

---

## 4. AI Integration

### Minimax Study Flow

1. User clicks "Study" on a public file
2. Frontend calls `GET /api/space/{username}/{filename}/study`
3. Backend extracts text content (PDF → text via pdf-parse)
4. Backend sends content to Minimax API with prompt: "Analyze and verify this document"
5. Response displayed in modal

### Minimax API Call

```
POST https://api.minimax.chat/v1/text/chatcompletion_pro?
  Body: {
    model: "abab6.5s-chat",
    messages: [{
      role: "user",
      content: "Analyze and verify the following document. Provide a summary, key points, and any concerns:\n\n{doc_content}"
    }]
  }
```

---

## 5. Component Inventory

### Upload Drop Zone
- States: default, dragover, uploading, error, complete
- Click triggers hidden file input
- Shows accepted file types

### File Card
- Shows: icon, filename, size, public/private badge
- Actions: Study, Delete, toggle visibility
- Hover: subtle highlight

### Study Modal
- Header: filename + close button
- Body: file content preview + AI analysis
- Loading state with animation
- Error state with retry button

### Toast Notifications
- Success (green): "File uploaded!"
- Error (red): "Upload failed: {reason}"
- Info (blue): "Study complete"

---

## 6. Technical Notes

### Dependencies
- `pdf-parse` for PDF text extraction
- `multer` for file uploads (already in use)
- Minimax SDK or direct fetch for AI calls

### Security
- Files validated by MIME type server-side
- Path traversal prevention (no `../` in filenames)
- Rate limiting on study endpoint
- User can only delete/modify own files

### Performance
- Large PDFs processed async
- Study results cached briefly (5 min)
- CDN for static file serving

---

## 7. Scope for Implementation

**Phase 1 (This Build):**
- Frontend: upload zone + file list + study button
- Backend: user space API with basic CRUD
- AI: Minimax study call (text files first, PDF later)
- Public/private toggle

**Phase 2 (Future):**
- PDF text extraction
- Chat interface for follow-up questions
- Enhanced AI analysis types
