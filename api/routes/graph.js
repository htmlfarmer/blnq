const express = require('express');
const router = express.Router();

const {
  query,
  asyncHandler,
  ApiError,
  isProduction
} = require('../lib/config');

const {
  ENTITY_TYPES,
  NODE_COLORS,
  getGraph,
  getNodeById,
  getNodeEdges,
  getGraphStats,
  getAllEdgesRaw,
  makeNodeId,
  saveStudyEntities,
  getStudyEntities
} = require('../services/graphService');
const { getTriplesForFile } = require('../services/tripleService');

// 1. GET /api/graph (main endpoint)
router.get('/', async (req, res) => {
  try {
    const { types, center, depth, limit, filter } = req.query;
    const result = await getGraph({
      types,
      center,
      depth: parseInt(depth) || 1,
      limit: parseInt(limit) || 500,
      filter
    });
    res.json(result);
  } catch (err) {
    console.error('Error in GET /api/graph:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 2. GET /api/graph/stats
router.get('/stats', async (req, res) => {
  try {
    const stats = await getGraphStats();
    res.json({ stats, colors: NODE_COLORS });
  } catch (err) {
    console.error('Error in GET /api/graph/stats:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 3. GET /api/graph/node/:id
router.get('/node/:id', async (req, res) => {
  try {
    const id = decodeURIComponent(req.params.id);
    const node = await getNodeById(id);

    if (!node) {
      return res.status(404).json({ error: 'Node not found' });
    }

    // Include triples for file nodes
    if (node && node.type === 'file') {
      try {
        const { triples, counts } = await getTriplesForFile(node.id);
        node.triples = triples;
        node.tripleCounts = counts;
      } catch (err) {
        console.error('Error loading triples for node:', err);
      }
    }

    const edges = await getNodeEdges(id);

    // Build neighborCounts: count neighbors by type
    const neighborCounts = {};
    for (const edge of edges) {
      const neighbor = edge.source === id ? edge.target : edge.source;
      const neighborType = neighbor.split('_')[0];
      neighborCounts[neighborType] = (neighborCounts[neighborType] || 0) + 1;
    }

    res.json({ node, edges, neighborCounts });
  } catch (err) {
    console.error('Error in GET /api/graph/node/:id:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 4. GET /api/graph/search
router.get('/search', async (req, res) => {
  try {
    const { q, types, limit } = req.query;

    if (!q || q.length < 2) {
      return res.json({ results: [] });
    }

    const result = await getGraph({
      types,
      filter: q,
      limit: parseInt(limit) || 20
    });

    const results = result.nodes.map(n => ({
      id: n.id,
      label: n.label,
      type: n.type,
      subtitle: n.subtitle
    }));

    res.json({ results });
  } catch (err) {
    console.error('Error in GET /api/graph/search:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 5. GET /api/graph/timeline
router.get('/timeline', async (req, res) => {
  try {
    const { since, until, types } = req.query;

    const result = await getGraph({
      types,
      limit: 500
    });

    // Sort nodes by createdAt ascending
    const sortedNodes = [...result.nodes].sort((a, b) => {
      if (!a.createdAt) return 1;
      if (!b.createdAt) return -1;
      return new Date(a.createdAt) - new Date(b.createdAt);
    });

    // Filter by date range if since/until provided
    let filteredNodes = sortedNodes;
    if (since) {
      const sinceDate = new Date(since);
      filteredNodes = filteredNodes.filter(n => n.createdAt && new Date(n.createdAt) >= sinceDate);
    }
    if (until) {
      const untilDate = new Date(until);
      filteredNodes = filteredNodes.filter(n => n.createdAt && new Date(n.createdAt) <= untilDate);
    }

    res.json({ nodes: filteredNodes, meta: result.meta });
  } catch (err) {
    console.error('Error in GET /api/graph/timeline:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// 6. GET /api/graph/tree/:id
router.get('/tree/:id', async (req, res) => {
  try {
    const id = decodeURIComponent(req.params.id);
    const node = await getNodeById(id);

    if (!node) {
      return res.status(404).json({ error: 'Node not found' });
    }

    const result = await getGraph({
      center: id,
      depth: 2,
      limit: 100
    });

    res.json({ root: node, nodes: result.nodes, edges: result.edges });
  } catch (err) {
    console.error('Error in GET /api/graph/tree/:id:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

function requireAuth(req, res, next) {
  if (req.user) return next();
  res.status(401).json({ error: 'Authentication required' });
}

// 7. POST /api/graph/relate - Create a custom relationship (authenticated)
router.post('/relate', requireAuth, async (req, res) => {
  try {
    const { source, target, type } = req.body || {};
    if (typeof source !== 'string' || typeof target !== 'string' ||
        source.length > 255 || target.length > 255) {
      return res.status(400).json({ error: 'source and target must be strings <= 255 chars' });
    }

    if (!source || !target || !type) {
      return res.status(400).json({ error: 'source, target, and type are required' });
    }

    // Validate types
    const allowedTypes = ['references', 'related_to', 'linked_in', 'depends_on', 'inspired_by', 'sibling_of'];
    if (!allowedTypes.includes(type)) {
      return res.status(400).json({ error: `type must be one of: ${allowedTypes.join(', ')}` });
    }

    const { addGraphRelation } = require('../services/graphService');
    const relation = await addGraphRelation(source, target, type, req.user?.id || 'anon');

    res.status(201).json({ success: true, relation });
  } catch (err) {
    console.error('Relate error:', err);
    res.status(500).json({ error: 'Failed to create relationship' });
  }
});

// 8. GET /api/graph/related/:nodeId - Get AI-detected related nodes
router.get('/related/:nodeId', async (req, res) => {
  try {
    const { nodeId } = req.params;
    const decodedId = decodeURIComponent(nodeId);
    const node = await getNodeById(decodedId);

    if (!node) {
      return res.status(404).json({ error: 'Node not found' });
    }

    // For files, we could run AI analysis here
    // For now, return related edges based on existing graph structure
    const allEdges = await getAllEdgesRaw();
    const relatedEdges = allEdges.filter(e =>
      (e.source === decodedId || e.target === decodedId) &&
      (e.type === 'related_to')
    );

    res.json({ relatedEdges });
  } catch (err) {
    console.error('Related error:', err);
    res.status(500).json({ error: 'Failed to get related nodes' });
  }
});

// POST /api/graph/study-entities — save AI-extracted entities from a study
router.post('/study-entities', requireAuth, async (req, res) => {
  try {
    const { fileId, fileName, username, entities } = req.body || {};
    if (!fileId || !entities || !Array.isArray(entities)) {
      return res.status(400).json({ error: 'fileId and entities array required' });
    }
    if (entities.length > 100) {
      return res.status(400).json({ error: 'too many entities (max 100)' });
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

// Find connections between a new file and existing file nodes based on entity similarity
async function findFileConnections(fileId, newEntities) {
  if (!newEntities || newEntities.length === 0) {
    return [];
  }

  const sourceNodeId = `file_${fileId}`; // Normalize to graph node ID format

  try {
    // Get existing file entities from graph_relations
    // Query for both old format (qu_*) and new format (file_qu_*)
    const existingFilesResult = await query(`
      SELECT DISTINCT ON (source_id)
        source_id as file_id,
        target_id as entity_id,
        split_part(target_id, ':', 3) as entity_label
      FROM graph_relations
      WHERE relationship_type = 'ai_extracted_from'
        AND source_id != $1
        AND source_id != $2
        AND (source_id LIKE 'qu_%' OR source_id LIKE 'file_qu_%')
      ORDER BY source_id, created_at DESC
    `, [fileId, sourceNodeId]);

    // Group entities by file
    const fileEntities = {};
    for (const row of existingFilesResult.rows) {
      // Normalize file_id to match graph node ID format
      let normalizedFileId = row.file_id;
      if (!normalizedFileId.startsWith('file_')) {
        normalizedFileId = `file_${normalizedFileId}`;
      }
      if (!fileEntities[normalizedFileId]) {
        fileEntities[normalizedFileId] = [];
      }
      if (row.entity_label) {
        fileEntities[normalizedFileId].push(row.entity_label.toLowerCase());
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
          targetId: targetFile, // Already normalized
          score: Math.round(score * 100) / 100,
          commonTerms: common
        });
      }
    }

    // Create edges for connections
    if (connections.length > 0) {
      for (const conn of connections) {
        const edgeId = `edge_${sourceNodeId}_${conn.targetId}`;
        await query(`
          INSERT INTO graph_relations (id, source_id, target_id, relationship_type, created_by)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (source_id, target_id, relationship_type) DO NOTHING
        `, [edgeId, sourceNodeId, conn.targetId, 'related_to', 'ai']);
      }
    }

    return connections.slice(0, 10); // Return top 10
  } catch (err) {
    console.error('findFileConnections error:', err);
    return [];
  }
}

module.exports = { router, findFileConnections };
