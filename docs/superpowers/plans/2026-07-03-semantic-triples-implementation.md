# Semantic Triples Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add semantic triples (Subject → Predicate → Object) to all uploaded files, deriving metadata triples instantly and AI-generated triples asynchronously, enriching the knowledge graph with colorful, dense connections.

**Architecture:**
1. New `semantic_triples` table stores all triples with source (metadata/ai), confidence, and type
2. New `tripleService.js` handles triple generation and AI analysis
3. New `/api/triples/*` routes expose triple CRUD operations
4. Existing upload flows updated to generate metadata triples synchronously and queue AI analysis
5. Graph visualization updated with colorful node/edge styling and auto-generated connections

**Tech Stack:** Node.js/Express, PostgreSQL, Ollama (existing), Cytoscape.js (existing)

---

## File Structure

```
api/
├── server.js                              # MODIFY: Add semantic_triples table init, register triplesRouter
├── routes/
│   ├── triples.js                         # CREATE: New triples API endpoints
│   ├── quick-upload.js                   # MODIFY: Generate metadata triples on upload
│   ├── user-space.js                     # MODIFY: Generate metadata triples + queue AI on upload
│   └── graph.js                          # MODIFY: Include triples in graph responses
├── services/
│   ├── tripleService.js                   # CREATE: Triple generation logic
│   └── graphService.js                   # MODIFY: Add triple-aware methods, new relationship types
```

---

## Task 1: Database Schema — Add `semantic_triples` Table

**Files:**
- Modify: `api/server.js:34-201` (initDb function)

- [ ] **Step 1: Add semantic_triples table creation in initDb**

Insert after the graph_relations table creation (~line 198):

```javascript
  // Semantic triples table for file facts
  await query(`
    CREATE TABLE IF NOT EXISTS semantic_triples (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      file_id VARCHAR(255) NOT NULL,
      file_type VARCHAR(50) NOT NULL,
      subject TEXT NOT NULL,
      predicate TEXT NOT NULL,
      object TEXT NOT NULL,
      source VARCHAR(20) NOT NULL,
      confidence FLOAT,
      triple_type VARCHAR(50),
      created_at TIMESTAMP DEFAULT NOW(),
      UNIQUE(file_id, subject, predicate, object, source)
    )
  `);

  // Add indexes if they don't exist
  try {
    await query(`CREATE INDEX IF NOT EXISTS idx_triples_file_id ON semantic_triples(file_id)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_triples_subject ON semantic_triples(subject)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_triples_object ON semantic_triples(object)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_triples_type ON semantic_triples(triple_type)`);
  } catch (e) { /* ignore */ }
```

- [ ] **Step 2: Verify server starts without errors**

Run: `node api/server.js`
Expected: Console shows "Database initialized" without errors

- [ ] **Step 3: Commit**

```bash
git add api/server.js
git commit -m "feat: add semantic_triples table to database schema

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 2: Create tripleService.js — Triple Generation Logic

**Files:**
- Create: `api/services/tripleService.js`

- [ ] **Step 1: Create the triple service with metadata triple generation**

```javascript
const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.PG_HOST || 'localhost',
  port: process.env.PG_PORT || 5432,
  database: process.env.PG_DATABASE || 'postgres',
  user: process.env.PG_USER || 'postgres',
  password: process.env.PG_PASSWORD || 'postgres'
});

async function query(text, params) {
  const result = await pool.query(text, params);
  return result;
}

/**
 * Generate metadata-derived triples for a file
 * @param {Object} file - File object with id, filename, original_name, size_bytes, mime_type, username, is_public, created_at
 * @param {string} fileType - 'user_file' or 'quick_upload'
 * @returns {Array} Array of triple objects
 */
function generateMetadataTriples(file, fileType) {
  const triples = [];
  const filename = file.original_name || file.filename;

  // has_extension
  const ext = '.' + (filename.split('.').pop() || 'unknown').toLowerCase();
  triples.push({
    file_id: file.id,
    file_type: fileType,
    subject: filename,
    predicate: 'has_extension',
    object: ext,
    source: 'metadata',
    confidence: null,
    triple_type: 'factual'
  });

  // has_size_bytes
  triples.push({
    file_id: file.id,
    file_type: fileType,
    subject: filename,
    predicate: 'has_size_bytes',
    object: String(file.size_bytes || 0),
    source: 'metadata',
    confidence: null,
    triple_type: 'factual'
  });

  // uploaded_by
  triples.push({
    file_id: file.id,
    file_type: fileType,
    subject: filename,
    predicate: 'uploaded_by',
    object: file.username || 'anonymous',
    source: 'metadata',
    confidence: null,
    triple_type: 'factual'
  });

  // uploaded_at
  const date = new Date(file.created_at || Date.now()).toISOString().split('T')[0];
  triples.push({
    file_id: file.id,
    file_type: fileType,
    subject: filename,
    predicate: 'uploaded_at',
    object: date,
    source: 'metadata',
    confidence: null,
    triple_type: 'factual'
  });

  // has_mime_type
  if (file.mime_type) {
    triples.push({
      file_id: file.id,
      file_type: fileType,
      subject: filename,
      predicate: 'has_mime_type',
      object: file.mime_type,
      source: 'metadata',
      confidence: null,
      triple_type: 'factual'
    });
  }

  // is_public
  triples.push({
    file_id: file.id,
    file_type: fileType,
    subject: filename,
    predicate: 'is_public',
    object: String(file.is_public === true || file.is_public === 'true'),
    source: 'metadata',
    confidence: null,
    triple_type: 'factual'
  });

  return triples;
}

/**
 * Save triples to the database
 * @param {Array} triples - Array of triple objects
 */
async function saveTriples(triples) {
  if (!triples || triples.length === 0) return;

  const values = triples.map(t => [
    t.file_id, t.file_type, t.subject, t.predicate, t.object,
    t.source, t.confidence, t.triple_type
  ]);

  const placeholders = values.map((_, i) =>
    `($${i * 8 + 1}, $${i * 8 + 2}, $${i * 8 + 3}, $${i * 8 + 4}, $${i * 8 + 5}, $${i * 8 + 6}, $${i * 8 + 7}, $${i * 8 + 8})`
  ).join(', ');

  const flatValues = values.flat();

  await query(`
    INSERT INTO semantic_triples (file_id, file_type, subject, predicate, object, source, confidence, triple_type)
    VALUES ${placeholders}
    ON CONFLICT (file_id, subject, predicate, object, source) DO NOTHING
  `, flatValues);
}

/**
 * Get all triples for a file
 * @param {string} fileId - File ID
 * @returns {Object} { triples: [], counts: { total, metadata, ai } }
 */
async function getTriplesForFile(fileId) {
  const result = await query(
    'SELECT * FROM semantic_triples WHERE file_id = $1 ORDER BY source, triple_type',
    [fileId]
  );

  const triples = result.rows;
  const counts = {
    total: triples.length,
    metadata: triples.filter(t => t.source === 'metadata').length,
    ai: triples.filter(t => t.source === 'ai').length
  };

  return { triples, counts };
}

/**
 * Search triples by query string (searches subject, predicate, object)
 * @param {string} q - Search query
 * @param {number} limit - Max results
 * @returns {Array} Matching triples
 */
async function searchTriples(q, limit = 50) {
  const result = await query(`
    SELECT * FROM semantic_triples
    WHERE subject ILIKE $1 OR predicate ILIKE $1 OR object ILIKE $1
    ORDER BY created_at DESC
    LIMIT $2
  `, [`%${q}%`, limit]);

  return result.rows;
}

/**
 * Get aggregate stats on triples
 * @returns {Object} Stats object
 */
async function getTripleStats() {
  const total = await query('SELECT COUNT(*) as count FROM semantic_triples');
  const bySource = await query(`
    SELECT source, COUNT(*) as count, COUNT(DISTINCT file_id) as unique_files
    FROM semantic_triples GROUP BY source
  `);
  const byType = await query(`
    SELECT triple_type, COUNT(*) as count FROM semantic_triples
    WHERE triple_type IS NOT NULL GROUP BY triple_type
  `);

  return {
    total: parseInt(total.rows[0].count),
    bySource: bySource.rows,
    byType: byType.rows
  };
}

/**
 * Delete all triples for a file
 * @param {string} fileId - File ID
 */
async function deleteTriplesForFile(fileId) {
  await query('DELETE FROM semantic_triples WHERE file_id = $1', [fileId]);
}

/**
 * Queue AI analysis for a file (async job)
 * This function adds to a job queue - implement based on existing patterns
 * @param {Object} file - File object
 * @param {string} fileType - 'user_file' or 'quick_upload'
 */
async function queueAiAnalysis(file, fileType) {
  // For now, this is a placeholder that logs
  // In production, this would add to a job queue (Bull, agenda, etc.)
  // or call the existing /api/study/analyze-upload endpoint
  console.log(`[tripleService] Queued AI analysis for file ${file.id} (${fileType})`);

  // TODO: Implement actual AI analysis call to Ollama
  // This would:
  // 1. Extract text from file using appropriate converter
  // 2. Send to Ollama with triple extraction prompt
  // 3. Parse JSON response and call saveTriples() with AI triples
}

module.exports = {
  generateMetadataTriples,
  saveTriples,
  getTriplesForFile,
  searchTriples,
  getTripleStats,
  deleteTriplesForFile,
  queueAiAnalysis
};
```

- [ ] **Step 2: Test tripleService exports**

Run: `node -e "const ts = require('./api/services/tripleService'); console.log(Object.keys(ts));"`
Expected: `["generateMetadataTriples","saveTriples","getTriplesForFile","searchTriples","getTripleStats","deleteTriplesForFile","queueAiAnalysis"]`

- [ ] **Step 3: Commit**

```bash
git add api/services/tripleService.js
git commit -m "feat: create tripleService with metadata triple generation

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 3: Create triples.js Routes — New API Endpoints

**Files:**
- Create: `api/routes/triples.js`

- [ ] **Step 1: Create the triples router**

```javascript
const express = require('express');
const router = express.Router();
const { query } = require('../services/tripleService');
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
      const result = await query('SELECT * FROM user_files WHERE id = $1', [fileId]);
      file = result.rows[0];
    } else {
      const result = await query('SELECT * FROM quick_uploads WHERE id = $1', [fileId]);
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
```

- [ ] **Step 2: Register the router in server.js**

Add after line 14:
```javascript
const triplesRouter = require('./routes/triples');
```

Add after line 224 (after graphRouter):
```javascript
app.use('/api/triples', triplesRouter);
```

- [ ] **Step 3: Test the route loads**

Run: `node -e "require('./api/server.js')" && sleep 2 && curl -s http://localhost:3099/api/triples/stats`
Expected: JSON response with stats

- [ ] **Step 4: Commit**

```bash
git add api/server.js api/routes/triples.js
git commit -m "feat: add /api/triples routes for triple management

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 4: Integrate Metadata Triple Generation into Upload Flows

**Files:**
- Modify: `api/routes/quick-upload.js`
- Modify: `api/routes/user-space.js`

- [ ] **Step 1: Update quick-upload.js to generate metadata triples**

Read `api/routes/quick-upload.js` to find the upload handler, then add after the successful insert:

```javascript
const { generateMetadataTriples, saveTriples } = require('../services/tripleService');
```

In the upload handler after successful quick_uploads insert, add:
```javascript
// Generate metadata triples
const fileRecord = {
  id: uploadId,
  filename: filename,
  original_name: originalName,
  size_bytes: fileSize,
  username: ipHash,
  created_at: new Date(),
  is_public: false
};
const metadataTriples = generateMetadataTriples(fileRecord, 'quick_upload');
await saveTriples(metadataTriples);
```

- [ ] **Step 2: Update user-space.js to generate metadata triples**

Read `api/routes/user-space.js` to find the upload handler, then add to imports:
```javascript
const { generateMetadataTriples, saveTriples, queueAiAnalysis } = require('../services/tripleService');
```

After successful user_files insert, add:
```javascript
// Generate metadata triples (sync)
const fileRecord = {
  id: fileId,
  filename: filename,
  original_name: originalName,
  size_bytes: fileSize,
  mime_type: mimeType,
  username: username,
  created_at: new Date(),
  is_public: false
};
const metadataTriples = generateMetadataTriples(fileRecord, 'user_file');
await saveTriples(metadataTriples);

// Queue AI analysis (async)
await queueAiAnalysis(fileRecord, 'user_file');
```

- [ ] **Step 3: Verify uploads still work**

Test quick upload:
```bash
curl -X POST -F "file=@README.md" http://localhost:3099/api/quick/upload
curl -s http://localhost:3099/api/triples/stats
```

- [ ] **Step 4: Commit**

```bash
git add api/routes/quick-upload.js api/routes/user-space.js
git commit -m "feat: generate metadata triples on file upload

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 5: Integrate Triples into Graph API

**Files:**
- Modify: `api/routes/graph.js`
- Modify: `api/services/graphService.js`

- [ ] **Step 1: Update graphService.js with new relationship types**

Add to `RELATIONSHIP_TYPES`:
```javascript
CONTAINS_TOPIC: 'contains_topic',
TEACHES_SKILL: 'teaches_skill',
CONTAINS_ENTITY: 'contains_entity',
EXPRESSES_CONCEPT: 'expresses_concept'
```

Update `NODE_COLORS` with the new colors from spec:
```javascript
const NODE_COLORS = {
  user: '#FF6B6B',        // coral
  submission: '#a855f7', // purple
  file: '#4ECDC4',       // teal
  ai_study: '#00b4d8',  // deep cyan
  question: '#fbbf24',  // amber
  answer: '#f97316',   // orange
  edit: '#f43f5e',      // rose
  vote: '#ec4899',      // pink
  comment: '#8b5cf6',   // violet
  category: '#64748b',  // slate
  tag: '#475569',       // dark slate
  ai_entity: '#a855f7', // purple
  // AI entity subtypes
  'ai_entity:skill': '#95E1D3',    // mint
  'ai_entity:topic': '#F38181',    // salmon
  'ai_entity:concept': '#AA96DA',  // lavender
  'ai_entity:entity': '#FFD93D'    // golden
};
```

- [ ] **Step 2: Update graph.js to include triples in node response**

Read `api/routes/graph.js` to find the `getNodeById` handler, then modify to include triples when node is a file:

```javascript
const { getTriplesForFile } = require('../services/tripleService');

// In getNodeById handler, after fetching node data:
if (node && node.type === 'file') {
  const { triples, counts } = await getTriplesForFile(node.id);
  node.triples = triples;
  node.tripleCounts = counts;
}
```

- [ ] **Step 3: Add triples to main graph endpoint**

Modify `GET /api/graph` to accept `?includeTriples=true` and include triple edges:

```javascript
// In graph endpoint, add optional triples inclusion
if (req.query.includeTriples === 'true') {
  // Fetch triples and convert to edges
  // Each triple becomes an edge: source=file, target=object, label=predicate
}
```

- [ ] **Step 4: Test graph endpoint includes triples**

```bash
curl -s http://localhost:3099/api/graph/node/file_xxx 2>/dev/null | jq '.triples'
```

- [ ] **Step 5: Commit**

```bash
git add api/routes/graph.js api/services/graphService.js
git commit -m "feat: integrate triples into knowledge graph API

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 6: Implement AI Triple Extraction (Ollama Integration)

**Files:**
- Modify: `api/services/tripleService.js`

- [ ] **Step 1: Add file text extraction utilities**

Add to `tripleService.js`:

```javascript
const fs = require('fs');
const path = require('path');

/**
 * Extract text content from a file based on its type
 * @param {string} filePath - Path to the file
 * @param {string} mimeType - MIME type of the file
 * @returns {string} Extracted text
 */
async function extractFileText(filePath, mimeType) {
  const ext = path.extname(filePath).toLowerCase();

  // Text files - read directly
  const textExts = ['.txt', '.md', '.json', '.csv', '.xml', '.html', '.css', '.js', '.py'];
  if (textExts.includes(ext)) {
    return fs.readFileSync(filePath, 'utf-8');
  }

  // PDF - use existing pdf extraction
  if (ext === '.pdf' || mimeType === 'application/pdf') {
    const pdf = require('pdf-parse');
    const dataBuffer = fs.readFileSync(filePath);
    const pdfData = await pdf(dataBuffer);
    return pdfData.text;
  }

  // TODO: Add support for other types
  // .docx - docx2txt
  // .xlsx - xlsx package
  // Images - tesseract OCR

  return ''; // Return empty for unsupported types
}

/**
 * Generate AI triples from file content using Ollama
 * @param {Object} file - File object
 * @param {string} fileType - 'user_file' or 'quick_upload'
 */
async function generateAiTriples(file, fileType) {
  const filePath = file.path || path.join(SPACE_DIR, file.username || '', file.filename);
  const content = await extractFileText(filePath, file.mime_type);

  if (!content || content.length < 50) {
    console.log(`[tripleService] File ${file.id} content too short for AI analysis`);
    return;
  }

  // Truncate content if too long (Ollama context limits)
  const maxChars = 10000;
  const truncatedContent = content.substring(0, maxChars);

  const prompt = `Extract semantic triples from the following text. Return a JSON array of triples with format:
[{"subject": "entity", "predicate": "relation", "object": "target", "type": "entity|topic|skill|concept", "confidence": 0.9}]

Text:
${truncatedContent}

Rules:
- Subject should be a noun/entity from the text
- Predicate should be a relationship verb (contains_topic, teaches_skill, related_to, expresses_concept, contains_entity)
- Object should be the target of the relationship
- Type: "entity" for named entities, "topic" for subjects/themes, "skill" for abilities, "concept" for abstract ideas
- Confidence: 0.7-1.0 based on how explicit the relationship is
- Return 5-15 triples maximum
- Only return valid JSON, no markdown or explanation`;

  try {
    const response = await fetch(`${process.env.OLLAMA_URL || 'http://localhost:11434'}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.OLLAMA_MODEL || 'llama3.2',
        prompt: prompt,
        stream: false
      })
    });

    const data = await response.json();
    const rawOutput = data.response || '';

    // Parse JSON from response
    const jsonMatch = rawOutput.match(/\[[\s\S]*\]/);
    if (!jsonMatch) {
      console.log(`[tripleService] No valid JSON in Ollama response for ${file.id}`);
      return;
    }

    const aiTriples = JSON.parse(jsonMatch[0]);
    const triplesToSave = aiTriples.map(t => ({
      file_id: file.id,
      file_type: fileType,
      subject: file.original_name || file.filename,
      predicate: t.predicate,
      object: t.object,
      source: 'ai',
      confidence: t.confidence || 0.8,
      triple_type: t.type || 'semantic'
    }));

    await saveTriples(triplesToSave);
    console.log(`[tripleService] Saved ${triplesToSave.length} AI triples for ${file.id}`);
  } catch (err) {
    console.error(`[tripleService] AI triple generation failed for ${file.id}:`, err.message);
  }
}

/**
 * Find connections between files based on shared AI entity triples
 * @param {string} fileId - Source file ID
 */
async function findFileConnections(fileId) {
  // Get all AI triples for this file
  const { triples } = await getTriplesForFile(fileId);
  const aiTriples = triples.filter(t => t.source === 'ai');

  if (aiTriples.length === 0) return;

  // Extract unique entities
  const entities = aiTriples.map(t => t.object).filter(o => o);

  // Find other files with same entities (Jaccard similarity > 0.15)
  const result = await query(`
    SELECT file_id, array_agg(object) as objects
    FROM semantic_triples
    WHERE source = 'ai' AND file_id != $1 AND triple_type != 'factual'
    GROUP BY file_id
  `, [fileId]);

  for (const row of result.rows) {
    const shared = entities.filter(e => row.objects.includes(e));
    const similarity = shared.length / (entities.length + row.objects.length - shared.length);

    if (similarity > 0.15) {
      // Create related_to edge in graph_relations
      const sourceNodeId = `file_${fileId}`;
      const targetNodeId = `file_${row.file_id}`;
      const edgeId = `${sourceNodeId}|${targetNodeId}|related_to`;

      await query(`
        INSERT INTO graph_relations (id, source_id, target_id, relationship_type, created_by)
        VALUES ($1, $2, $3, 'related_to', 'ai_triple_matcher')
        ON CONFLICT (source_id, target_id, relationship_type) DO NOTHING
      `, [edgeId, sourceNodeId, targetNodeId]);
    }
  }
}

// Export the new functions
module.exports = {
  // ... existing exports
  extractFileText,
  generateAiTriples,
  findFileConnections
};
```

- [ ] **Step 2: Update queueAiAnalysis to call generateAiTriples**

```javascript
async function queueAiAnalysis(file, fileType) {
  // Call the AI triple generation directly (in production, use a job queue)
  await generateAiTriples(file, fileType);
  // After AI triples are saved, find connections
  await findFileConnections(file.id);
}
```

- [ ] **Step 3: Test AI extraction on a small file**

```bash
# Upload a text file and check for AI triples
curl -s http://localhost:3099/api/triples/file/YOUR_FILE_ID | jq '.counts.ai'
```

- [ ] **Step 4: Commit**

```bash
git add api/services/tripleService.js
git commit -m "feat: implement AI triple extraction with Ollama integration

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 7: Update Graph Visualization for Colorful Triple Edges

**Files:**
- Modify: `js/graph.js` (Cytoscape initialization)
- Modify: `graph/index.html` (if needed)

- [ ] **Step 1: Update Cytoscape edge styling for triples**

Read `js/graph.js` to find the Cytoscape stylesheet definition, then update/add:

```javascript
// In cytoscape stylesheet
{
  selector: 'edge[triple_source]',
  style: {
    'line-color': 'data(edgeColor)',
    'width': 'data(thickness)',
    'line-style': 'data(lineStyle)', // 'solid' or 'dashed'
    'label': 'data(predicate)',
    'font-size': '8px',
    'text-rotation': '90deg',
    'target-arrow-shape': 'triangle',
    'target-arrow-color': 'data(edgeColor)'
  }
}

// Color mapping based on triple type
const tripleTypeColors = {
  factual: '#AAAAAA',      // gray - metadata
  entity: '#FFD93D',       // golden
  topic: '#F38181',       // salmon
  skill: '#95E1D3',       // mint
  concept: '#AA96DA'      // lavender
};
```

- [ ] **Step 2: Add triple edge rendering logic**

When fetching graph data with `?includeTriples=true`, add edges to Cytoscape:

```javascript
// Add triple edges to graph
if (data.tripleEdges) {
  cy.add(data.tripleEdges.map(e => ({
    group: 'edges',
    data: {
      id: e.id,
      source: e.source,
      target: e.target,
      predicate: e.predicate,
      triple_source: e.sourceType,
      edgeColor: e.color,
      thickness: e.thickness,
      lineStyle: e.lineStyle
    }
  })));
}
```

- [ ] **Step 3: Test visualization**

Open graph page, upload files, check for colorful edges between nodes.

- [ ] **Step 4: Commit**

```bash
git add js/graph.js
git commit -m "feat: style graph visualization for colorful triple edges

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Verification Checklist

After all tasks complete, verify:

- [ ] `POST /api/quick/upload` creates 5-6 metadata triples immediately
- [ ] `POST /api/space/upload` creates metadata triples + queues AI analysis
- [ ] `GET /api/triples/file/:fileId` returns all triples for a file
- [ ] `GET /api/triples/search?q=python` returns matching triples
- [ ] `GET /api/triples/stats` returns aggregate statistics
- [ ] `GET /api/graph/node/:fileId` includes triples in response
- [ ] Graph visualization shows colored edges for triples
- [ ] Files with shared AI entities automatically connect in graph

---

## Dependencies

Required npm packages (verify installed):
```bash
npm list pdf-parse  # For PDF text extraction
npm list pg         # Already used
```

If missing:
```bash
npm install pdf-parse
```
