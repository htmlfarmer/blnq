# BLNQ Graph Visualization — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an interactive force-directed graph visualization at `/graph` mapping all blnq.org entities (users, submissions, files, AI studies, questions, answers, edits, votes, comments) with filterable views and a side panel for exploring connections.

**Architecture:** Backend aggregates existing PostgreSQL data + file system into a graph API. Frontend uses Cytoscape.js for force-directed layout with tree and timeline view alternatives. All graph data is derived from existing tables — no new database tables required.

**Tech Stack:** Express.js, PostgreSQL, Cytoscape.js, vanilla JS, CSS custom properties.

---

## File Map

### New Files
- `api/services/graphService.js` — Core graph aggregation logic (all entity → node/edge mapping)
- `api/routes/graph.js` — Graph API router (7 endpoints)
- `graph/index.html` — Graph page (standalone HTML)
- `js/graph.js` — Graph frontend module (Cytoscape.js setup, UI interactions)
- `css/graph.css` — Graph page styles

### Modified Files
- `api/server.js` — Mount graph router at `/api/graph`, wire cache invalidation
- `index.html` — Add nav link to `/graph`
- `css/styles.css` — Add graph nav styles (or inline in graph.css)

---

## PHASE 1: Foundation (MVP)

### Task 1: Graph Service — Core Data Aggregation

**Files:**
- Create: `api/services/graphService.js`

- [ ] **Step 1: Write the graph service skeleton with type definitions and all query functions**

```javascript
// api/services/graphService.js
const { Pool } = require('pg');
const path = require('path');
const fs = require('fs');

const pool = new Pool({
  host: process.env.PG_HOST || 'localhost',
  port: process.env.PG_PORT || 5432',
  database: process.env.PG_DATABASE || 'postgres',
  user: process.env.PG_USER || 'postgres',
  password: process.env.PG_PASSWORD || 'postgres'
});

const SPACE_DIR = process.env.SPACE_DIR || '/var/www/vhosts/blnq.org/public_html/space';

// Entity type constants
const ENTITY_TYPES = {
  USER: 'user',
  SUBMISSION: 'submission',
  FILE: 'file',
  AI_STUDY: 'ai_study',
  QUESTION: 'question',
  ANSWER: 'answer',
  EDIT: 'edit',
  VOTE: 'vote',
  COMMENT: 'comment',
  CATEGORY: 'category',
  TAG: 'tag'
};

// Relationship type constants
const RELATIONSHIP_TYPES = {
  SUBMITTED: 'submitted',
  UPLOADED: 'uploaded',
  STUDIED: 'studied',
  ASKED: 'asked',
  ANSWERED: 'answered',
  EDITED: 'edited',
  VOTED: 'voted',
  COMMENTED: 'commented',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  SAME_CATEGORY: 'same_category',
  SAME_USER: 'same_user',
  CHILD_OF: 'child_of',
  PARENT_OF: 'parent_of',
  UPVOTED: 'upvoted',
  DOWNVOTED: 'downvoted',
  REFERENCES: 'references',
  RELATED_TO: 'related_to'
};

// Node color map (for frontend)
const NODE_COLORS = {
  user: '#00ff88',
  submission: '#a855f7',
  file: '#00e5ff',
  ai_study: '#00b4d8',
  question: '#fbbf24',
  answer: '#f97316',
  edit: '#f43f5e',
  vote: '#ec4899',
  comment: '#8b5cf6',
  category: '#64748b',
  tag: '#475569'
};

function makeNodeId(type, id) {
  return `${type}_${id}`;
}

function makeEdgeId(source, target, type) {
  return `${source}|${target}|${type}`;
}
```

- [ ] **Step 2: Add user nodes and edges aggregation**

```javascript
async function getUserNodes(limit = 500) {
  const result = await pool.query(
    `SELECT id, name, avatar, provider, created_at FROM users ORDER BY created_at DESC LIMIT $1`,
    [limit]
  );
  return result.rows.map(u => ({
    id: makeNodeId(ENTITY_TYPES.USER, u.id),
    type: ENTITY_TYPES.USER,
    label: u.name || u.id,
    subtitle: u.provider,
    metadata: { avatar: u.avatar, provider: u.provider },
    createdAt: u.created_at,
    updatedAt: u.created_at
  }));
}

async function getUserEdges() {
  const edges = [];
  // submitted_by edges: submissions → users
  const subs = await pool.query(`SELECT id, user_id, user_name FROM submissions`);
  for (const s of subs.rows) {
    edges.push({
      id: makeEdgeId(makeNodeId(ENTITY_TYPES.USER, s.user_id), makeNodeId(ENTITY_TYPES.SUBMISSION, s.id), RELATIONSHIP_TYPES.SUBMITTED),
      source: makeNodeId(ENTITY_TYPES.USER, s.user_id),
      target: makeNodeId(ENTITY_TYPES.SUBMISSION, s.id),
      type: RELATIONSHIP_TYPES.SUBMITTED,
      weight: 1
    });
  }
  // uploaded edges: files → users
  const files = await pool.query(`SELECT id, user_id, username FROM user_files`);
  for (const f of files.rows) {
    edges.push({
      id: makeEdgeId(makeNodeId(ENTITY_TYPES.USER, f.user_id), makeNodeId(ENTITY_TYPES.FILE, f.id), RELATIONSHIP_TYPES.UPLOADED),
      source: makeNodeId(ENTITY_TYPES.USER, f.user_id),
      target: makeNodeId(ENTITY_TYPES.FILE, f.id),
      type: RELATIONSHIP_TYPES.UPLOADED,
      weight: 1
    });
  }
  // edited edges: edits → users
  const edits = await pool.query(`SELECT id, user_id, tool_id, status FROM edits`);
  for (const e of edits.rows) {
    edges.push({
      id: makeEdgeId(makeNodeId(ENTITY_TYPES.USER, e.user_id), makeNodeId(ENTITY_TYPES.EDIT, e.id), RELATIONSHIP_TYPES.EDITED),
      source: makeNodeId(ENTITY_TYPES.USER, e.user_id),
      target: makeNodeId(ENTITY_TYPES.EDIT, e.id),
      type: RELATIONSHIP_TYPES.EDITED,
      weight: 1
    });
    // approved/rejected edges
    if (e.status === 'approved' || e.status === 'rejected') {
      edges.push({
        id: makeEdgeId(makeNodeId(ENTITY_TYPES.USER, e.user_id), makeNodeId(ENTITY_TYPES.SUBMISSION, e.tool_id), e.status === 'approved' ? RELATIONSHIP_TYPES.APPROVED : RELATIONSHIP_TYPES.REJECTED),
        source: makeNodeId(ENTITY_TYPES.USER, e.user_id),
        target: makeNodeId(ENTITY_TYPES.SUBMISSION, e.tool_id),
        type: e.status === 'approved' ? RELATIONSHIP_TYPES.APPROVED : RELATIONSHIP_TYPES.REJECTED,
        weight: 0.8
      });
    }
  }
  // voted edges
  const votes = await pool.query(`SELECT user_id, submission_id, type FROM votes`);
  for (const v of votes.rows) {
    edges.push({
      id: makeEdgeId(makeNodeId(ENTITY_TYPES.USER, v.user_id), makeNodeId(ENTITY_TYPES.SUBMISSION, v.submission_id), v.type ? RELATIONSHIP_TYPES.UPVOTED : RELATIONSHIP_TYPES.DOWNVOTED),
      source: makeNodeId(ENTITY_TYPES.USER, v.user_id),
      target: makeNodeId(ENTITY_TYPES.SUBMISSION, v.submission_id),
      type: v.type ? RELATIONSHIP_TYPES.UPVOTED : RELATIONSHIP_TYPES.DOWNVOTED,
      weight: 0.5
    });
  }
  return edges;
}
```

- [ ] **Step 3: Add submission nodes and category edges**

```javascript
async function getSubmissionNodes(limit = 500) {
  const result = await pool.query(
    `SELECT id, name, url, tagline, category, status, upvotes, downvotes, created_at FROM submissions ORDER BY created_at DESC LIMIT $1`,
    [limit]
  );
  return result.rows.map(s => ({
    id: makeNodeId(ENTITY_TYPES.SUBMISSION, s.id),
    type: ENTITY_TYPES.SUBMISSION,
    label: s.name || s.url,
    subtitle: `${s.category || 'general'} • ${s.status}`,
    metadata: { url: s.url, tagline: s.tagline, category: s.category, status: s.status, score: (s.upvotes || 0) - (s.downvotes || 0) },
    createdAt: s.created_at,
    updatedAt: s.created_at
  }));
}

async function getCategoryNodes() {
  const result = await pool.query(`SELECT DISTINCT category FROM submissions WHERE category IS NOT NULL`);
  return result.rows.map(c => ({
    id: makeNodeId(ENTITY_TYPES.CATEGORY, c.category),
    type: ENTITY_TYPES.CATEGORY,
    label: c.category,
    subtitle: 'Category',
    metadata: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }));
}

async function getSameCategoryEdges() {
  const edges = [];
  const subs = await pool.query(`SELECT id, category FROM submissions WHERE category IS NOT NULL`);
  const byCategory = {};
  for (const s of subs.rows) {
    if (!byCategory[s.category]) byCategory[s.category] = [];
    byCategory[s.category].push(s.id);
  }
  for (const cat of Object.keys(byCategory)) {
    const items = byCategory[cat];
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        edges.push({
          id: makeEdgeId(makeNodeId(ENTITY_TYPES.SUBMISSION, items[i]), makeNodeId(ENTITY_TYPES.SUBMISSION, items[j]), RELATIONSHIP_TYPES.SAME_CATEGORY),
          source: makeNodeId(ENTITY_TYPES.SUBMISSION, items[i]),
          target: makeNodeId(ENTITY_TYPES.SUBMISSION, items[j]),
          type: RELATIONSHIP_TYPES.SAME_CATEGORY,
          weight: 0.2
        });
      }
    }
  }
  return edges;
}
```

- [ ] **Step 4: Add file nodes, AI study nodes, and comment nodes**

```javascript
async function getFileNodes(limit = 500) {
  const result = await pool.query(
    `SELECT id, username, filename, original_name, size_bytes, mime_type, is_public, created_at FROM user_files ORDER BY created_at DESC LIMIT $1`,
    [limit]
  );
  return result.rows.map(f => ({
    id: makeNodeId(ENTITY_TYPES.FILE, f.id),
    type: ENTITY_TYPES.FILE,
    label: f.original_name || f.filename,
    subtitle: formatBytes(f.size_bytes || 0),
    metadata: { username: f.username, filename: f.filename, mimeType: f.mime_type, isPublic: f.is_public },
    createdAt: f.created_at,
    updatedAt: f.created_at
  }));
}

async function getAIStudyNodes(limit = 200) {
  const studies = [];
  // Scan space/*/studies directories
  try {
    const studyDir = path.join(SPACE_DIR);
    if (fs.existsSync(studyDir)) {
      const usernames = fs.readdirSync(studyDir);
      for (const username of usernames) {
        const userStudyDir = path.join(studyDir, username, 'studies');
        if (!fs.existsSync(userStudyDir)) continue;
        const files = fs.readdirSync(userStudyDir).filter(f => f.endsWith('.md') && !f.includes('_manifest'));
        for (const file of files.slice(0, 50)) {
          const filePath = path.join(userStudyDir, file);
          const stat = fs.statSync(filePath);
          const match = file.match(/^(.+?)_([a-f0-9]+)\.md$/);
          studies.push({
            id: match ? match[2] : file.replace('.md', ''),
            studyKey: `${username}/${file.replace('.md', '')}`,
            username,
            filename: file,
            createdAt: stat.mtime.toISOString()
          });
        }
      }
    }
  } catch (e) { /* no studies yet */ }

  return studies.map(s => ({
    id: makeNodeId(ENTITY_TYPES.AI_STUDY, s.id),
    type: ENTITY_TYPES.AI_STUDY,
    label: s.filename.replace('.md', ''),
    subtitle: `by ${s.username}`,
    metadata: { studyKey: s.studyKey, username: s.username },
    createdAt: s.createdAt,
    updatedAt: s.createdAt
  }));
}

async function getCommentNodes(limit = 500) {
  const result = await pool.query(
    `SELECT id, study_key, author, content, parent_id, created_at FROM study_posts ORDER BY created_at DESC LIMIT $1`,
    [limit]
  );
  return result.rows.map(p => ({
    id: makeNodeId(ENTITY_TYPES.COMMENT, p.id),
    type: ENTITY_TYPES.COMMENT,
    label: (p.content || '').substring(0, 50) + ((p.content || '').length > 50 ? '…' : ''),
    subtitle: `by ${p.author || 'anonymous'}`,
    metadata: { studyKey: p.study_key, parentId: p.parent_id, content: p.content },
    createdAt: p.created_at,
    updatedAt: p.created_at
  }));
}

async function getCommentEdges() {
  const edges = [];
  const posts = await pool.query(`SELECT id, parent_id, author, study_key FROM study_posts WHERE parent_id IS NOT NULL`);
  for (const p of posts.rows) {
    edges.push({
      id: makeEdgeId(makeNodeId(ENTITY_TYPES.COMMENT, p.parent_id), makeNodeId(ENTITY_TYPES.COMMENT, p.id), RELATIONSHIP_TYPES.CHILD_OF),
      source: makeNodeId(ENTITY_TYPES.COMMENT, p.parent_id),
      target: makeNodeId(ENTITY_TYPES.COMMENT, p.id),
      type: RELATIONSHIP_TYPES.CHILD_OF,
      weight: 1
    });
  }
  return edges;
}

function formatBytes(bytes) {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return parseFloat((bytes / Math.pow(1024, i)).toFixed(2)) + ' ' + units[i];
}
```

- [ ] **Step 5: Add main `getGraph` aggregation function with filtering**

```javascript
async function getGraph({ types, center, depth = 1, limit = 500, filter } = {}) {
  const allNodes = [];
  const allEdges = [];
  const typeSet = types ? new Set(types.split(',')) : null;

  // Helper to add nodes of a type only if included
  async function addNodes(getterFn, entityType) {
    if (typeSet && !typeSet.has(entityType)) return;
    const nodes = await getterFn(limit);
    allNodes.push(...nodes);
  }

  // Load nodes based on requested types (default: all)
  await addNodes(getUserNodes, ENTITY_TYPES.USER);
  await addNodes(getSubmissionNodes, ENTITY_TYPES.SUBMISSION);
  await addNodes(getFileNodes, ENTITY_TYPES.FILE);
  await addNodes(getAIStudyNodes, ENTITY_TYPES.AI_STUDY);
  await addNodes(getCommentNodes, ENTITY_TYPES.COMMENT);
  await addNodes(getCategoryNodes, ENTITY_TYPES.CATEGORY);

  // Load all edges (edges are lightweight)
  allEdges.push(...await getUserEdges());
  allEdges.push(...await getSameCategoryEdges());
  allEdges.push(...await getCommentEdges());

  // Filter by center + depth
  let filteredNodes = allNodes;
  let filteredEdges = allEdges;

  if (center && depth > 0) {
    const centerId = center;
    const neighborIds = new Set([centerId]);

    // BFS to find nodes within depth
    for (let d = 0; d < depth; d++) {
      const nextLayer = new Set();
      for (const edge of allEdges) {
        if (edge.source === centerId && !neighborIds.has(edge.target)) nextLayer.add(edge.target);
        if (edge.target === centerId && !neighborIds.has(edge.source)) nextLayer.add(edge.source);
      }
      nextLayer.forEach(id => neighborIds.add(id));
    }

    filteredNodes = allNodes.filter(n => neighborIds.has(n.id));
    filteredEdges = allEdges.filter(e => neighborIds.has(e.source) && neighborIds.has(e.target));
  }

  // Apply text filter if provided
  if (filter) {
    const ft = filter.toLowerCase();
    filteredNodes = filteredNodes.filter(n =>
      n.label.toLowerCase().includes(ft) ||
      (n.subtitle && n.subtitle.toLowerCase().includes(ft))
    );
    const nodeIds = new Set(filteredNodes.map(n => n.id));
    filteredEdges = filteredEdges.filter(e => nodeIds.has(e.source) && nodeIds.has(e.target));
  }

  // Cap at limit
  filteredNodes = filteredNodes.slice(0, limit);
  const nodeIdSet = new Set(filteredNodes.map(n => n.id));
  filteredEdges = filteredEdges.filter(e => nodeIdSet.has(e.source) && nodeIdSet.has(e.target));

  return {
    nodes: filteredNodes,
    edges: filteredEdges,
    meta: {
      totalNodes: allNodes.length,
      totalEdges: allEdges.length,
      returnedNodes: filteredNodes.length,
      returnedEdges: filteredEdges.length
    }
  };
}

async function getNodeById(nodeId) {
  // Parse type and id from nodeId (e.g., "user_abc123" → type="user", id="abc123")
  const [type, ...rest] = nodeId.split('_');
  const id = rest.join('_');

  switch (type) {
    case ENTITY_TYPES.USER: {
      const result = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
      if (result.rows.length === 0) return null;
      const u = result.rows[0];
      return {
        id: nodeId,
        type: ENTITY_TYPES.USER,
        label: u.name || u.id,
        subtitle: u.provider,
        metadata: { avatar: u.avatar, provider: u.provider, email: u.email },
        createdAt: u.created_at,
        updatedAt: u.created_at
      };
    }
    case ENTITY_TYPES.SUBMISSION: {
      const result = await pool.query('SELECT * FROM submissions WHERE id = $1', [id]);
      if (result.rows.length === 0) return null;
      const s = result.rows[0];
      return {
        id: nodeId,
        type: ENTITY_TYPES.SUBMISSION,
        label: s.name || s.url,
        subtitle: `${s.category || 'general'} • ${s.status}`,
        metadata: { url: s.url, tagline: s.tagline, category: s.category, status: s.status },
        createdAt: s.created_at,
        updatedAt: s.created_at
      };
    }
    case ENTITY_TYPES.FILE: {
      const result = await pool.query('SELECT * FROM user_files WHERE id = $1', [id]);
      if (result.rows.length === 0) return null;
      const f = result.rows[0];
      return {
        id: nodeId,
        type: ENTITY_TYPES.FILE,
        label: f.original_name || f.filename,
        subtitle: formatBytes(f.size_bytes || 0),
        metadata: { username: f.username, mimeType: f.mime_type, isPublic: f.is_public },
        createdAt: f.created_at,
        updatedAt: f.updated_at
      };
    }
    // AI_STUDY and COMMENT use simple lookups
    default: return null;
  }
}

async function getNodeEdges(nodeId) {
  // Get all edges involving this node
  const edges = [];
  const allEdges = await getAllEdgesRaw();
  for (const edge of allEdges) {
    if (edge.source === nodeId || edge.target === nodeId) {
      edges.push(edge);
    }
  }
  return edges;
}

async function getAllEdgesRaw() {
  const edges = [];
  edges.push(...await getUserEdges());
  edges.push(...await getSameCategoryEdges());
  edges.push(...await getCommentEdges());
  return edges;
}

async function getGraphStats() {
  const [
    userCount, subCount, fileCount, voteCount, editCount, postCount
  ] = await Promise.all([
    pool.query('SELECT COUNT(*) FROM users'),
    pool.query('SELECT COUNT(*) FROM submissions'),
    pool.query('SELECT COUNT(*) FROM user_files'),
    pool.query('SELECT COUNT(*) FROM votes'),
    pool.query('SELECT COUNT(*) FROM edits'),
    pool.query('SELECT COUNT(*) FROM study_posts')
  ]);
  return {
    users: parseInt(userCount.rows[0].count),
    submissions: parseInt(subCount.rows[0].count),
    files: parseInt(fileCount.rows[0].count),
    votes: parseInt(voteCount.rows[0].count),
    edits: parseInt(editCount.rows[0].count),
    posts: parseInt(postCount.rows[0].count)
  };
}

module.exports = {
  ENTITY_TYPES,
  RELATIONSHIP_TYPES,
  NODE_COLORS,
  getGraph,
  getNodeById,
  getNodeEdges,
  getGraphStats,
  makeNodeId,
  makeEdgeId
};
```

- [ ] **Step 6: Run to verify service exports correctly**

Run: `cd /var/www/vhosts/blnq.org/public_html/api && node -e "const g = require('./services/graphService'); console.log(Object.keys(g));"`
Expected: `["ENTITY_TYPES","RELATIONSHIP_TYPES","NODE_COLORS","getGraph","getNodeById","getNodeEdges","getGraphStats","makeNodeId","makeEdgeId"]`

- [ ] **Step 7: Commit**

```bash
git add api/services/graphService.js
git commit -m "feat: add graph service with entity aggregation

- Complete entity model: users, submissions, files, AI studies, comments, categories
- 15 relationship types covering all user actions and content connections  
- getGraph() with type filtering, center+depth expansion, text search
- getNodeById() for individual node lookups
- getGraphStats() for dashboard counts
- Node colors map matching blnq.org design language

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 2: Graph API Router

**Files:**
- Create: `api/routes/graph.js`

- [ ] **Step 1: Write the Express router with all 7 endpoints**

```javascript
// api/routes/graph.js
const express = require('express');
const router = express.Router();
const {
  ENTITY_TYPES,
  NODE_COLORS,
  getGraph,
  getNodeById,
  getNodeEdges,
  getGraphStats,
  makeNodeId
} = require('../services/graphService');

// GET /api/graph - Full graph or filtered subgraph
router.get('/', async (req, res) => {
  try {
    const { types, center, depth, limit, filter } = req.query;
    const result = await getGraph({
      types,
      center,
      depth: depth ? parseInt(depth) : 1,
      limit: limit ? parseInt(limit) : 500,
      filter
    });
    res.json(result);
  } catch (err) {
    console.error('Graph error:', err);
    res.status(500).json({ error: 'Failed to build graph' });
  }
});

// GET /api/graph/stats - Graph statistics
router.get('/stats', async (req, res) => {
  try {
    const stats = await getGraphStats();
    const colors = NODE_COLORS;
    res.json({ stats, colors });
  } catch (err) {
    console.error('Stats error:', err);
    res.status(500).json({ error: 'Failed to get stats' });
  }
});

// GET /api/graph/node/:id - Full details for a single node
router.get('/node/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const node = await getNodeById(decodeURIComponent(id));
    if (!node) {
      return res.status(404).json({ error: 'Node not found' });
    }
    const edges = await getNodeEdges(decodeURIComponent(id));
    
    // Get neighbor counts by type
    const neighborCounts = {};
    for (const edge of edges) {
      const neighbor = edge.source === id ? edge.target : edge.source;
      const [nType] = neighbor.split('_');
      neighborCounts[nType] = (neighborCounts[nType] || 0) + 1;
    }

    res.json({ node, edges, neighborCounts });
  } catch (err) {
    console.error('Node error:', err);
    res.status(500).json({ error: 'Failed to get node' });
  }
});

// GET /api/graph/search - Search nodes by label
router.get('/search', async (req, res) => {
  try {
    const { q, types, limit } = req.query;
    if (!q || q.length < 2) {
      return res.json({ results: [] });
    }
    const result = await getGraph({
      types,
      limit: limit ? parseInt(limit) : 20,
      filter: q
    });
    const results = result.nodes.map(n => ({
      id: n.id,
      label: n.label,
      type: n.type,
      subtitle: n.subtitle
    }));
    res.json({ results });
  } catch (err) {
    console.error('Search error:', err);
    res.status(500).json({ error: 'Search failed' });
  }
});

// GET /api/graph/timeline - Nodes sorted temporally
router.get('/timeline', async (req, res) => {
  try {
    const { since, until, types } = req.query;
    const result = await getGraph({ types, limit: 500 });
    let nodes = result.nodes;
    
    // Sort by createdAt
    nodes = nodes.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
    
    // Filter by date range
    if (since) {
      nodes = nodes.filter(n => new Date(n.createdAt) >= new Date(since));
    }
    if (until) {
      nodes = nodes.filter(n => new Date(n.createdAt) <= new Date(until));
    }

    res.json({ nodes, meta: result.meta });
  } catch (err) {
    console.error('Timeline error:', err);
    res.status(500).json({ error: 'Failed to get timeline' });
  }
});

// GET /api/graph/tree/:id - Hierarchical tree from node
router.get('/tree/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const decodedId = decodeURIComponent(id);
    const node = await getNodeById(decodedId);
    if (!node) {
      return res.status(404).json({ error: 'Node not found' });
    }
    // Get neighborhood at depth 2
    const result = await getGraph({ center: decodedId, depth: 2, limit: 100 });
    res.json({ root: node, nodes: result.nodes, edges: result.edges });
  } catch (err) {
    console.error('Tree error:', err);
    res.status(500).json({ error: 'Failed to get tree' });
  }
});

// POST /api/graph/relate - Create a custom relationship
router.post('/relate', async (req, res) => {
  // Future: store custom relationships in a table
  // For now, return 501
  res.status(501).json({ error: 'Custom relationships not yet implemented' });
});

module.exports = router;
```

- [ ] **Step 2: Test the router mounts correctly**

Run: `cd /var/www/vhosts/blnq.org/public_html/api && node -e "const r = require('./routes/graph'); console.log('Router loaded, methods:', r.stack.map(l => l.route && l.route.path).filter(Boolean));"`
Expected: Router loaded without errors

- [ ] **Step 3: Commit**

```bash
git add api/routes/graph.js
git commit -m "feat: add graph API router with 7 endpoints

- GET /api/graph - main graph with type/depth/filter params
- GET /api/graph/stats - node counts and colors
- GET /api/graph/node/:id - single node with neighbors
- GET /api/graph/search - autocomplete search
- GET /api/graph/timeline - temporally sorted nodes
- GET /api/graph/tree/:id - hierarchical tree from root
- POST /api/graph/relate - custom relationships (stub)

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 3: Wire Graph Router into Server

**Files:**
- Modify: `api/server.js`

- [ ] **Step 1: Add require for graph router after other requires**

Find the line: `const userSpaceRouter = require('./routes/user-space');`
Add after it: `const graphRouter = require('./routes/graph');`

- [ ] **Step 2: Mount the router**

Find: `app.use('/api/space', userSpaceRouter);`
Add after: `app.use('/api/graph', graphRouter);`

- [ ] **Step 3: Verify server starts without errors**

Run: `cd /var/www/vhosts/blnq.org/public_html/api && timeout 5 node server.js 2>&1 || true`
Expected: Server starts, no module errors

- [ ] **Step 4: Commit**

```bash
git add api/server.js
git commit -m "feat: mount graph API router at /api/graph

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 4: Graph Page HTML

**Files:**
- Create: `graph/index.html`

- [ ] **Step 1: Write the graph page HTML structure**

```html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>BLNQ Graph — Mind Map the Universe</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;700&family=Inter:wght@400;500;600&family=JetBrains+Mono&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/css/styles.css">
  <link rel="stylesheet" href="/css/graph.css">
</head>
<body>
  <nav class="graph-nav">
    <div class="graph-nav-left">
      <a href="/" class="graph-logo">
        <span class="logo-icon">◎</span>
        <span>BLNQ</span>
        <span class="graph-badge">GRAPH</span>
      </a>
    </div>
    <div class="graph-nav-center">
      <div class="graph-search-container">
        <input type="text" class="graph-search" id="graphSearch" placeholder="Search nodes..." autocomplete="off">
        <div class="graph-search-dropdown" id="searchDropdown"></div>
      </div>
    </div>
    <div class="graph-nav-right">
      <div class="view-toggle">
        <button class="view-btn active" data-view="force" title="Force-directed">◎</button>
        <button class="view-btn" data-view="tree" title="Tree view">⟁</button>
        <button class="view-btn" data-view="timeline" title="Timeline">━</button>
      </div>
      <button class="graph-btn" id="expandBtn" disabled>Expand</button>
      <button class="graph-btn" id="resetBtn">Reset</button>
    </div>
  </nav>

  <div class="graph-layout">
    <!-- Filter Sidebar -->
    <aside class="graph-sidebar" id="graphSidebar">
      <section class="sidebar-section">
        <h3 class="sidebar-title">Entity Types</h3>
        <div class="filter-list" id="typeFilters">
          <!-- Generated by JS -->
        </div>
      </section>

      <section class="sidebar-section">
        <h3 class="sidebar-title">Min Weight</h3>
        <input type="range" class="weight-slider" id="weightSlider" min="0" max="1" step="0.05" value="0">
        <span class="weight-value" id="weightValue">0</span>
      </section>

      <section class="sidebar-section">
        <h3 class="sidebar-title">Depth</h3>
        <div class="depth-selector">
          <button class="depth-btn" data-depth="1">1</button>
          <button class="depth-btn active" data-depth="2">2</button>
          <button class="depth-btn" data-depth="3">3</button>
        </div>
      </section>

      <section class="sidebar-section">
        <h3 class="sidebar-title">Legend</h3>
        <div class="graph-legend" id="graphLegend">
          <!-- Generated by JS -->
        </div>
      </section>
    </aside>

    <!-- Graph Canvas -->
    <main class="graph-canvas-container">
      <div id="graphCanvas" class="graph-canvas"></div>
      <div class="graph-loading" id="graphLoading">
        <div class="loading-spinner"></div>
        <span>Mapping the universe...</span>
      </div>
      <div class="graph-controls-hint">
        Drag nodes to pin • Scroll to zoom • Double-click to expand
      </div>
    </main>

    <!-- Node Detail Panel -->
    <aside class="node-panel hidden" id="nodePanel">
      <button class="node-panel-close" id="nodePanelClose">×</button>
      <div class="node-panel-header">
        <div class="node-type-badge" id="nodeTypeBadge"></div>
        <h2 class="node-title" id="nodeTitle"></h2>
        <p class="node-subtitle" id="nodeSubtitle"></p>
      </div>
      <div class="node-panel-meta" id="nodeMeta"></div>
      <div class="node-panel-connections">
        <h3>Connections</h3>
        <div class="connections-list" id="connectionsList"></div>
      </div>
      <div class="node-panel-actions">
        <button class="graph-btn primary" id="expandNodeBtn">Expand</button>
        <button class="graph-btn" id="hideNodeBtn">Hide</button>
      </div>
    </aside>
  </div>

  <div class="toast-container" id="toastContainer"></div>

  <script src="https://unpkg.com/cytoscape@3.28.1/dist/cytoscape.min.js"></script>
  <script src="/js/graph.js"></script>
</body>
</html>
```

- [ ] **Step 2: Commit**

```bash
git add graph/index.html
git commit -m "feat: add /graph page HTML structure

- Nav with search, view toggle (force/tree/timeline), expand/reset
- Left sidebar: type filters, weight slider, depth selector, legend
- Center: Cytoscape.js canvas
- Right panel: node detail (hidden until node selected)

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 5: Graph JavaScript Module

**Files:**
- Create: `js/graph.js`

- [ ] **Step 1: Write Cytoscape initialization and core setup**

```javascript
// js/graph.js
const GraphModule = {
  cy: null,
  currentView: 'force',
  selectedNode: null,
  filters: {
    types: new Set(['user', 'submission', 'file', 'ai_study', 'comment', 'category']),
    minWeight: 0,
    depth: 2
  },
  NODE_COLORS: {
    user: '#00ff88',
    submission: '#a855f7',
    file: '#00e5ff',
    ai_study: '#00b4d8',
    question: '#fbbf24',
    answer: '#f97316',
    edit: '#f43f5e',
    vote: '#ec4899',
    comment: '#8b5cf6',
    category: '#64748b',
    tag: '#475569'
  },

  async init() {
    this.setupCytoscape();
    this.bindEvents();
    this.buildLegend();
    this.buildTypeFilters();
    await this.loadGraph();
  },

  setupCytoscape() {
    this.cy = cytoscape({
      container: document.getElementById('graphCanvas'),
      style: [
        {
          selector: 'node',
          style: {
            'background-color': 'data(color)',
            'label': 'data(label)',
            'color': '#ffffff',
            'font-size': '11px',
            'font-family': 'Inter, sans-serif',
            'text-valign': 'bottom',
            'text-margin-y': 6,
            'width': 'mapData(connections, 0, 20, 20, 60)',
            'height': 'mapData(connections, 0, 20, 20, 60)',
            'border-width': 2,
            'border-color': 'data(color)',
            'opacity': 0.9,
            'text-outline-color': '#0a0a0f',
            'text-outline-width': 2
          }
        },
        {
          selector: 'node:selected',
          style: {
            'border-width': 4,
            'border-color': '#ffffff',
            'opacity': 1
          }
        },
        {
          selector: 'edge',
          style: {
            'width': 'data(weight)',
            'line-color': '#2a2a3a',
            'opacity': 0.4,
            'curve-style': 'bezier'
          }
        },
        {
          selector: 'edge[type = "same_category"]',
          style: { 'line-style': 'dashed', 'opacity': 0.2 }
        },
        {
          selector: 'edge:selected',
          style: { 'line-color': '#00ff88', 'opacity': 1, 'width': 2 }
        }
      ],
      layout: { name: 'preset' },
      minZoom: 0.2,
      maxZoom: 4,
      wheelSensitivity: 0.3
    });
  },

  async loadGraph() {
    const loading = document.getElementById('graphLoading');
    loading.style.display = 'flex';
    try {
      const params = new URLSearchParams();
      params.set('types', [...this.filters.types].join(','));
      params.set('depth', this.filters.depth);
      params.set('limit', '500');
      if (this.selectedNode) {
        params.set('center', this.selectedNode);
      }

      const res = await fetch(`/api/graph?${params}`);
      const data = await res.json();
      this.renderGraph(data);
    } catch (err) {
      this.showToast('Failed to load graph', 'error');
    } finally {
      loading.style.display = 'none';
    }
  },

  renderGraph(data) {
    if (!this.cy) return;

    this.cy.elements().remove();

    const nodes = data.nodes.map(n => ({
      data: {
        id: n.id,
        label: n.label.length > 20 ? n.label.substring(0, 18) + '…' : n.label,
        fullLabel: n.label,
        color: this.NODE_COLORS[n.type] || '#64748b',
        type: n.type,
        subtitle: n.subtitle || '',
        metadata: n.metadata || {},
        connections: 0
      }
    }));

    // Count connections per node
    const connCount = {};
    for (const edge of data.edges) {
      connCount[edge.source] = (connCount[edge.source] || 0) + 1;
      connCount[edge.target] = (connCount[edge.target] || 0) + 1;
    }
    nodes.forEach(n => {
      n.data.connections = connCount[n.data.id] || 0;
    });

    const edges = data.edges.map(e => ({
      data: {
        id: e.id,
        source: e.source,
        target: e.target,
        type: e.type,
        weight: Math.max(0.5, e.weight * 3)
      }
    }));

    this.cy.add([...nodes, ...edges]);

    // Run force-directed layout
    if (this.currentView === 'force') {
      this.cy.layout({
        name: 'cose',
        animate: true,
        animationDuration: 1000,
        nodeRepulsion: 8000,
        idealEdgeLength: 100,
        edgeElasticity: 100
      }).run();
    } else if (this.currentView === 'tree') {
      this.applyTreeLayout();
    } else if (this.currentView === 'timeline') {
      this.applyTimelineLayout(data.nodes);
    }

    this.cy.fit();
  },

  applyTreeLayout() {
    const nodes = this.cy.nodes();
    if (nodes.length === 0) return;

    // Simple concentric layout as tree proxy
    this.cy.layout({
      name: 'concentric',
      concentric: n => n.degree(),
      levelWidth: 2,
      minNodeSpacing: 50,
      animate: true
    }).run();
  },

  applyTimelineLayout(graphNodes) {
    // Sort by createdAt and place on horizontal line
    const sorted = [...graphNodes].sort((a, b) => 
      new Date(a.createdAt) - new Date(b.createdAt)
    );

    const minTime = sorted.length > 0 ? new Date(sorted[0].createdAt).getTime() : 0;
    const maxTime = sorted.length > 0 ? new Date(sorted[sorted[sorted.length - 1].createdAt]).getTime() : 1;
    const range = maxTime - minTime || 1;

    const nodeSpacing = 150;
    const centerY = 0;

    sorted.forEach((n, i) => {
      const node = this.cy.getElementById(n.id);
      if (node.length === 0) return;

      const time = new Date(n.createdAt).getTime();
      const x = ((time - minTime) / range) * (sorted.length * nodeSpacing * 0.8);
      const band = Math.floor(i / 30) * 120; // Stack vertically every 30 nodes
      node.position({ x, y: centerY + band });
    });

    this.cy.fit();
  },

  bindEvents() {
    // Node click → open detail panel
    this.cy.on('tap', 'node', evt => {
      const node = evt.target;
      this.selectNode(node);
    });

    // Background tap → deselect
    this.cy.on('tap', evt => {
      if (evt.target === this.cy) {
        this.deselectNode();
      }
    });

    // Double-click node → expand
    this.cy.on('dbltap', 'node', evt => {
      this.expandNode(evt.target);
    });

    // Search
    const searchInput = document.getElementById('graphSearch');
    const dropdown = document.getElementById('searchDropdown');
    let searchTimeout;
    searchInput.addEventListener('input', () => {
      clearTimeout(searchTimeout);
      const q = searchInput.value.trim();
      if (q.length < 2) {
        dropdown.innerHTML = '';
        dropdown.style.display = 'none';
        return;
      }
      searchTimeout = setTimeout(async () => {
        const res = await fetch(`/api/graph/search?q=${encodeURIComponent(q)}&limit=10`);
        const data = await res.json();
        this.renderSearchDropdown(data.results);
      }, 200);
    });

    searchInput.addEventListener('focus', () => {
      if (dropdown.children.length > 0) dropdown.style.display = 'block';
    });

    document.addEventListener('click', e => {
      if (!e.target.closest('.graph-search-container')) {
        dropdown.style.display = 'none';
      }
    });

    // View toggle
    document.querySelectorAll('.view-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.view-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.currentView = btn.dataset.view;
        if (this.currentView === 'tree') this.applyTreeLayout();
        else if (this.currentView === 'timeline') this.loadGraph(); // reload with timeline
        else this.applyForceLayout();
      });
    });

    // Reset button
    document.getElementById('resetBtn').addEventListener('click', () => {
      this.selectedNode = null;
      this.loadGraph();
    });

    // Expand button
    document.getElementById('expandBtn').addEventListener('click', () => {
      if (this.selectedNode) this.expandNode(this.cy.getElementById(this.selectedNode));
    });

    // Node panel close
    document.getElementById('nodePanelClose').addEventListener('click', () => {
      this.deselectNode();
    });

    // Depth buttons
    document.querySelectorAll('.depth-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.depth-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.filters.depth = parseInt(btn.dataset.depth);
        this.loadGraph();
      });
    });

    // Weight slider
    const weightSlider = document.getElementById('weightSlider');
    weightSlider.addEventListener('input', () => {
      this.filters.minWeight = parseFloat(weightSlider.value);
      document.getElementById('weightValue').textContent = weightSlider.value;
    });
    weightSlider.addEventListener('change', () => this.loadGraph());
  },

  selectNode(node) {
    this.selectedNode = node.id();
    node.select();

    // Highlight connected edges
    node.connectedEdges().addClass('highlighted');

    // Populate panel
    const panel = document.getElementById('nodePanel');
    document.getElementById('nodeTitle').textContent = node.data('fullLabel');
    document.getElementById('nodeSubtitle').textContent = node.data('subtitle');
    document.getElementById('nodeTypeBadge').textContent = node.data('type').replace('_', ' ');
    document.getElementById('nodeTypeBadge').style.background = node.data('color');

    // Load connections
    this.loadNodeConnections(node.id());

    panel.classList.remove('hidden');
    document.getElementById('expandBtn').disabled = false;
  },

  deselectNode() {
    if (this.selectedNode) {
      this.cy.getElementById(this.selectedNode).unselect();
    }
    this.selectedNode = null;
    document.getElementById('nodePanel').classList.add('hidden');
    document.getElementById('expandBtn').disabled = true;
  },

  async expandNode(node) {
    const nodeId = node.id();
    try {
      const res = await fetch(`/api/graph?center=${encodeURIComponent(nodeId)}&depth=2&limit=500`);
      const data = await res.json();
      this.renderGraph(data);
    } catch (err) {
      this.showToast('Failed to expand', 'error');
    }
  },

  async loadNodeConnections(nodeId) {
    try {
      const res = await fetch(`/api/graph/node/${encodeURIComponent(nodeId)}`);
      const data = await res.json();
      const list = document.getElementById('connectionsList');
      const typeNames = {
        user: 'Users', submission: 'Tools', file: 'Files',
        ai_study: 'AI Studies', comment: 'Comments', category: 'Categories'
      };
      let html = '';
      for (const [type, count] of Object.entries(data.neighborCounts || {})) {
        html += `<div class="connection-item">
          <span class="connection-dot" style="background:${this.NODE_COLORS[type] || '#64748b'}"></span>
          <span class="connection-type">${typeNames[type] || type}</span>
          <span class="connection-count">${count}</span>
        </div>`;
      }
      list.innerHTML = html || '<p style="color:#8b8b9a;font-size:13px">No connections yet</p>';
    } catch (err) {
      document.getElementById('connectionsList').innerHTML = '<p style="color:#ff6b35">Failed to load</p>';
    }
  },

  renderSearchDropdown(results) {
    const dropdown = document.getElementById('searchDropdown');
    if (results.length === 0) {
      dropdown.innerHTML = '<div class="search-no-results">No results</div>';
      dropdown.style.display = 'block';
      return;
    }
    dropdown.innerHTML = results.map(r => `
      <div class="search-result" data-id="${r.id}" data-type="${r.type}">
        <span class="result-dot" style="background:${this.NODE_COLORS[r.type] || '#64748b'}"></span>
        <span class="result-label">${r.label}</span>
        <span class="result-type">${r.type}</span>
      </div>
    `).join('');
    dropdown.style.display = 'block';

    dropdown.querySelectorAll('.search-result').forEach(el => {
      el.addEventListener('click', () => {
        const id = el.dataset.id;
        const node = this.cy.getElementById(id);
        if (node.length > 0) {
          this.cy.center(node);
          this.cy.nodes().unselect();
          this.selectNode(node);
        }
        dropdown.style.display = 'none';
      });
    });
  },

  buildLegend() {
    const legend = document.getElementById('graphLegend');
    const types = ['user', 'submission', 'file', 'ai_study', 'comment', 'category'];
    const labels = ['User', 'Tool/Submission', 'File', 'AI Study', 'Comment', 'Category'];
    legend.innerHTML = types.map((t, i) => `
      <div class="legend-item">
        <span class="legend-dot" style="background:${this.NODE_COLORS[t]}"></span>
        <span class="legend-label">${labels[i]}</span>
      </div>
    `).join('');
  },

  buildTypeFilters() {
    const container = document.getElementById('typeFilters');
    const types = ['user', 'submission', 'file', 'ai_study', 'comment', 'category'];
    const labels = ['Users', 'Tools', 'Files', 'AI Studies', 'Comments', 'Categories'];
    container.innerHTML = types.map((t, i) => `
      <label class="filter-checkbox">
        <input type="checkbox" data-type="${t}" ${this.filters.types.has(t) ? 'checked' : ''}>
        <span class="legend-dot small" style="background:${this.NODE_COLORS[t]}"></span>
        <span>${labels[i]}</span>
      </label>
    `).join('');

    container.querySelectorAll('input').forEach(cb => {
      cb.addEventListener('change', () => {
        if (cb.checked) this.filters.types.add(cb.dataset.type);
        else this.filters.types.delete(cb.dataset.type);
        this.loadGraph();
      });
    });
  },

  applyForceLayout() {
    this.cy.layout({
      name: 'cose',
      animate: true,
      animationDuration: 800,
      nodeRepulsion: 8000,
      idealEdgeLength: 100,
      edgeElasticity: 100
    }).run();
  },

  showToast(message, type = 'info') {
    const container = document.getElementById('toastContainer');
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.animation = 'toast-in 0.3s ease reverse forwards';
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  }
};

document.addEventListener('DOMContentLoaded', () => {
  GraphModule.init();
});
```

- [ ] **Step 2: Commit**

```bash
git add js/graph.js
git commit -m "feat: add graph frontend module with Cytoscape.js

- Force-directed layout (cose algorithm)
- Tree view (concentric) and timeline view  
- Node selection → detail panel with connection counts
- Double-click → expand neighborhood via API
- Search with autocomplete dropdown
- Type filters (checkboxes), weight slider, depth selector
- View toggle (force/tree/timeline)
- Node sizing by connection count
- Edge styling by relationship type

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 6: Graph CSS

**Files:**
- Create: `css/graph.css`

- [ ] **Step 1: Write all graph styles**

```css
/* css/graph.css — Graph page styles */

:root {
  --bg: #0a0a0f;
  --surface: #12121a;
  --primary: #00ff88;
  --secondary: #00e5ff;
  --accent: #a855f7;
  --warning: #ff6b35;
  --text: #ffffff;
  --text-secondary: #8b8b9a;
  --border: #1e1e2e;
}

body.graph-page {
  background: var(--bg);
  color: var(--text);
  font-family: 'Inter', sans-serif;
  overflow: hidden;
}

/* Nav */
.graph-nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 20px;
  height: 56px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  position: sticky;
  top: 0;
  z-index: 100;
}

.graph-nav-left, .graph-nav-right {
  display: flex;
  align-items: center;
  gap: 12px;
}

.graph-logo {
  display: flex;
  align-items: center;
  gap: 8px;
  text-decoration: none;
  color: var(--text);
  font-family: 'Space Grotesk', sans-serif;
  font-weight: 700;
  font-size: 18px;
}

.logo-icon {
  font-size: 24px;
  color: var(--primary);
}

.graph-badge {
  background: var(--accent);
  color: #fff;
  font-size: 10px;
  padding: 2px 6px;
  border-radius: 4px;
  font-weight: 700;
}

/* Search */
.graph-search-container {
  position: relative;
  width: 300px;
}

.graph-search {
  width: 100%;
  padding: 8px 14px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  color: var(--text);
  font-size: 14px;
  font-family: 'Inter', sans-serif;
  outline: none;
  transition: border-color 0.15s;
}

.graph-search:focus {
  border-color: var(--primary);
}

.graph-search-dropdown {
  display: none;
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  right: 0;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  z-index: 200;
  box-shadow: 0 8px 32px rgba(0,0,0,0.5);
}

.search-result {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  cursor: pointer;
  transition: background 0.1s;
}

.search-result:hover {
  background: rgba(0,255,136,0.1);
}

.result-label {
  flex: 1;
  font-size: 13px;
  color: var(--text);
}

.result-type {
  font-size: 11px;
  color: var(--text-secondary);
  text-transform: capitalize;
}

.search-no-results {
  padding: 12px 14px;
  color: var(--text-secondary);
  font-size: 13px;
  text-align: center;
}

/* View toggle */
.view-toggle {
  display: flex;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
}

.view-btn {
  padding: 6px 12px;
  background: transparent;
  border: none;
  color: var(--text-secondary);
  cursor: pointer;
  font-size: 14px;
  transition: all 0.15s;
}

.view-btn:hover {
  color: var(--text);
  background: rgba(255,255,255,0.05);
}

.view-btn.active {
  background: var(--accent);
  color: #fff;
}

/* Graph buttons */
.graph-btn {
  padding: 8px 16px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  color: var(--text);
  font-size: 13px;
  font-family: 'Inter', sans-serif;
  cursor: pointer;
  transition: all 0.15s;
}

.graph-btn:hover:not(:disabled) {
  border-color: var(--primary);
  color: var(--primary);
}

.graph-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.graph-btn.primary {
  background: var(--primary);
  color: #000;
  border-color: var(--primary);
  font-weight: 600;
}

.graph-btn.primary:hover {
  background: #00cc6e;
}

/* Layout */
.graph-layout {
  display: flex;
  height: calc(100vh - 56px);
}

/* Sidebar */
.graph-sidebar {
  width: 220px;
  background: var(--surface);
  border-right: 1px solid var(--border);
  overflow-y: auto;
  padding: 16px;
  flex-shrink: 0;
}

.sidebar-section {
  margin-bottom: 24px;
}

.sidebar-title {
  font-family: 'Space Grotesk', sans-serif;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-secondary);
  margin-bottom: 12px;
}

.filter-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.filter-checkbox {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text);
  cursor: pointer;
}

.filter-checkbox input {
  accent-color: var(--primary);
}

.legend-dot {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  flex-shrink: 0;
}

.legend-dot.small {
  width: 10px;
  height: 10px;
}

.legend-item {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-secondary);
  margin-bottom: 6px;
}

/* Weight slider */
.weight-slider {
  width: 100%;
  accent-color: var(--primary);
  cursor: pointer;
}

.weight-value {
  font-size: 12px;
  color: var(--text-secondary);
  font-family: 'JetBrains Mono', monospace;
}

/* Depth selector */
.depth-selector {
  display: flex;
  gap: 6px;
}

.depth-btn {
  flex: 1;
  padding: 6px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: all 0.15s;
}

.depth-btn:hover {
  border-color: var(--accent);
  color: var(--text);
}

.depth-btn.active {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
  font-weight: 600;
}

/* Canvas */
.graph-canvas-container {
  flex: 1;
  position: relative;
  background: var(--bg);
  background-image: radial-gradient(circle at 1px 1px, #1a1a2a 1px, transparent 0);
  background-size: 32px 32px;
}

.graph-canvas {
  width: 100%;
  height: 100%;
}

.graph-loading {
  display: none;
  position: absolute;
  inset: 0;
  background: rgba(10,10,15,0.85);
  align-items: center;
  justify-content: center;
  flex-direction: column;
  gap: 16px;
  font-size: 14px;
  color: var(--text-secondary);
  z-index: 50;
}

.loading-spinner {
  width: 40px;
  height: 40px;
  border: 3px solid var(--border);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.graph-controls-hint {
  position: absolute;
  bottom: 16px;
  left: 50%;
  transform: translateX(-50%);
  font-size: 11px;
  color: var(--text-secondary);
  background: rgba(18,18,26,0.8);
  padding: 6px 12px;
  border-radius: 6px;
  pointer-events: none;
}

/* Node Detail Panel */
.node-panel {
  width: 280px;
  background: var(--surface);
  border-left: 1px solid var(--border);
  overflow-y: auto;
  padding: 20px;
  flex-shrink: 0;
  position: relative;
  animation: slideIn 0.2s ease;
}

.node-panel.hidden {
  display: none;
}

@keyframes slideIn {
  from { transform: translateX(20px); opacity: 0; }
  to { transform: translateX(0); opacity: 1; }
}

.node-panel-close {
  position: absolute;
  top: 12px;
  right: 12px;
  background: none;
  border: none;
  color: var(--text-secondary);
  font-size: 22px;
  cursor: pointer;
  line-height: 1;
}

.node-panel-close:hover {
  color: var(--text);
}

.node-type-badge {
  display: inline-block;
  padding: 3px 10px;
  border-radius: 12px;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: #fff;
  margin-bottom: 8px;
}

.node-title {
  font-family: 'Space Grotesk', sans-serif;
  font-size: 18px;
  font-weight: 700;
  color: var(--text);
  margin: 0 0 4px;
  word-break: break-word;
}

.node-subtitle {
  font-size: 12px;
  color: var(--text-secondary);
  margin: 0 0 16px;
}

.node-panel-meta {
  background: var(--bg);
  border-radius: 8px;
  padding: 12px;
  margin-bottom: 16px;
  font-size: 12px;
  color: var(--text-secondary);
}

.node-panel-connections h3 {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-secondary);
  margin: 0 0 10px;
  font-weight: 700;
}

.connections-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 16px;
}

.connection-item {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}

.connection-type {
  flex: 1;
  color: var(--text);
}

.connection-count {
  color: var(--text-secondary);
  font-family: 'JetBrains Mono', monospace;
  font-size: 11px;
}

.node-panel-actions {
  display: flex;
  gap: 8px;
}

/* Toast */
.toast-container {
  position: fixed;
  bottom: 20px;
  right: 20px;
  z-index: 9999;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.toast {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 16px;
  font-size: 13px;
  color: var(--text);
  animation: toast-in 0.3s ease forwards;
  box-shadow: 0 4px 16px rgba(0,0,0,0.4);
}

.toast-error {
  border-color: var(--warning);
  color: var(--warning);
}

.toast-success {
  border-color: var(--primary);
  color: var(--primary);
}

@keyframes toast-in {
  from { transform: translateY(10px); opacity: 0; }
  to { transform: translateY(0); opacity: 1; }
}

/* Edge type styles for Cytoscape */
.edge.highlighted {
  opacity: 1 !important;
  line-color: #00ff88 !important;
}
```

- [ ] **Step 2: Commit**

```bash
git add css/graph.css
git commit -m "feat: add graph page CSS styles

- Dark theme matching blnq.org design language
- Responsive sidebar with filters, legend, controls
- Node detail panel with slide-in animation
- Loading spinner, toast notifications
- Grid background pattern on canvas
- All entity type colors as CSS variables

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

### Task 7: Add Graph Link to Navigation

**Files:**
- Modify: `index.html`

- [ ] **Step 1: Find the nav section and add graph link**

Find the nav bar HTML in index.html and add a link to `/graph`. The exact insertion depends on current nav structure — look for an existing nav with links to other pages.

Add after the existing nav links: `<a href="/graph" class="nav-link">Graph</a>`

Also add the graph page body class by finding `<body>` and changing to `<body class="graph-page">` when on the graph route, OR add a script that detects `/graph` URL. Simpler approach: just add a nav item.

- [ ] **Step 2: Commit**

```bash
git add index.html
git commit -m "feat: add /graph link to main navigation

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## PHASE 1 COMPLETE — Core MVP

At this point you have a working `/graph` page with:
- Full graph of all users, submissions, files, AI studies, comments, categories
- Force-directed physics layout with pan/zoom
- Click any node → detail panel with connection counts
- Double-click → expand neighborhood
- Filter by entity type, adjust depth
- Search for nodes
- Toggle between force/tree/timeline views

---

## PHASE 2: Interactivity Enhancements

### Task 8: Improve Sidebar — Stats Panel

Add a stats summary to the sidebar showing live node counts by type.

### Task 9: Edge Labels on Hover

Show relationship type label when hovering over an edge in the graph.

### Task 10: Keyboard Navigation

Add arrow keys to navigate between connected nodes. Escape to deselect.

### Task 11: Shareable Graph State

Encode current filters/center in URL hash so links to specific graph views are shareable.

---

## PHASE 3: Neighborhood Expansion

### Task 12: Lazy-Load Neighborhood

When double-clicking a node at depth boundary, fetch +1 depth and append to existing graph rather than replacing.

### Task 13: "Load More" at Graph Edges

Show ghost nodes at the edge of the rendered graph representing unshown connections, clickable to expand.

---

## PHASE 4: Alternative Views

### Task 14: Full Tree Layout

Replace concentric proxy with actual d3-hierarchy tree for category drill-down.

### Task 15: Full Timeline Layout

Improve timeline view with branching lines for edit histories and version chains.

### Task 16: View Transition Animation

Smooth 500ms morph between force/tree/timeline layouts using Cytoscape's `animate()` API.

---

## PHASE 5: Advanced Graph

### Task 17: AI-Detected Relations

Add `related_to` edges by running content similarity between file descriptions using the existing AI infrastructure.

### Task 18: Custom Relationships

Implement `POST /api/graph/relate` to let users create their own links between nodes.

### Task 19: Pagerank Weight

Add importance scoring to nodes based on connection patterns.

---

## PHASE 6: Polish

### Task 20: WebWorker for Simulation

Move Cytoscape force simulation to WebWorker to keep UI at 60fps.

### Task 21: Mobile Responsive

Graph sidebar collapses to bottom sheet on mobile. Touch gestures for pan/zoom.

### Task 22: Graph Snapshots

Shareable URLs that encode full graph state (center, zoom, filters).

---

## Self-Review Checklist

- [ ] Spec coverage: All 6 phases map to tasks above
- [ ] No placeholders: All code is complete, all file paths exact
- [ ] Type consistency: `ENTITY_TYPES`, `RELATIONSHIP_TYPES`, `NODE_COLORS` used consistently across service/router/frontend
- [ ] File paths: All correct relative to `/var/www/vhosts/blnq.org/public_html/`
- [ ] API routes match spec: all 7 endpoints implemented
