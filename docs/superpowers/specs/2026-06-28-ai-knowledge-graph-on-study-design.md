# AI Knowledge Graph on Study — Design Spec

> **Feature:** When a user studies a document, extract structured entities from the AI and visualize them as a knowledge graph surfaced through 4 approaches: overlay panel, instant node injection, sub-graph history tab, and suggested connections.

## Context

The `/graph` page renders a force-directed mind map of all blnq.org entities. When a user studies a document (e.g., a resume) via the AI study flow in `/space`, the AI analyzes it but the result is only freeform text. This feature extends the study prompt to also return structured entities, stores them in `graph_relations`, and surfaces them through 4 simultaneous UI approaches.

---

## 1. Data Layer

### Extended Study Prompt

**File:** `api/server.js` — `POST /api/study/stream` endpoint

The Ollama prompt is extended to request structured JSON entities alongside the text analysis. The prompt appends:

```
After your analysis, respond with a JSON block like:
{"entities":[{"type":"skill","label":"Python","weight":0.9},{"type":"experience","label":"Software Engineer","weight":0.8}]}
```

The streaming response is assembled client-side. The final chunk's `done: true` payload is parsed for the JSON block.

### New API Endpoint

**File:** `api/routes/graph.js`

```
POST /api/graph/study-entities
Body: { fileId, fileName, username, entities: [{type, label, weight}] }
```

- Persists each entity as a node of type `ai_entity` if it doesn't already exist
- Creates a `ai_extracted_from` edge from each entity node to the source file node
- Returns `{ nodes[], edges[] }` for immediate rendering
- Entities are keyed by `ai_entity:{type}:{label}` to deduplicate across studies

### Database Schema (reuse existing)

**Table:** `graph_relations` (already exists)
- `source_id`: the file node id (e.g., `file_uf_xxx`)
- `target_id`: the entity node id (e.g., `ai_entity:skill:Python`)
- `relationship_type`: `ai_extracted_from` | `suggests_connection`
- `created_by`: `ai` (system user)

**New node type** added to `ENTITY_TYPES` in `graphService.js`:
- `ai_entity` — AI-extracted entities (skills, experience, education, etc.)

---

## 2. Approach A — Overlay Panel

### Trigger
When the AI study stream completes with `done: true`, if the study modal is open, the right panel animates in.

### Placement
Inside the study modal (`.space-modal`), a right-side drawer slides in (width: 320px) beside the file preview.

### Visual
- Header: "Knowledge Graph" with a toggle chevron to collapse
- Mini Cytoscape canvas (height: 300px) showing entity nodes connected to a central "Document" root
- Node colors: `skill` → purple, `experience` → blue, `education` → teal, `other` → gray
- Nodes are draggable within the mini-canvas
- "View on Main Map" button at the bottom — sends `STUDY_COMPLETE` message

### Implementation
- **File:** `js/space.js` — `showStudyResult()` extended to accept entities and render overlay
- **New:** `js/graph-integration.js` — shared `StudyGraphOverlay` class, Cytoscape mini-instance
- Overlay Cytoscape uses `cola` layout, same style system as main graph

---

## 3. Approach B — Instant Node Injection

### Trigger
When study completes on any page, fire `window.postMessage({ type: 'STUDY_COMPLETE', entities, fileId, fileName })`.

### Main Graph Page
`js/graph.js` listens for `message` events:
```js
window.addEventListener('message', (e) => {
  if (e.data.type === 'STUDY_COMPLETE') {
    GraphModule.injectStudyNodes(e.data.entities, e.data.fileId);
  }
});
```

### `injectStudyNodes(entities, fileId)`
1. For each entity, create a Cytoscape node with a unique `ai_entity:{type}:{label}` id
2. Create `ai_extracted_from` edges from each entity node to the file node
3. `cy.add(nodes)` with `selected: false`
4. Run `cy.nodes('[isGhost]').remove()` to remove any ghost placeholder nodes at the file's boundary
5. Re-layout with `cose` on just the new subgraph (not full graph)
6. Animate new nodes with a pop scale effect (`scale: 0.1` → `scale: 1`, 300ms spring)
7. If current view doesn't contain the new nodes, `cy.center(cy.nodes())` to fit

### Ghost Nodes
The existing ghost node mechanism at graph boundary edges is unchanged. New nodes are injected as real nodes, not ghost nodes.

---

## 4. Approach C — Sub-graph History Tab

### New Sidebar Section
In the graph sidebar (`#graphSidebar`), a new collapsible section:

```
▼ AI Studies
  ├─ resume_2026-06-28.pdf  [3 entities]  ▶
  ├─ resume_2026-06-25.pdf  [5 entities]  ▶
  └─ ...
```

### Data Source
`GET /api/graph/studies/:username` — returns all past studies for a user from `graph_relations` where `created_by = 'ai'` and edge type is `ai_extracted_from`, grouped by source file.

### Interaction
Clicking a study row expands it inline to show its entity subgraph in the main canvas (same as approach B injection). Clicking again collapses.

### Storage
Past studies are already persisted in `graph_relations`. No new storage needed — just a new query endpoint.

---

## 5. Approach D — Suggested Connections

### Trigger
After injecting entity nodes (approach B), run a similarity pass.

### Matching Logic
For each injected entity node, score against all existing graph nodes by label keyword overlap:

```
score = (commonWords / totalWords) * weight
```

If `score > 0.3`, create a "suggested" visual edge — rendered as a dashed cyan line with `opacity: 0.6`.

### Display
On the node detail panel (`#nodePanel`), when an entity node is selected, a "Suggested Links" section appears below connections:
- Lists matched existing nodes with match percentage
- "Connect" button on each fires `POST /api/graph/relate` to create a permanent edge
- "Dismiss" button removes the dashed suggestion edge

### Visual
Dashed cyan edges (`line-style: dashed`) are already distinguishable from solid `related_to` edges.

---

## 6. Shared Module — graph-integration.js

**File:** `js/graph-integration.js`

Exports:
- `StudyGraphOverlay` — renders the mini Cytoscape in the study modal
- `injectStudyNodes(cy, entities, fileId)` — adds entity nodes to a given Cytoscape instance
- `findSuggestedConnections(cy, entityNode)` — returns scored matches from existing nodes
- `formatEntitiesForGraph(entities)` — transforms API entity format to Cytoscape node/edge format

Loaded on both `/space` page (for overlay) and `/graph` page (for injection).

---

## 7. Error Handling

- If Ollama returns no entities JSON, approaches A/B/C/D silently degrade — study result still shows, no graph generated
- If `POST /api/graph/study-entities` fails, entities are held in `sessionStorage` and retried on next graph page visit
- If the main graph page is not loaded, `STUDY_COMPLETE` messages accumulate in a queue; on graph page load, queue is processed

---

## 8. Files to Create/Modify

### Create
- `js/graph-integration.js` — shared integration module
- `api/routes/graph.js` — add `POST /study-entities` and `GET /studies/:username`

### Modify
- `api/server.js` — extend Ollama prompt for structured entity extraction
- `api/services/graphService.js` — add `ai_entity` type, add `getStudyEntities()`, `saveStudyEntities()`
- `js/space.js` — call `StudyGraphOverlay` in `showStudyResult()`, fire `postMessage`
- `js/graph.js` — listen for `STUDY_COMPLETE`, add `injectStudyNodes()`, `findSuggestedConnections()`
- `css/styles.css` — overlay panel styles, suggested connection styles

---

## 9. Testing

- Study a PDF from `/space`, verify overlay panel appears with entity graph
- Open `/graph`, study a file, verify nodes appear in main canvas
- Expand "AI Studies" sidebar, verify past studies are listed
- Click a suggested connection "Connect", verify edge is persisted
- Reload `/graph`, verify injected nodes are still present (they're in the DB)
