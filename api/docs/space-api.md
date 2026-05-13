# BLNQ Space API Documentation

## Overview

The Space API provides 1GB of AI storage per user. Upload text files, make them public for AI study, and get AI-powered analysis.

## Base URL

```
http://localhost:3099/api
```

## Authentication

Most endpoints work without authentication (development mode). The `username` defaults to `anonymous` based on IP address.

## Endpoints

### Upload File

Upload a text file to your user space.

```
POST /api/space/upload
Content-Type: multipart/form-data
```

**Parameters:**
- `file` (required): The file to upload

**Response:**
```json
{
  "success": true,
  "file": {
    "id": "uf_abc123",
    "username": "anonymous",
    "filename": "abc123_test.txt",
    "original_name": "test.txt",
    "path": "anonymous/abc123_test.txt",
    "size_bytes": 1234,
    "mime_type": "text/plain",
    "is_public": false,
    "created_at": "2026-05-13T00:00:00.000Z"
  }
}
```

**Example:**
```bash
curl -X POST http://localhost:3099/api/space/upload -F "file=@test.txt"
```

---

### List My Files

List all files in your user space.

```
GET /api/space/files
```

**Response:**
```json
{
  "files": [
    {
      "id": "uf_abc123",
      "username": "anonymous",
      "filename": "abc123_test.txt",
      "original_name": "test.txt",
      "path": "anonymous/abc123_test.txt",
      "size_bytes": 1234,
      "mime_type": "text/plain",
      "is_public": true,
      "created_at": "2026-05-13T00:00:00.000Z"
    }
  ]
}
```

---

### Download File

Download a file by username and filename.

```
GET /api/space/:username/:filename
```

**Note:** Private files can only be downloaded by their owner.

**Example:**
```bash
curl http://localhost:3099/api/space/anonymous/abc123_test.txt
```

---

### Get File for AI Study

Get file content for AI analysis. **File must be public.**

```
GET /api/space/:username/:filename/study
```

**Response:**
```json
{
  "content": "File content here...",
  "filename": "abc123_test.txt",
  "analyzed_at": "2026-05-13T00:00:00.000Z"
}
```

**Error (if private):**
```json
{
  "error": "File is private"
}
```

---

### AI Study with Minimax

Get AI analysis of a public file. First call `/study` to get content, then call this endpoint.

```
POST /api/minimax/study
Content-Type: application/json
```

**Request Body:**
```json
{
  "filename": "report.txt",
  "content": "The document content to analyze..."
}
```

**Response:**
```json
{
  "analysis": "This is a mock analysis of report.txt. In production, Minimax would analyze the content here."
}
```

**Example:**
```bash
curl -X POST http://localhost:3099/api/minimax/study \
  -H "Content-Type: application/json" \
  -d '{"filename":"report.txt","content":"Financial data for Q1..."}'
```

---

### Toggle Public/Private

Change file visibility.

```
PATCH /api/space/files/:id
Content-Type: application/json
```

**Request Body:**
```json
{
  "is_public": true
}
```

**Response:**
```json
{
  "success": true,
  "file": { ... }
}
```

---

### Delete File

Delete a file from your user space.

```
DELETE /api/space/files/:id
```

**Response:**
```json
{
  "success": true
}
```

---

## File Types

Allowed file extensions:
- `.txt` - Plain text
- `.md` - Markdown
- `.json` - JSON
- `.csv` - CSV data
- `.xml` - XML
- `.html` - HTML
- `.css` - CSS
- `.js` - JavaScript
- `.py` - Python
- `.pdf` - PDF (stored but not yet analyzed)

**Max file size:** 10MB

---

## Storage Location

Files are stored at:
```
/var/www/vhosts/blnq.org/public_html/space/{username}/{filename}
```

---

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | 3001 | Server port |
| `PG_PORT` | 5432 | PostgreSQL port |
| `SPACE_DIR` | `/var/www/vhosts/blnq.org/public_html/space` | File storage directory |
| `MINIMAX_API_KEY` | (none) | Minimax API key for real AI analysis |
| `MINIMAX_GROUP_ID` | (none) | Minimax Group ID |
