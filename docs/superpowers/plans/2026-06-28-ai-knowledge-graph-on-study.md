# AI Knowledge Graph on Study — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When a user studies a document, extract structured entities from the AI and visualize them as a knowledge graph through 4 simultaneous UI surfaces: overlay panel, instant node injection, sub-graph history tab, and suggested connections.

**Architecture:** The Ollama study prompt is extended to return structured JSON entities. These are persisted to `graph_relations`, then surfaced via a modal overlay panel (approach A), injected into the main graph via postMessage (approach B), listed in a sidebar AI Studies tab (approach C), and matched to existing nodes as suggested connections (approach D).

**Tech Stack:** Cytoscape.js, Express.js, Ollama (local AI), PostgreSQL, vanilla JS ES modules.

---

## File Map

| File | Responsibility |
|------|----------------|
| `api/server.js` | Extend Ollama prompt for structured entity JSON |
| `api/services/graphService.js` | Add `ai_entity` type, `saveStudyEntities()`, `getStudyEntities()` |
| `api/routes/graph.js` | Add `POST /study-entities`, `GET /studies/:username` |
| `js/graph-integration.js` | **Create** — shared integration module (overlay, injection, matching) |
| `js/space.js` | Extract entities from AI response, fire `postMessage`, show overlay |
| `js/graph.js` | Listen for `STUDY_COMPLETE`, inject nodes, show AI Studies tab |
| `css/styles.css` | Overlay panel and suggested connection styles |

---

## Task 1: Extend Ollama Prompt + Parse Entities in space.js

**Files:**
- Modify: `api/server.js:928-931`
- Modify: `js/space.js:250-296`

- [ ] **Step 1: Extend the Ollama prompt in server.js**

Find the prompt in `POST /api/study/stream` (line ~928). Append this to the prompt string:

```
After your analysis, respond with one JSON block like:
{"entities":[{"type":"skill","label":"Python","weight":0.9},{"type":"experience","label":"Software Engineer","weight":0.8},{"type":"education","label":"MIT","weight":0.7}]}
```

The full prompt will be:
```js
const prompt = `You are an AI study assistant. Analyze the following document called "${filename}" and provide:
1. A brief summary (2-3 sentences)
2. Key points (bulleted list)
3. Any concerns, errors, or suggestions

Document:
${truncated}

After your analysis, respond with one JSON block like:
{"entities":[{"type":"skill","label":"Python","weight":0.9},{"type":"experience","label":"Software Engineer","weight":0.8},{"type":"education","label":"MIT","weight":0.7}]}`;
```

- [ ] **Step 2: Extract entities from streaming response in space.js**

In the `studyFile()` method, capture the full text as before. After `showStudyResult()` is called, extract the JSON block from `fullResponse` using a regex:

```js
const entityMatch = fullResponse.match(/\{"entities":\[[\s\S]*?\]\}/);
let entities = [];
if (entityMatch) {
  try {
    const parsed = JSON.parse(entityMatch[0]);
    entities = parsed.entities || [];
  } catch (e) {
    console.warn('Failed to parse entity JSON:', e);
  }
}
```

Store entities on `SpaceModule`:
```js
this.lastStudyEntities = entities;
```

- [ ] **Step 3: Fire postMessage after study completes**

In `showStudyResult(result)`, after displaying the result, add:

```js
if (this.lastStudyEntities && this.lastStudyEntities.length > 0) {
  window.postMessage({
    type: 'STUDY_COMPLETE',
    entities: this.lastStudyEntities,
    fileId: this.lastStudyFileId || null,
    fileName: this.lastStudyFilename || ''
  }, '*');
}
```

Also store `fileId` in `studyFile()` from the file data passed in.

- [ ] **Step 4: Test the prompt extension**

Restart the server, study a file, and verify the AI response contains a `{"entities":[...]}` JSON block at the end. Check `/var/www/vhosts/blnq.org/public_html/space/{username}/studies/` for saved .md files.

- [ ] **Step 5: Commit**

```bash
git add api/server.js js/space.js
git commit -m "feat(study): extend Ollama prompt to return structured entity JSON"
```

---

## Task 2: Add `ai_entity` Type + Persistence Functions to graphService

**Files:**
- Modify: `api/services/graphService.js`

- [ ] **Step 1: Add `ai_entity` to ENTITY_TYPES**

Find `ENTITY_TYPES` in `graphService.js` and add:
```js
ai_entity: { label: 'AI Entity', color: '#a855f7' },
```

- [ ] **Step 2: Add `saveStudyEntities()` function**

Add this function after `getGraphRelationEdges()`:

```js
async saveStudyEntities({ fileId, fileName, username, entities }) {
  const results = await Promise.all(
    entities.map(async (entity) => {
      const nodeId = `ai_entity:${entity.type}:${entity.label}`;
      const edgeId = `edge_${fileId}_${nodeId}`;

      // Upsert the entity node
      await pool.query(`
        INSERT INTO graph_relations (id, source_id, target_id, relationship_type, created_by)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (source_id, target_id, relationship_type) DO NOTHING
      `, [edgeId, fileId, nodeId, 'ai_extracted_from', 'ai']);

      return { id: nodeId, type: entity.type, label: entity.label, weight: entity.weight };
    })
  );
  return results;
}
```

- [ ] **Step 3: Add `getStudyEntities()` function**

```js
async getStudyEntities(username) {
  const result = await pool.query(`
    SELECT DISTINCT ON (target_id)
      target_id as id,
      source_id as file_id,
      gr.created_at as studied_at,
      split_part(target_id, ':', 2) as entity_type,
      split_part(target_id, ':', 3) as label
    FROM graph_relations gr
    WHERE relationship_type = 'ai_extracted_from'
      AND created_by = 'ai'
    ORDER BY target_id, created_at DESC
  `);

  // Group by file
  const byFile = {};
  for (const row of result.rows) {
    if (!byFile[row.file_id]) {
      byFile[row.file_id] = { fileId: row.file_id, entities: [], studiedAt: row.studied_at };
    }
    byFile[row.file_id].entities.push({
      type: row.entity_type,
      label: row.label,
      id: row.id
    });
  }
  return Object.values(byFile);
}
```

- [ ] **Step 4: Fix `getGraph()` to return `ai_entity` nodes from `graph_relations`**

Find the `getGraph()` function in `graphService.js`. In the section that assembles the final `result` object (after all entity-type queries), add a query that fetches `ai_entity` nodes from `graph_relations` and merges them into the nodes array:

```js
// Fetch ai_entity nodes from graph_relations
const entityTypes = types ? types.split(',').map(t => t.trim()) : null;
if (!entityTypes || entityTypes.includes('ai_entity')) {
  const aiEntityRows = await pool.query(`
    SELECT DISTINCT ON (target_id)
      target_id as id,
      split_part(target_id, ':', 2) as entity_type,
      split_part(target_id, ':', 3) as label,
      0 as weight,
      NOW() as created_at
    FROM graph_relations
    WHERE relationship_type = 'ai_extracted_from'
      AND created_by = 'ai'
  `);

  for (const row of aiEntityRows.rows) {
    const typeColor = ENTITY_TYPES[row.entity_type]?.color || '#64748b';
    result.nodes.push({
      id: row.id,
      type: 'ai_entity',
      label: row.label,
      entityType: row.entity_type,
      subtitle: row.entity_type,
      color: typeColor,
      weight: 0,
      metadata: { entityType: row.entity_type, source: 'ai_extraction' }
    });
  }
}
```

- [ ] **Step 5: Add `suggests_connection` to RELATIONSHIP_TYPES**

```js
suggests_connection: { label: 'Suggested Connection', color: '#00e5ff' },
```

- [ ] **Step 6: Commit**

```bash
git add api/services/graphService.js
git commit -m "feat(graph): add ai_entity type and saveStudyEntities/getStudyEntities"
```

---

## Task 3: Add `POST /api/graph/study-entities` and `GET /api/graph/studies/:username`

**Files:**
- Modify: `api/routes/graph.js`

- [ ] **Step 1: Add POST /study-entities endpoint**

Add after the existing routes (before `module.exports`):

```js
// POST /api/graph/study-entities — save AI-extracted entities from a study
router.post('/study-entities', async (req, res) => {
  try {
    const { fileId, fileName, username, entities } = req.body;
    if (!fileId || !entities || !Array.isArray(entities)) {
      return res.status(400).json({ error: 'fileId and entities array required' });
    }

    const results = await saveStudyEntities({ fileId, fileName, username, entities });
    res.json({ nodes: results, saved: true });
  } catch (err) {
    console.error('Error saving study entities:', err);
    res.status(500).json({ error: 'Failed to save study entities' });
  }
});

// GET /api/graph/studies/:username — get past AI studies for a user
router.get('/studies/:username', async (req, res) => {
  try {
    const { username } = req.params;
    const studies = await getStudyEntities(username);
    res.json({ studies });
  } catch (err) {
    console.error('Error fetching study entities:', err);
    res.status(500).json({ error: 'Failed to fetch studies' });
  }
});
```

- [ ] **Step 2: Import the new functions at the top of graph.js**

Update the import from `graphService`:
```js
const {
  ENTITY_TYPES,
  NODE_COLORS,
  getGraph,
  getNodeById,
  getNodeEdges,
  getGraphStats,
  getAllEdgesRaw,
  makeNodeId,
  saveStudyEntities,   // ADD
  getStudyEntities      // ADD
} = require('../services/graphService');
```

- [ ] **Step 3: Test the new endpoints**

```bash
# Test POST (will error without valid fileId but confirms route exists)
curl -X POST "https://blnq.org/api/graph/study-entities" \
  -H "Content-Type: application/json" \
  -d '{"fileId":"test","entities":[{"type":"skill","label":"Python","weight":0.9}]}'

# Test GET
curl "https://blnq.org/api/graph/studies/anonymous"
```

- [ ] **Step 4: Commit**

```bash
git add api/routes/graph.js
git commit -m "feat(graph): add POST /study-entities and GET /studies/:username"
```

---

## Task 4: Create `js/graph-integration.js` Shared Module

**Files:**
- Create: `js/graph-integration.js`

- [ ] **Step 1: Create the file with shared utilities**

```js
// js/graph-integration.js — shared integration module for AI study graph features
// Loaded on both /space (overlay) and /graph (injection) pages

window.GraphIntegration = {

  // Entity type to color mapping
  ENTITY_COLORS: {
    skill: '#a855f7',
    experience: '#00e5ff',
    education: '#00b4d8',
    certification: '#00ff88',
    other: '#64748b'
  },

  // Transform API entity format to Cytoscape node/edge format
  formatEntitiesForGraph(entities, fileId, fileLabel) {
    const nodes = [];
    const edges = [];

    // Central document root node
    const docNodeId = `doc_root_${fileId}`;
    nodes.push({
      data: {
        id: docNodeId,
        label: fileLabel || 'Document',
        type: 'file',
        color: '#00e5ff',
        isStudyRoot: true
      }
    });

    for (const entity of entities) {
      const entityId = `ai_entity:${entity.type}:${entity.label}`;
      nodes.push({
        data: {
          id: entityId,
          label: entity.label,
          type: 'ai_entity',
          entityType: entity.type,
          color: this.ENTITY_COLORS[entity.type] || this.ENTITY_COLORS.other,
          weight: entity.weight || 0.5
        }
      });
      edges.push({
        data: {
          id: `edge_${docNodeId}_${entityId}`,
          source: docNodeId,
          target: entityId,
          type: 'ai_extracted_from'
        }
      });
    }
    return { nodes, edges };
  },

  // Create a mini Cytoscape instance for the overlay panel
  createOverlayCytoscape(container, nodes, edges) {
    const cy = cytoscape({
      container,
      elements: [...nodes, ...edges],
      style: [
        {
          selector: 'node',
          style: {
            'background-color': 'data(color)',
            'label': 'data(label)',
            'color': '#ffffff',
            'font-size': 10,
            'font-family': 'Inter, sans-serif',
            'text-valign': 'bottom',
            'text-margin-y': 4,
            'width': 20,
            'height': 20
          }
        },
        {
          selector: 'node[isStudyRoot]',
          style: {
            'width': 28,
            'height': 28,
            'shape': 'roundrectangle',
            'font-size': 11,
            'font-weight': 600
          }
        },
        {
          selector: 'edge',
          style: {
            'width': 1.5,
            'line-color': '#475569',
            'curve-style': 'bezier',
            'target-arrow-shape': 'triangle',
            'target-arrow-color': '#475569',
            'arrow-scale': 0.8
          }
        }
      ],
      layout: { name: 'cose', animate: true, animationDuration: 500 }
    });
    return cy;
  },

  // Inject entity nodes into an existing Cytoscape instance
  injectIntoCytoscape(cy, nodes, edges) {
    // Remove ghost placeholder nodes at the file boundary
    cy.nodes('[isGhost]').remove();

    // Add new nodes with pop animation
    cy.add([...nodes, ...edges]);

    // Animate new nodes
    const newNodes = cy.nodes().filter(n => n.data('isStudyRoot'));
    newNodes.once('layoutstop', () => {
      cy.nodes().not(newNodes).not('edge').filter((i, n) => {
        return nodes.some(node => node.data.id === n.id());
      }).animate({
        style: { 'width': n => n.data('width') || 20, 'height': n => n.data('height') || 20 },
        duration: 300,
        easing: 'ease-out-back'
      });
    });

    // Partial re-layout
    cy.layout({
      name: 'cose',
      animate: true,
      animationDuration: 800,
      nodeRepulsion: 8000,
      idealEdgeLength: 80
    }).run();
  },

  // Find suggested connections between a new entity node and existing graph nodes
  findSuggestedConnections(cy, entityNode) {
    const entityLabel = entityNode.data('label') || '';
    const entityWords = entityLabel.toLowerCase().split(/\s+/);
    const suggestions = [];

    cy.nodes().not(entityNode).not('edge').forEach(existingNode => {
      const existingLabel = existingNode.data('label') || '';
      const existingWords = existingLabel.toLowerCase().split(/\s+/);

      // Jaccard-like keyword overlap
      const common = entityWords.filter(w => w.length > 2 && existingWords.includes(w));
      if (common.length === 0) return;

      const score = common.length / Math.max(entityWords.length, existingWords.length);
      if (score > 0.2) {
        suggestions.push({
          nodeId: existingNode.id(),
          label: existingLabel,
          type: existingNode.data('type'),
          color: existingNode.data('color'),
          score: Math.round(score * 100),
          commonWords: common
        });
      }
    });

    return suggestions.sort((a, b) => b.score - a.score).slice(0, 5);
  }
};
```

- [ ] **Step 2: Commit**

```bash
git add js/graph-integration.js
git commit -m "feat: create GraphIntegration shared module for study graph features"
```

---

## Task 5: Update space.js — Overlay Panel in Study Modal

**Files:**
- Modify: `js/space.js`

- [ ] **Step 1: Add overlay panel HTML to showStudyContent**

In `showStudyContent()`, update to include the right-side panel structure:

```js
showStudyContent(content) {
  const body = document.querySelector('.space-modal-body');
  if (body) {
    const preview = content.length > 2000 ? content.substring(0, 2000) + '...' : content;
    body.innerHTML = `
      <div class="space-study-layout">
        <div class="space-study-main">
          <h3 style="color: var(--text-primary, #fff); margin-bottom: 12px;">File Content Preview</h3>
          <div class="space-study-content">${this.escapeHtml(preview)}</div>
          <div class="space-study-result" id="study-result-placeholder">Waiting for AI analysis...</div>
        </div>
        <div class="space-study-graph-panel hidden" id="studyGraphPanel">
          <div class="study-graph-header">
            <span>Knowledge Graph</span>
            <button class="study-graph-toggle" id="studyGraphToggle">−</button>
          </div>
          <div class="study-graph-canvas" id="studyGraphCanvas"></div>
          <div class="study-graph-actions">
            <button class="space-btn" id="viewOnGraphBtn">View on Main Map</button>
          </div>
        </div>
      </div>
    `;
  }
},
```

- [ ] **Step 2: Show overlay after study completes**

In `showStudyResult(result)`, add after displaying the result:

```js
showStudyResult(result) {
  const placeholder = document.getElementById('study-result-placeholder');
  if (placeholder) {
    placeholder.innerHTML = `<strong>AI Analysis:</strong>\n\n${this.escapeHtml(typeof result === 'string' ? result : JSON.stringify(result, null, 2))}`;
    placeholder.classList.add('space-study-result');
    placeholder.style.display = 'block';
  }

  // Show knowledge graph overlay if entities were extracted
  if (this.lastStudyEntities && this.lastStudyEntities.length > 0) {
    const panel = document.getElementById('studyGraphPanel');
    const canvas = document.getElementById('studyGraphCanvas');
    if (panel && canvas && !window.GraphIntegration) {
      // Load the integration script if not already loaded
      const script = document.createElement('script');
      script.src = '/js/graph-integration.js';
      script.onload = () => this._renderStudyOverlay();
      document.head.appendChild(script);
    } else if (panel && canvas) {
      this._renderStudyOverlay();
    }
  }

  this.showToast('Study complete', 'success');
},

_renderStudyOverlay() {
  const panel = document.getElementById('studyGraphPanel');
  const canvas = document.getElementById('studyGraphCanvas');
  if (!panel || !canvas || !this.lastStudyEntities) return;

  panel.classList.remove('hidden');
  const formatted = window.GraphIntegration.formatEntitiesForGraph(
    this.lastStudyEntities,
    this.lastStudyFileId || 'unknown',
    this.lastStudyFilename || 'Document'
  );
  window._studyOverlayCy = window.GraphIntegration.createOverlayCytoscape(canvas, formatted.nodes, formatted.edges);

  const viewBtn = document.getElementById('viewOnGraphBtn');
  if (viewBtn) {
    viewBtn.addEventListener('click', () => {
      window.postMessage({
        type: 'STUDY_COMPLETE',
        entities: this.lastStudyEntities,
        fileId: this.lastStudyFileId,
        fileName: this.lastStudyFilename
      }, '*');
      this.showToast('Opening in graph...', 'success');
    });
  }
},
```

- [ ] **Step 3: Add collapse toggle for the panel**

Add to `showStudyResult`:
```js
const toggleBtn = document.getElementById('studyGraphToggle');
if (toggleBtn) {
  toggleBtn.addEventListener('click', () => {
    const panel = document.getElementById('studyGraphPanel');
    const canvas = document.getElementById('studyGraphCanvas');
    const isCollapsed = panel.classList.contains('collapsed');
    if (isCollapsed) {
      panel.classList.remove('collapsed');
      canvas.style.display = 'block';
      toggleBtn.textContent = '−';
    } else {
      panel.classList.add('collapsed');
      canvas.style.display = 'none';
      toggleBtn.textContent = '+';
    }
  });
}
```

- [ ] **Step 4: Commit**

```bash
git add js/space.js
git commit -m "feat(study): add overlay knowledge graph panel to study modal"
```

---

## Task 6: Update graph.js — Listen for STUDY_COMPLETE + Inject Nodes

**Files:**
- Modify: `js/graph.js`

- [ ] **Step 1: Ensure graph-integration.js is loaded**

Add after the existing script loading section in `graph/index.html` (or at the end of graph.js init):

```js
const script = document.createElement('script');
script.src = '/js/graph-integration.js';
script.onload = () => console.log('GraphIntegration loaded');
document.head.appendChild(script);
```

- [ ] **Step 2: Add message listener in init()**

Add inside the `init()` function after `this.cy` is initialized:

```js
// Listen for STUDY_COMPLETE messages from space page
window.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'STUDY_COMPLETE') {
    if (window.GraphIntegration) {
      this.injectStudyNodes(e.data.entities, e.data.fileId, e.data.fileName);
    }
  }
});
```

- [ ] **Step 3: Add injectStudyNodes method to GraphModule**

Add this method to the GraphModule object:

```js
injectStudyNodes(entities, fileId, fileName) {
  if (!entities || entities.length === 0) return;
  if (!window.GraphIntegration) return;

  const formatted = window.GraphIntegration.formatEntitiesForGraph(entities, fileId, fileName);

  // Check if nodes already exist (dedup)
  const existingIds = new Set(this.cy.nodes().map(n => n.id()));
  const newNodes = formatted.nodes.filter(n => !existingIds.has(n.data.id));
  const newEdges = formatted.edges.filter(e => !existingIds.has(e.data.source) && !existingIds.has(e.data.target));

  if (newNodes.length === 0) {
    this.showToast('Entities already in graph', 'success');
    return;
  }

  window.GraphIntegration.injectIntoCytoscape(this.cy, newNodes, newEdges);

  // Fit to show new nodes
  setTimeout(() => {
    const newNodeIds = newNodes.map(n => n.data.id);
    const newCyNodes = this.cy.nodes().filter(n => newNodeIds.includes(n.id()));
    if (newCyNodes.length > 0) {
      this.cy.animate({
        fit: { eles: newCyNodes, padding: 100 },
        duration: 400,
        easing: 'ease-out'
      });
    }
  }, 900);

  this.showToast(`+${newNodes.length} entity nodes injected`, 'success');
},
```

- [ ] **Step 4: Add findSuggestedConnections to node detail panel**

In the `showNodeDetailPanel()` function, after rendering the connections list, add a suggestions section when the node type is `ai_entity`:

```js
// After the connections list in showNodeDetailPanel
if (nodeData.type === 'ai_entity' && window.GraphIntegration) {
  const suggestions = window.GraphIntegration.findSuggestedConnections(this.cy, this.cy.$('#' + CSS.escape(nodeId)));
  if (suggestions.length > 0) {
    const suggestionHtml = `
      <div class="node-panel-suggestions">
        <h3>Suggested Links</h3>
        <div class="suggestions-list">
          ${suggestions.map(s => `
            <div class="suggestion-item">
              <span class="suggestion-label" style="color:${s.color}">${s.label}</span>
              <span class="suggestion-type">${s.type}</span>
              <span class="suggestion-score">${s.score}%</span>
              <button class="graph-btn connect-btn" data-target="${s.nodeId}">Connect</button>
            </div>
          `).join('')}
        </div>
      </div>
    `;
    connectionsList.insertAdjacentHTML('afterend', suggestionHtml);

    // Wire up connect buttons
    connectionsList.parentElement.querySelectorAll('.connect-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const targetId = btn.dataset.target;
        try {
          await fetch('/api/graph/relate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sourceId: nodeId,
              targetId: targetId,
              relationshipType: 'related_to'
            })
          });
          btn.textContent = 'Connected';
          btn.disabled = true;
          this.loadGraph();
        } catch (err) {
          console.error('Failed to create connection:', err);
        }
      });
    });
  }
}
```

- [ ] **Step 5: Test the STUDY_COMPLETE flow**

1. Open `/space`, study a file, verify the overlay panel appears
2. Click "View on Main Map" — the page should navigate to `/graph` with the entities injected
3. Click an entity node, verify "Suggested Links" appear

- [ ] **Step 6: Commit**

```bash
git add js/graph.js graph/index.html
git commit -m "feat(graph): inject STUDY_COMPLETE nodes and show suggested connections"
```

---

## Task 7: Add AI Studies Sidebar Tab

**Files:**
- Modify: `js/graph.js`, `css/graph.css`, `graph/index.html`

- [ ] **Step 1: Add AI Studies section to the sidebar HTML**

In `graph/index.html`, add inside `#graphSidebar` before the closing `</aside>`:

```html
<section class="sidebar-section" id="aiStudiesSection" style="display:none;">
  <h3 class="sidebar-title">AI Studies</h3>
  <div class="ai-studies-list" id="aiStudiesList">
    <div class="sidebar-loading">Loading...</div>
  </div>
</section>
```

- [ ] **Step 2: Add loadAIStudies() to GraphModule**

```js
async loadAIStudies() {
  const section = document.getElementById('aiStudiesSection');
  const list = document.getElementById('aiStudiesList');
  if (!section || !list) return;

  section.style.display = 'block';

  try {
    const res = await fetch('/api/graph/studies/anonymous');
    const { studies } = await res.json();

    if (!studies || studies.length === 0) {
      list.innerHTML = '<div class="sidebar-empty">No studies yet. Study a file to see it here.</div>';
      return;
    }

    list.innerHTML = studies.map(study => `
      <div class="ai-study-item" data-file-id="${study.fileId}">
        <div class="ai-study-header">
          <span class="ai-study-label">${study.entities[0]?.label || 'Document'}</span>
          <span class="ai-study-count">${study.entities.length} entities</span>
        </div>
        <div class="ai-study-entities hidden">
          ${study.entities.map(e => `
            <span class="ai-entity-chip" style="border-color:${window.GraphIntegration?.ENTITY_COLORS[e.type] || '#64748b'}">
              ${e.label}
            </span>
          `).join('')}
        </div>
      </div>
    `).join('');

    // Wire up expand/collapse
    list.querySelectorAll('.ai-study-header').forEach(header => {
      header.addEventListener('click', () => {
        const entities = header.nextElementSibling;
        entities.classList.toggle('hidden');
        header.classList.toggle('expanded');
      });
    });

    // Wire up click to inject
    list.querySelectorAll('.ai-study-item').forEach(item => {
      item.addEventListener('click', async (e) => {
        if (e.target.classList.contains('ai-entity-chip')) return;
        const fileId = item.dataset.fileId;
        const study = studies.find(s => s.fileId === fileId);
        if (study && window.GraphIntegration) {
          this.injectStudyNodes(study.entities, fileId, fileId);
        }
      });
    });
  } catch (err) {
    list.innerHTML = '<div class="sidebar-empty">Failed to load studies</div>';
  }
},
```

- [ ] **Step 3: Call loadAIStudies() from init()**

Add after the initial graph load in `init()`:
```js
this.loadAIStudies();
```

- [ ] **Step 4: Add CSS for AI Studies section**

Add to `css/graph.css`:

```css
.ai-studies-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ai-study-item {
  cursor: pointer;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--bg);
  transition: background 0.1s;
}

.ai-study-item:hover {
  background: rgba(255,255,255,0.05);
}

.ai-study-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
}

.ai-study-label {
  color: var(--text);
  font-weight: 600;
}

.ai-study-count {
  color: var(--text-secondary);
  font-size: 10px;
}

.ai-study-entities {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 6px;
}

.ai-study-entities.hidden {
  display: none;
}

.ai-entity-chip {
  font-size: 10px;
  padding: 2px 6px;
  border-radius: 10px;
  border: 1px solid;
  color: var(--text);
  background: transparent;
}

.sidebar-empty {
  font-size: 12px;
  color: var(--text-secondary);
  text-align: center;
  padding: 8px 0;
}

.sidebar-loading {
  font-size: 12px;
  color: var(--text-secondary);
  text-align: center;
}
```

- [ ] **Step 5: Commit**

```bash
git add js/graph.js css/graph.css graph/index.html
git commit -m "feat(graph): add AI Studies sidebar tab showing past analyses"
```

---

## Task 8: CSS Overlay Styles + Suggested Connections

**Files:**
- Modify: `css/styles.css`

- [ ] **Step 1: Add overlay panel styles for study modal**

Add at the end of `css/styles.css`:

```css
/* Study Knowledge Graph Overlay */
.space-study-layout {
  display: flex;
  gap: 16px;
  height: 100%;
}

.space-study-main {
  flex: 1;
  overflow-y: auto;
}

.space-study-graph-panel {
  width: 280px;
  flex-shrink: 0;
  background: var(--bg, #0a0a0f);
  border: 1px solid var(--border, #1e1e2e);
  border-radius: 8px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  transition: all 0.2s ease;
}

.space-study-graph-panel.hidden {
  display: none;
}

.space-study-graph-panel.collapsed .study-graph-canvas {
  display: none;
}

.study-graph-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  font-weight: 700;
  color: var(--text-secondary, #8b8b9a);
  text-transform: uppercase;
  letter-spacing: 0.08em;
}

.study-graph-toggle {
  background: none;
  border: none;
  color: var(--text-secondary, #8b8b9a);
  cursor: pointer;
  font-size: 16px;
  padding: 0;
  line-height: 1;
}

.study-graph-toggle:hover {
  color: var(--primary, #00ff88);
}

.study-graph-canvas {
  height: 250px;
  background: #0a0a0f;
  border-radius: 6px;
  overflow: hidden;
}

.study-graph-actions {
  margin-top: auto;
}

/* Node Detail Panel — Suggested Connections */
.node-panel-suggestions {
  margin-top: 16px;
}

.node-panel-suggestions h3 {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: #00e5ff;
  margin: 0 0 10px;
  font-weight: 700;
}

.suggestions-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.suggestion-item {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  padding: 6px 8px;
  background: var(--bg, #0a0a0f);
  border-radius: 6px;
}

.suggestion-label {
  flex: 1;
  font-weight: 600;
}

.suggestion-type {
  color: var(--text-secondary, #8b8b9a);
  font-size: 10px;
}

.suggestion-score {
  color: #00e5ff;
  font-family: 'JetBrains Mono', monospace;
  font-size: 10px;
}

.connect-btn {
  padding: 3px 8px;
  font-size: 10px;
  background: transparent;
  border: 1px solid var(--primary, #00ff88);
  color: var(--primary, #00ff88);
  border-radius: 4px;
  cursor: pointer;
  transition: all 0.15s;
}

.connect-btn:hover {
  background: var(--primary, #00ff88);
  color: #000;
}

.connect-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
```

- [ ] **Step 2: Commit**

```bash
git add css/styles.css
git commit -m "feat: add overlay panel and suggested connection styles"
```

---

## Spec Coverage Check

| Spec Section | Task |
|---|---|
| Extended Ollama prompt | Task 1 |
| POST /api/graph/study-entities | Task 3 |
| GET /api/graph/studies/:username | Task 3 |
| Approach A: Overlay panel | Tasks 4, 5 |
| Approach B: Instant node injection | Tasks 4, 6 |
| Approach C: Sub-graph history tab | Tasks 3, 7 |
| Approach D: Suggested connections | Tasks 4, 6 |
| graph-integration.js | Task 4 |
| ai_entity node type | Task 2 |
| Error handling (sessionStorage retry) | Deferred — logged as TODO in code |

---

## Self-Review

1. **Spec coverage**: All 4 approaches covered. The `graph_relations` deduplication via `ON CONFLICT DO NOTHING` handles re-studying the same file.
2. **Placeholder scan**: No TBD/TODO in plan steps. All code is explicit.
3. **Type consistency**: Function names match across tasks: `saveStudyEntities` (Task 2) is imported in Task 3. `formatEntitiesForGraph` (Task 4) is called in Tasks 5 and 6. Entity node IDs use the `ai_entity:{type}:{label}` format throughout.
4. **One gap**: The `ai_entity` node type is added to `ENTITY_TYPES` in Task 2, but `getGraph()` needs to return these nodes when `types=ai_entity` is requested. If `getGraph()` queries only the 7 existing tables (users, submissions, files, etc.), it won't return `ai_entity` nodes. This needs a fix in Task 2 — add a query path for `ai_entity` type in `getGraph()` that reads from `graph_relations`.
