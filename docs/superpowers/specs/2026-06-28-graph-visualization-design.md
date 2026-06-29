# BLNQ Graph Visualization — Complete Mind Map

## 1. Concept & Vision

A living, explorable graph of everything on blnq.org — users, submissions, files, AI studies, edits, votes, questions, answers, categories, and comments. The `/graph` page renders an interactive force-directed universe where every node pulses with activity, edges reveal relationships, and clicking any entity explodes it into its full neighborhood of connected content. Users can toggle between force-directed (exploration), tree (hierarchical), and timeline (temporal) views. The graph is not just a visualization — it's a navigation paradigm that replaces flat lists with rich relational discovery.

---

## 2. Design Language

### Color Palette (matches blnq.org)
- **Background**: `#0a0a0f` (deep void)
- **Surface**: `#12121a` (panels, cards)
- **Primary (Money)**: `#00ff88` (electric green — users, positive karma)
- **Secondary (AI)**: `#00e5ff` (cyan — AI analyses, studies)
- **Accent**: `#a855f7` (purple — submissions, edits)
- **Warning**: `#ff6b35` (orange — pending items)
- **Text Primary**: `#ffffff`
- **Text Secondary**: `#8b8b9a`
- **Edge Default**: `#2a2a3a`
- **Edge Highlighted**: `#00ff88`

### Entity Node Colors
| Entity Type | Color | Glow |
|-------------|-------|------|
| User | `#00ff88` | green |
| Submission (Tool) | `#a855f7` | purple |
| File | `#00e5ff` | cyan |
| AI Study | `#00b4d8` | deep cyan |
| Question | `#fbbf24` | amber |
| Answer | `#f97316` | orange |
| Edit | `#f43f5e` | rose |
| Vote | `#ec4899` | pink |
| Comment/Post | `#8b5cf6` | violet |
| Category | `#64748b` | slate |
| Tag | `#475569` | dark slate |

### Typography
- **Headings**: `Space Grotesk` (700)
- **Body**: `Inter` (400, 500, 600)
- **Mono/Data**: `JetBrains Mono`

### Motion
- Force-directed: continuous physics simulation, 60fps
- Node hover: scale 1.0 → 1.15, glow intensity +50%, 150ms ease-out
- Edge hover: opacity 0.3 → 1.0, stroke-width +1px, 100ms
- View transitions (force ↔ tree ↔ timeline): 500ms morph with easing
- New nodes entering: fade-in + scale from 0.5, 300ms

---

## 3. Entity Data Model (Complete Graph)

All entities are nodes. All relationships are edges. Every entity has a stable UUID.

### 3.1 Core Entities

```typescript
interface GraphNode {
  id: string;                    // Unique node ID (e.g., "user_asher", "file_abc123")
  type: EntityType;              // Node type
  label: string;                // Display name
  subtitle?: string;            // Secondary info (e.g., file size, karma earned)
  metadata: Record<string, any>; // Type-specific data
  createdAt: string;            // ISO timestamp
  updatedAt: string;             // ISO timestamp
  // Computed
  connectionCount?: number;     // Total edges
  weight?: number;              // Importance score (Pagerank-adjacent)
}

type EntityType =
  | 'user'
  | 'submission'     // Tool/resource submission
  | 'file'
  | 'ai_study'
  | 'question'
  | 'answer'
  | 'edit'
  | 'vote'
  | 'comment'        // Study post/reply
  | 'category'
  | 'tag';
```

### 3.2 Relationship Types (Edges)

```typescript
interface GraphEdge {
  id: string;           // "user_asher|submission_sub_xyz"
  source: string;       // Node ID
  target: string;       // Node ID
  type: RelationshipType;
  weight: number;       // 0.0–1.0, affects edge rendering thickness
  metadata?: Record<string, any>;
}

type RelationshipType =
  // User → Content
  | 'submitted'         // User submitted a tool/question
  | 'uploaded'          // User uploaded a file
  | 'studied'           // User ran an AI study
  | 'asked'             // User asked a question
  | 'answered'          // User answered a question
  | 'edited'            // User proposed an edit
  | 'voted'             // User voted on content
  | 'commented'         // User commented on study

  // Content → Content
  | 'references'        // File/study references another file
  | 'answered'          // Answer answers a question
  | 'approved'          // Edit was approved
  | 'rejected'          // Edit was rejected
  | 'forked_from'       // Study was forked from another
  | 'related_to'        // AI-detected semantic relation
  | 'same_category'     // Both in same category
  | 'same_user'         // Both by same user (implicit)
  | 'linked_in'         // Content mentions another entity (URL/link)
  | 'depends_on'        // File depends on another file

  // Vote edges
  | 'upvoted'
  | 'downvoted'

  // Hierarchical
  | 'child_of'          // Comment is reply to post
  | 'parent_of';
```

---

## 4. Graph Data Sources

The graph aggregates from ALL existing data:

### 4.1 Users (`users` table)
- Node: every user
- Edges: submitted, uploaded, studied, asked, answered, edited, voted, commented

### 4.2 Submissions (`submissions` table)
- Node: each approved/pending tool/resource
- Edges: submitted_by, category, edits, votes, comments

### 4.3 Files (`user_files` table)
- Node: each uploaded file
- Edges: uploaded_by, category (derived from extension), linked_in (URLs in content), depends_on (imports/requires), related_to (AI-detected)

### 4.4 AI Studies (`space/*/studies/` files)
- Node: each study analysis
- Edges: studied_file (→ file node), studied_by (→ user), related_to (→ other studies), references (→ files/URLs in analysis)

### 4.5 Questions & Answers (`questions` via API or future table)
- Node: questions and answers
- Edges: asked_by, answered_by, answered (→ question), same_category

### 4.6 Edits (`edits`, `edit_history` tables)
- Node: each edit proposal
- Edges: proposed_by, targets_submission, approved_by, rejected_by, status (→ submission edit state)

### 4.7 Votes (`votes` table)
- Node: votes as lightweight nodes (or edges, configurable)
- Edges: voted_by, votes_on

### 4.8 Study Posts/Comments (`study_posts` table)
- Node: each post/comment
- Edges: authored_by, parent_of (threading), votes, study_key (→ file being discussed)

### 4.9 Categories & Tags
- Node: each unique category/tag
- Edges: same_category linking all items in category

---

## 5. API Design

### Base URL: `/api/graph`

### 5.1 `GET /api/graph`

Returns the full graph or a filtered subgraph.

**Query Parameters:**
| Param | Type | Description |
|-------|------|-------------|
| `types` | string | Comma-separated entity types to include (e.g., `user,submission,file`) |
| `center` | string | Node ID to center on (returns neighborhood) |
| `depth` | number | Depth from center node (default: 1, max: 3) |
| `limit` | number | Max nodes to return (default: 500, max: 5000) |
| `offset` | number | Pagination offset |
| `filter` | string | JSON filter object (e.g., `{"category":"coding"}`) |
| `weight_min` | number | Minimum node weight to include |

**Response:**
```json
{
  "nodes": [...GraphNode],
  "edges": [...GraphEdge],
  "meta": {
    "totalNodes": 1234,
    "totalEdges": 5678,
    "returnedNodes": 500,
    "returnedEdges": 1200,
    "queryTime": "45ms"
  }
}
```

### 5.2 `GET /api/graph/node/:id`

Full details for a single node including:
- Node data
- All connected edges
- Neighborhood (nodes one hop away)

**Response:**
```json
{
  "node": { /* GraphNode */ },
  "neighbors": {
    "users": [...],
    "submissions": [...],
    "files": [...],
    "studies": [...],
    "questions": [...],
    "answers": [...],
    "edits": [...],
    "comments": []
  },
  "edges": [...GraphEdge]
}
```

### 5.3 `GET /api/graph/relationships/:nodeId`

All edges for a specific node (lightweight, no neighbor data).

### 5.4 `GET /api/graph/search`

Search nodes by label/metadata.

**Query Params:** `q` (search term), `types`, `limit`

### 5.5 `GET /api/graph/timeline`

Returns nodes sorted temporally with parent-child relationships for timeline view.

**Query Params:** `since`, `until`, `types`, `user_id`

### 5.6 `GET /api/graph/tree/:nodeId`

Returns hierarchical tree starting from node (for tree view).

### 5.7 `POST /api/graph/relate`

Create a new relationship between two nodes (user-generated links).

**Body:** `{ "source": "file_abc", "target": "submission_xyz", "type": "references" }`

### 5.8 `GET /api/graph/stats`

Graph statistics (node counts by type, edge counts by type, heaviest nodes).

---

## 6. Frontend Architecture (`/graph`)

### 6.1 Route
- URL: `/graph`
- Full-page application with graph as the primary canvas

### 6.2 View Modes

**Force-Directed (Default)**
- D3.js force simulation or Cytoscape.js
- Nodes repel, edges attract
- Drag to pin nodes
- Scroll to zoom, drag background to pan
- Click node → side panel with details
- Double-click → expand neighborhood

**Tree View**
- Hierarchical layout (d3.tree or dendrogram)
- Root node at top or left
- Collapsible branches
- Good for: user profiles, category drill-downs

**Timeline View**
- Horizontal axis = time
- Nodes placed along timeline
- Vertical stacking for same-time events
- Branching lines for forks/edits/versions
- Good for: activity feeds, study history

### 6.3 UI Components

```
┌─────────────────────────────────────────────────────────────┐
│  [Logo] BLNQ Graph              [Search...]  [View: FD▼]   │
├───────────────┬─────────────────────────────────────────────┤
│               │                                             │
│  FILTERS      │                                             │
│  ─────────    │                                             │
│  Types:       │                                             │
│  [x] Users    │            GRAPH CANVAS                     │
│  [x] Submis. │         (Force-Directed)                    │
│  [x] Files    │                                             │
│  [x] Studies  │                                             │
│  [x] Questions│                                             │
│  [x] Edits    │                                             │
│  [x] Votes    │                                             │
│  [x] Comments │                                             │
│               │                                             │
│  ─────────    │                                             │
│  Categories:  │                                             │
│  [x] Coding   │                                             │
│  [x] Design   │                                             │
│  [ ] ...      │                                             │
│               │                                             │
│  ─────────    │                                             │
│  MIN WEIGHT   │                                             │
│  ────────○──  │                                             │
│               ├─────────────────────────────────────────────┤
│  LEGEND       │  NODE DETAIL PANEL (slides in on select)  │
│  ● User       │  ─────────────────────────────             │
│  ● Submission │  Name: CodeMaster AI                       │
│  ● File       │  Type: Submission                          │
│  ● Study      │  Category: Coding                         │
│  ● Question   │  By: dev_sarah • 3 days ago              │
│  ● Edit       │  ─────────────────────────────             │
│  ● Vote       │  Connections: 12                         │
│  ● Comment    │  [View Full Profile] [Expand] [Hide]      │
│               │  Related Files: file_x, file_y             │
└───────────────┴─────────────────────────────────────────────┘
```

### 6.4 Node Rendering

Each node displays:
- Colored circle with type-specific icon/emoji
- Label (truncated with tooltip for long names)
- Glow effect based on weight/importance
- Size proportional to connection count
- Hover: full label + connection count tooltip
- Selected: bright ring, side panel opens

### 6.5 Edge Rendering

- Default: thin line (`#2a2a3a`), 0.3 opacity
- Relationship type determines dash pattern:
  - Solid: direct relationships (submitted, uploaded)
  - Dash: semantic relations (related_to)
  - Dot: weak relations (same_category)
- Hover: highlight full path, show relationship type label
- Selected node edges: glow and thicken

### 6.6 Side Panel (Node Detail)

On node click, right panel slides in:
- Full node data
- Thumbnail/icon
- All metadata
- List of all edges with clickable neighbors
- "Expand" button to load +1 depth neighborhood
- "Open in context" link (go to original page)

### 6.7 Search

- Autocomplete dropdown
- Searches labels, usernames, filenames
- Select result → center graph on that node
- Recent searches stored in localStorage

### 6.8 Performance

- Virtual rendering: only render nodes in viewport + buffer
- WebWorker for force simulation physics
- Level-of-detail: hide labels when zoomed out past threshold
- Progressive loading: show coarse graph first, refine on idle
- Max 2000 visible nodes before clustering kicks in

---

## 7. Implementation Phases

### Phase 1: Foundation (MVP)
- [ ] Graph data model and types
- [ ] Basic API: `GET /api/graph` (all nodes/edges, no filtering)
- [ ] Basic `/graph` page with Cytoscape.js or D3 force-directed
- [ ] Render all entity types as nodes (no filtering)
- [ ] Basic pan/zoom/drag
- [ ] Click node → console log (no panel yet)

### Phase 2: Interactivity
- [ ] Filter panel (by entity type)
- [ ] Node detail side panel
- [ ] Search bar with autocomplete
- [ ] Edge type legend
- [ ] Weight threshold slider
- [ ] Node hover tooltips

### Phase 3: Neighborhood Expansion
- [ ] `center` + `depth` params in API
- [ ] Double-click → expand graph with neighbors
- [ ] "Load more" at graph edges
- [ ] Lazy-load neighbor data on expand

### Phase 4: Alternative Views
- [ ] Tree view (hierarchical layout)
- [ ] Timeline view (temporal layout)
- [ ] View mode toggle
- [ ] Smooth transitions between views

### Phase 5: Advanced Graph
- [ ] AI-detected `related_to` edges (content similarity)
- [ ] User-created links (`POST /api/graph/relate`)
- [ ] Graph statistics panel
- [ ] Pagerank weight calculation
- [ ] Community detection / clustering

### Phase 6: Polish
- [ ] Performance optimization (WebWorker, virtualization)
- [ ] Keyboard navigation
- [ ] Mobile responsive
- [ ] Graph snapshots (shareable URL state)
- [ ] Real-time updates via WebSocket (future)

---

## 8. Technical Decisions

### 8.1 Graph Library
**Recommendation: Cytoscape.js**
- Battle-tested, performant (handles 1000+ nodes)
- Multiple layout algorithms (force-directed, tree, grid, circle)
- Great keyboard accessibility
- Good TypeScript support
- Or: D3.js force layout (more control, more code)

### 8.2 Backend Storage
- Graph is derived from existing relational data on each API call
- In-memory aggregation with caching (node: 5min, edge: 1min)
- Optional: materialized graph view refreshed on data changes
- Future: dedicated graph DB (Neo4j) if complexity warrants

### 8.3 Caching Strategy
- `/api/graph/stats`: cache 1 minute
- `/api/graph?center=X`: cache 2 minutes
- `/api/graph` (full): cache 5 minutes, invalidated on any write operation
- Individual node pages: cache 5 minutes

---

## 9. Files to Create/Modify

### New Files
- `api/routes/graph.js` — Graph API router
- `api/services/graphService.js` — Graph data aggregation logic
- `graph/index.html` — Graph page
- `js/graph.js` — Graph frontend module
- `css/graph.css` — Graph styles

### Modified Files
- `api/server.js` — Mount graph router at `/api/graph`
- `index.html` or nav — Add link to `/graph`
- `api/server.js` — Invalidate graph cache on data mutations (submissions, edits, votes, uploads)

---

## 10. Success Criteria

1. `/graph` loads within 3 seconds with up to 2000 nodes
2. Force-directed simulation runs at 60fps during interaction
3. All existing entity types appear in the graph
4. User can filter, search, and navigate the graph without page reloads
5. Clicking any node reveals its full neighborhood
6. Tree and Timeline views function correctly
7. Graph reflects new data within 5 minutes of writes
