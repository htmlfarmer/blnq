# Upload Knowledge Graph Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Auto-analyze uploaded files, extract entities, find connections to existing files, and inject into knowledge graph with visual feedback.

**Architecture:** On successful upload, trigger background analysis via new API endpoint. AI extracts entities from file content. Server stores entities and finds connections to existing nodes. Client receives completion and shows mini-graph overlay or "View on graph" prompt.

**Tech Stack:** Node.js/Express API, PostgreSQL, Cytoscape.js graph visualization, existing graphService.js

---

## File Map

| File | Purpose |
|------|---------|
| `api/server.js` | Add new `/api/study/analyze-upload` endpoint |
| `api/routes/graph.js` | Add connection-finding logic |
| `js/space.js` | Hook upload completion to trigger analysis |

---

## Task 1: Add analyze-upload API Endpoint

**Files:**
- Modify: `api/server.js:919-940` (after existing `/api/study/stream` endpoint)

- [ ] **Step 1: Add new endpoint after line 1018**

Add this after the existing `/api/study/stream` endpoint:

```javascript
// POST /api/study/analyze-upload - analyze uploaded file and inject into knowledge graph
app.post('/api/study/analyze-upload', async (req, res) => {
  const { fileId, username, filename, content } = req.body;

  if (!fileId || !content) {
    return res.status(400).json({ error: 'fileId and content required' });
  }

  const AI_URL = process.env.AI_STUDY_URL || 'http://192.168.1.33:8080';
  const AI_MODEL = process.env.AI_STUDY_MODEL || 'gemma4:e2b';

  const truncated = String(content).slice(0, 40000);
  const prompt = `You are an AI study assistant. Extract entities from this document.

IMPORTANT: End your response with a JSON block in this exact format (no code blocks, no markdown):
{"entities":[{"type":"skill","label":"Python","weight":0.9},{"type":"concept","label":"Machine Learning","weight":0.8}]}

Extract 5-15 entities covering: skills, technologies, concepts, roles, tools, topics. Use types: skill, concept, tool, role, topic, or other.

Document: ${truncated}`;

  try {
    // Call AI for entity extraction
    const aiRes = await fetch(`${AI_URL}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: AI_MODEL, prompt, stream: false })
    });

    if (!aiRes.ok) {
      return res.status(500).json({ error: 'AI analysis failed' });
    }

    const aiData = await aiRes.json();
    const fullResponse = aiData.response || '';

    // Extract entities from response
    let entities = [];
    const patterns = [
      /\{"entities":\[[\s\S]*?\]\}/,
      /```(?:json)?\s*\n?(\{"entities":\[[\s\S]*?\]\})\n?```/,
      /entities\s*:\s*(\[[\s\S]*?\])/
    ];
    for (const pattern of patterns) {
      const match = fullResponse.match(pattern);
      if (match) {
        try {
          const jsonStr = match[1] || match[0];
          let parsed = null;
          try {
            parsed = JSON.parse(jsonStr);
          } catch {
            if (jsonStr.startsWith('[')) {
              parsed = JSON.parse(`{"entities":${jsonStr}}`);
            }
          }
          if (parsed && parsed.entities) {
            entities = parsed.entities;
            break;
          } else if (parsed && Array.isArray(parsed)) {
            entities = parsed;
            break;
          }
        } catch { /* skip */ }
      }
    }

    // Save entities to graph_relations via existing function
    if (entities.length > 0) {
      const { saveStudyEntities } = require('./services/graphService');
      await saveStudyEntities({ fileId, fileName: filename, username, entities });
    }

    // Find connections to existing file nodes
    const { findFileConnections } = require('./routes/graph');
    const connections = await findFileConnections(fileId, entities);

    res.json({
      success: true,
      entities,
      connections,
      nodeId: `file_${fileId}`
    });
  } catch (err) {
    console.error('analyze-upload error:', err);
    res.status(500).json({ error: 'Analysis failed' });
  }
});
```

- [ ] **Step 2: Run test to verify endpoint exists**

Run: `curl -X POST http://localhost:3000/api/study/analyze-upload -H "Content-Type: application/json" -d '{"fileId":"test","content":"test"}'`
Expected: `{"error":"fileId and content required"}` or success response

---

## Task 2: Add findFileConnections to graph.js

**Files:**
- Modify: `api/routes/graph.js` (add function after existing routes)

- [ ] **Step 1: Add findFileConnections function**

Add after the existing route definitions (around line 225):

```javascript
// Find connections between a new file and existing file nodes based on entity similarity
async function findFileConnections(fileId, newEntities) {
  if (!newEntities || newEntities.length === 0) {
    return [];
  }

  try {
    // Get existing file entities from graph_relations
    const existingFilesResult = await pool.query(`
      SELECT DISTINCT ON (source_id)
        source_id as file_id,
        target_id as entity_id,
        split_part(target_id, ':', 3) as entity_label
      FROM graph_relations
      WHERE relationship_type = 'ai_extracted_from'
        AND source_id != $1
        AND source_id LIKE 'qu_%'
      ORDER BY source_id, created_at DESC
    `, [fileId]);

    // Group entities by file
    const fileEntities = {};
    for (const row of existingFilesResult.rows) {
      if (!fileEntities[row.file_id]) {
        fileEntities[row.file_id] = [];
      }
      if (row.entity_label) {
        fileEntities[row.file_id].push(row.entity_label.toLowerCase());
      }
    }

    // Calculate Jaccard similarity
    const newLabels = newEntities.map(e => e.label.toLowerCase());
    const connections = [];

    for (const [targetFile, targetLabels] of Object.entries(fileEntities)) {
      const common = newLabels.filter(l => targetLabels.includes(l));
      if (common.length === 0) continue;

      const score = common.length / Math.max(newLabels.length, targetLabels.length);
      if (score > 0.15) {
        connections.push({
          targetId: `file_${targetFile}`,
          score: Math.round(score * 100) / 100,
          commonTerms: common
        });
      }
    }

    // Create edges for connections
    if (connections.length > 0) {
      for (const conn of connections) {
        const edgeId = `edge_${fileId}_${conn.targetId}`;
        await pool.query(`
          INSERT INTO graph_relations (id, source_id, target_id, relationship_type, created_by)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (source_id, target_id, relationship_type) DO NOTHING
        `, [edgeId, fileId, conn.targetId, 'related_to', 'ai']);
      }
    }

    return connections.slice(0, 10); // Return top 10
  } catch (err) {
    console.error('findFileConnections error:', err);
    return [];
  }
}

module.exports = { router, findFileConnections };
```

- [ ] **Step 2: Verify the router export includes findFileConnections**

Check `api/routes/graph.js` ends with:
```javascript
module.exports = { router, findFileConnections };
```
If it just has `module.exports = { router };`, update it.

---

## Task 3: Hook upload to trigger auto-analysis in space.js

**Files:**
- Modify: `js/space.js:90-102` (upload completion handler)

- [ ] **Step 1: Add analysis trigger after successful upload**

In the `uploadFiles` function, after line 96 (`progressBar.style.width = ...`), add:

```javascript
// Trigger background analysis for knowledge graph
const uploadedFile = response.file || response;
if (uploadedFile && uploadedFile.id) {
  this.triggerGraphAnalysis(uploadedFile.id, uploadedFile.username || username, uploadedFile.filename || uploadedFile.name);
}
```

Add new function after `uploadFiles`:

```javascript
async triggerGraphAnalysis(fileId, username, filename) {
  // Show "mapping" toast
  this.showToast('Mapping connections...', 'info');

  try {
    // Fetch file content
    const contentRes = await fetch(`/api/space/${encodeURIComponent(username)}/${encodeURIComponent(filename)}/study`);
    if (!contentRes.ok) throw new Error('Failed to fetch content');

    const contentData = await contentRes.json();
    const content = contentData.content || '';

    // Send to analysis endpoint
    const analyzeRes = await fetch('/api/study/analyze-upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId, username, filename, content })
    });

    if (!analyzeRes.ok) throw new Error('Analysis failed');

    const result = await analyzeRes.json();

    // Show success with link to view graph
    this.showToast(`Analysis complete! Found ${result.entities?.length || 0} entities and ${result.connections?.length || 0} connections`, 'success');

    // If entities found, trigger graph injection
    if (result.entities && result.entities.length > 0) {
      // Queue for graph page to pick up
      const msg = {
        type: 'STUDY_COMPLETE',
        entities: result.entities,
        fileId: result.nodeId || `file_${fileId}`,
        fileName: filename
      };
      const queue = JSON.parse(sessionStorage.getItem('study_complete_queue') || '[]');
      queue.push(msg);
      sessionStorage.setItem('study_complete_queue', JSON.stringify(queue));
      window.dispatchEvent(new StorageEvent('storage', { key: 'study_complete_queue', newValue: JSON.stringify(queue) }));
      window.postMessage(msg, '*');
    }
  } catch (err) {
    console.warn('Graph analysis failed:', err);
    // Silent failure - don't interrupt user experience
  }
},
```

- [ ] **Step 2: Add 'info' toast type handling**

Check `showToast` function supports 'info' type. If not, ensure the CSS handles it or add a simple `background: #00e5ff` for info toasts.

---

## Task 4: Verify and Test

- [ ] **Step 1: Restart API server**

Run: `cd /var/www/vhosts/blnq.org/public_html/api && pm2 restart blnq-api` (or appropriate restart command)

- [ ] **Step 2: Test upload flow**

1. Go to /space
2. Upload a text file
3. Verify:
   - "Mapping connections..." toast appears
   - After analysis, success toast with entity count
   - Go to /graph and verify new node appears

---

## Self-Review Checklist

- [ ] Spec coverage: All features from design spec are covered
- [ ] No placeholders: All code is complete, no "TBD" or "TODO"
- [ ] Type consistency: fileId vs nodeId naming is consistent throughout
- [ ] Error handling: Analysis failures are silent (don't block user)
- [ ] Edge cases: Large files (40k char limit), no entities, duplicate analysis handled
