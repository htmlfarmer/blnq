# Auto-Visualization on Upload: Personal Knowledge Graph

## Overview

When a file is uploaded, automatically analyze its content, extract entities, find connections to existing files, and visualize the file as a node in the knowledge graph.

## Architecture

```
Upload → Background Analysis → Entity Extraction → Connection Finding → Graph Injection
   ↓            ↓                       ↓                    ↓               ↓
Complete   "Mapping..."         Store entities     Match to existing   Show mini-graph
notification   toast             in graph_relations   nodes/files         preview
```

## Components

### 1. Upload Flow (js/space.js)
- On successful upload, trigger background analysis
- Show subtle "Mapping connections..." toast notification
- Store `lastUploadedFileId` for graph injection

### 2. Background Analysis (api/server.js)
- New endpoint: `POST /api/study/analyze-upload`
- Accepts: `{ fileId, username, filename, content }`
- Runs AI entity extraction (reuse existing `/api/study/stream` logic)
- Stores entities in `graph_relations` table via existing `/api/graph/study-entities`
- Finds connections to existing nodes (keyword overlap with existing entities)
- Creates edges between new file node and related existing nodes

### 3. Connection Finding
- Match new file's entities against existing file entities
- Jaccard similarity on entity labels
- Threshold: score > 0.15 = create connection edge

### 4. Graph Visualization
- After analysis completes, inject new node into graph via `STUDY_COMPLETE` message
- Space page: show mini-graph overlay panel (already implemented)
- Optional: show toast with "View connections" link to `/graph#file_<id>`

## Data Flow

1. User uploads file via `/api/space/upload`
2. Client receives upload confirmation with `fileId`
3. Client fetches file content (already public)
4. Client sends content to `/api/study/analyze-upload` for background processing
5. Server runs AI analysis, extracts entities
6. Server stores entities in `graph_relations` (existing table)
7. Server finds connections to existing nodes
8. Server creates edges in graph
9. Client receives completion message
10. Client shows mini-graph or "View on graph" prompt

## API Changes

### New Endpoint: POST /api/study/analyze-upload
```json
Request:
{
  "fileId": "abc123",
  "username": "asher",
  "filename": "resume.pdf",
  "content": "..." // First 40k chars
}

Response:
{
  "success": true,
  "entities": [...],
  "connections": [
    { "targetId": "file_xyz", "score": 0.45, "commonTerms": ["python", "aws"] }
  ],
  "nodeId": "file_abc"
}
```

## Database Changes

- Uses existing `graph_relations` table for entities
- Uses existing `graph_nodes` table for file nodes
- Uses existing `graph_edges` table for connections

## Frontend Changes

### js/space.js
- Add `analyzeUploadedFile(fileId, username, filename, content)` function
- Call after successful upload
- Show toast: "Analyzing content and mapping connections..."
- On complete: show graph overlay or notification

### UI States
1. **Uploading** — progress bar (existing)
2. **Mapping** — "Mapping connections..." toast with spinner
3. **Complete** — "Analysis complete" toast with "View graph" link

## Edge Cases
- Large files: analyze first 40k chars only
- Analysis fails: log error, don't block upload confirmation
- No entities found: still show file node, no connections
- Duplicate analysis: skip if already analyzed (check graph_relations)

## Out of Scope
- Real-time collaborative graph editing
- Manual connection editing (future feature)
- Graph visualization on main index page (only /space and /graph)
