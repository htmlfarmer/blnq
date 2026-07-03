# Semantic Triples for Files — Design Specification

## Overview

This feature extracts Subject → Predicate → Object triples from uploaded files and file metadata, enriching the knowledge graph with rich, interconnected facts. Triples are derived from both metadata (instant, at upload) and AI analysis (async), enabling colorful, dense graph visualizations and powerful file search.

---

## 1. Database Schema

**New table: `semantic_triples`**

```sql
CREATE TABLE semantic_triples (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  file_id VARCHAR(255) NOT NULL,
  file_type VARCHAR(50) NOT NULL,           -- 'user_file' or 'quick_upload'
  subject TEXT NOT NULL,
  predicate TEXT NOT NULL,
  object TEXT NOT NULL,
  source VARCHAR(20) NOT NULL,              -- 'metadata' or 'ai'
  confidence FLOAT,                          -- NULL for metadata, 0.0-1.0 for ai
  triple_type VARCHAR(50),                  -- 'factual', 'semantic', 'entity', 'topic'
  created_at TIMESTAMP DEFAULT NOW(),

  UNIQUE(file_id, subject, predicate, object, source)
);

CREATE INDEX idx_triples_file_id ON semantic_triples(file_id);
CREATE INDEX idx_triples_subject ON semantic_triples(subject);
CREATE INDEX idx_triples_object ON semantic_triples(object);
CREATE INDEX idx_triples_type ON semantic_triples(triple_type);
```

**Metadata-derived triples (6 facts per file):**

| Subject | Predicate | Object | Example |
|---------|-----------|--------|---------|
| filename | has_extension | .pdf | "report.pdf" → has_extension → ".pdf" |
| filename | has_size_bytes | 1024000 | "report.pdf" → has_size_bytes → "1024000" |
| filename | uploaded_by | username | "report.pdf" → uploaded_by → "john_doe" |
| filename | uploaded_at | 2026-07-03 | "report.pdf" → uploaded_at → "2026-07-03" |
| filename | has_mime_type | application/pdf | "report.pdf" → has_mime_type → "application/pdf" |
| filename | is_public | true/false | "report.pdf" → is_public → "true" |

**AI-generated triples (async, variable count):**

| Triple Type | Predicate | Example |
|-------------|-----------|---------|
| entity | contains_entity | "report.pdf" → contains_entity → "climate change" |
| topic | contains_topic | "report.pdf" → contains_topic → "environmental science" |
| semantic | related_to | "report.pdf" → related_to → "emissions data" |
| skill | teaches_skill | "tutorial.pdf" → teaches_skill → "Python" |
| concept | expresses_concept | "article.pdf" → expresses_concept → "sustainability" |

---

## 2. API Design

### New Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/triples/file/:fileId` | Get all triples for a file |
| GET | `/api/triples/search?q=python` | Search triples by subject/predicate/object |
| GET | `/api/triples/stats` | Aggregate stats on triples |
| POST | `/api/triples/generate/:fileId` | Manually trigger AI generation |
| DELETE | `/api/triples/file/:fileId` | Clear triples for a file |

### Response Format — GET /api/triples/file/:fileId

```json
{
  "fileId": "uf_abc123",
  "triples": [
    {
      "id": "uuid",
      "subject": "report.pdf",
      "predicate": "has_extension",
      "object": ".pdf",
      "source": "metadata",
      "confidence": null,
      "triple_type": "factual"
    },
    {
      "id": "uuid",
      "subject": "report.pdf",
      "predicate": "contains_topic",
      "object": "climate change",
      "source": "ai",
      "confidence": 0.92,
      "triple_type": "topic"
    }
  ],
  "counts": { "total": 15, "metadata": 6, "ai": 9 }
}
```

### Endpoints to Update

- `POST /api/quick/upload` — Generate metadata triples after upload
- `POST /api/space/upload` — Generate metadata triples + queue AI analysis
- `GET /api/graph/node/:id` — Include triples when returning file nodes
- `POST /api/graph/study-entities` — Save AI entities as triples

---

## 3. Processing Flow

### Upload Flow (User Space — Hybrid Approach)

```
1. User uploads file via POST /api/space/upload
2. File saved to disk, metadata stored in user_files
3. IMMEDIATE (sync): Generate metadata triples
   → Insert 6 triples per file (extension, size, mime, user, date, public flag)
4. Queue AI analysis job (async)
   → Use existing /api/study/analyze-upload pattern
   → Extract text from file (convert if needed)
   → Send to Ollama for triple extraction
   → Parse and store AI triples with confidence scores
5. Return upload response (includes triple generation status)
```

### Quick Upload Flow (Anonymous)

```
1. Anonymous user uploads via POST /api/quick/upload
2. File saved, metadata in quick_uploads
3. IMMEDIATE (sync): Generate metadata triples
   → Same pattern, IP hash as uploader identifier
4. Queue AI analysis if file > 0 bytes
5. Return response
```

### File Conversion Strategy

| Extension | Conversion Method |
|-----------|-------------------|
| .pdf | Existing `pdf()` extraction |
| .docx | `docx2txt` or `unoconv` |
| .xlsx | `xlsx` npm package |
| .pptx | `mammoth` + xml parsing |
| Images | `tesseract` OCR for text |
| Audio/Video | `whisper` for transcript |
| Other binary | Attempt text extraction, mark as `unprocessed` if fails |

---

## 4. Knowledge Graph Integration

### Triple → Graph Mapping

Each triple becomes labeled edges in the graph:

```
File Node (file_uf_abc123)
    │
    ├── has_extension ──────────→ ".pdf" (literal)
    ├── has_size_bytes ────────→ "1024000" (literal)
    ├── uploaded_by ───────────→ "user_johndoe" (user node)
    ├── contains_topic ─────────→ "climate_change" (ai_entity:topic node)
    ├── teaches_skill ──────────→ "Python" (ai_entity:skill node)
    └── contains_entity ────────→ "IPCC" (ai_entity:entity node)
```

### Graph API Changes

- `GET /api/graph/node/:id` — When node is a file, include its triples
- `GET /api/graph` — Add optional `?includeTriples=true` param
- New relationship types: `contains_topic`, `teaches_skill`, `contains_entity`, `expresses_concept`, `related_to`

### Triple Types → Graph Entity Types

| Triple Type | Graph Node Type |
|-------------|-----------------|
| factual | Stored as literal properties on file node |
| entity | `ai_entity:entity:{name}` |
| topic | `ai_entity:topic:{name}` |
| skill | `ai_entity:skill:{name}` |
| concept | `ai_entity:concept:{name}` |
| semantic | Custom relations via `graph_relations` |

### Auto-Generated Connections

AI triples auto-generate `related_to` edges between files with shared entities (Jaccard similarity > 0.15, existing pattern in `findFileConnections`).

---

## 5. Visual Design

### Graph Appearance

**Node Colors by Type:**
| Type | Color | Hex |
|------|-------|-----|
| Files | Teal | #4ECDC4 |
| Users | Coral | #FF6B6B |
| AI Entities (skills) | Mint | #95E1D3 |
| AI Entities (topics) | Salmon | #F38181 |
| AI Entities (concepts) | Lavender | #AA96DA |
| AI Entities (entities) | Golden | #FFD93D |
| Metadata literals | Soft Gray | #AAAAAA |

**Edge Colors by Source:**
| Source | Style |
|--------|-------|
| Metadata triples | Gray (#AAAAAA), dashed |
| AI triples | Gradient from subject color to object color |

**Edge Thickness:** Scaled by confidence (AI triples only). Higher confidence = thicker edge.

**Animations:**
- New nodes pulse briefly on add
- New edges fade in
- Hover effects on nodes and edges

**Labels:**
- Predicate text displayed on edge labels
- File nodes show filename truncated to 20 chars

### Connection Density

- AI triples auto-generate `related_to` edges between files with shared entities
- Minimum 3 connections per file before showing in main graph view
- Hub files (many connections) displayed with glow effect
- Orphan files (no triples yet) shown dimmed

---

## 6. Success Criteria

1. Every uploaded file has 6 metadata triples within 1 second of upload
2. AI triples generated within 30 seconds of upload (when Ollama available)
3. Graph visualization shows colorful, labeled edges between nodes
4. Search finds files by any subject, predicate, or object term
5. Files with shared AI entities automatically connect in graph
6. Triple count visible in graph stats
