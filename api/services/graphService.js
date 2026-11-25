const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { query, SPACE_DIR } = require('../lib/config');

// Simple filesystem cache to avoid repeated directory scans
const fsCache = {
  data: null,
  timestamp: 0,
  ttl: 30000 // 30 seconds TTL
};

function getFsCache() {
  if (fsCache.data && Date.now() - fsCache.timestamp < fsCache.ttl) {
    return fsCache.data;
  }
  return null;
}

function setFsCache(data) {
  fsCache.data = data;
  fsCache.timestamp = Date.now();
}

function invalidateFsCache() {
  fsCache.data = null;
  fsCache.timestamp = 0;
}

// Entity types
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
  TAG: 'tag',
  AI_ENTITY: 'ai_entity'
};

// Relationship types
const RELATIONSHIP_TYPES = {
  SUBMITTED: 'submitted_by',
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
  RELATED_TO: 'related_to',
  SUGGESTS_CONNECTION: 'suggests_connection',
  CONTAINS_TOPIC: 'contains_topic',
  TEACHES_SKILL: 'teaches_skill',
  CONTAINS_ENTITY: 'contains_entity',
  EXPRESSES_CONCEPT: 'expresses_concept'
};

// Node colors for visualization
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

/**
 * @typedef {Object} GraphNode
 * @property {string} id - Unique node identifier
 * @property {string} type - Node type (user, submission, file, etc.)
 * @property {string} label - Display label
 * @property {string} [subtitle] - Optional subtitle
 * @property {Object} [metadata] - Optional metadata
 * @property {number} [weight] - Importance score (0-1), computed via PageRank-inspired algorithm
 */

// Helper: make node ID
function makeNodeId(type, id) {
  return `${type}_${id}`;
}

// Helper: make edge ID
function makeEdgeId(source, target, type) {
  return `${source}|${target}|${type}`;
}

// Format bytes to human readable string
function formatBytes(bytes) {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// Get user nodes
async function getUserNodes(limit = 500) {
  // The graph is a PUBLIC endpoint: never select or emit contact details.
  //
  // Only surface accounts that actually OWN something the graph can draw.
  // The unfiltered query returned 27 people of whom 25 were `spam7`, `test3`
  // and `probe` — a signup form, not a network. Requiring an owned object is
  // a rule about meaning rather than a list of names to block, so it keeps
  // working as real users arrive and needs no maintenance.
  const result = await query(
    `SELECT DISTINCT u.id, u.provider, u.name, u.avatar, u.created_at
       FROM users u
      WHERE EXISTS (SELECT 1 FROM runs r WHERE r.created_by = u.id)
         OR EXISTS (SELECT 1 FROM user_files f
                     WHERE f.user_id = u.id AND f.is_public = true)
      ORDER BY u.created_at DESC LIMIT $1`,
    [limit]
  );
  return result.rows.map(u => ({
    id: makeNodeId(ENTITY_TYPES.USER, u.id),
    type: ENTITY_TYPES.USER,
    label: u.name || u.id,
    subtitle: u.provider,
    metadata: {
      avatar: u.avatar,
      provider: u.provider
    },
    createdAt: u.created_at,
    updatedAt: u.created_at
  }));
}

// Get user edges (relationships from users to other entities)
async function getUserEdges() {
  const edges = [];

  // submitted_by: users -> submissions
  const submissions = await query(
    'SELECT id, user_id FROM submissions WHERE user_id IS NOT NULL'
  );
  for (const s of submissions.rows) {
    if (s.user_id) {
      edges.push({
        id: makeEdgeId(makeNodeId(ENTITY_TYPES.USER, s.user_id), makeNodeId(ENTITY_TYPES.SUBMISSION, s.id), RELATIONSHIP_TYPES.SUBMITTED),
        source: makeNodeId(ENTITY_TYPES.USER, s.user_id),
        target: makeNodeId(ENTITY_TYPES.SUBMISSION, s.id),
        type: RELATIONSHIP_TYPES.SUBMITTED,
        weight: 1
      });
    }
  }

  // uploaded: users -> files
  const files = await query(
    'SELECT id, user_id FROM user_files WHERE user_id IS NOT NULL'
  );
  for (const f of files.rows) {
    if (f.user_id) {
      edges.push({
        id: makeEdgeId(makeNodeId(ENTITY_TYPES.USER, f.user_id), makeNodeId(ENTITY_TYPES.FILE, f.id), RELATIONSHIP_TYPES.UPLOADED),
        source: makeNodeId(ENTITY_TYPES.USER, f.user_id),
        target: makeNodeId(ENTITY_TYPES.FILE, f.id),
        type: RELATIONSHIP_TYPES.UPLOADED,
        weight: 1
      });
    }
  }

  // edited: users -> edits
  const edits = await query(
    'SELECT id, user_id FROM edits WHERE user_id IS NOT NULL'
  );
  for (const e of edits.rows) {
    if (e.user_id) {
      edges.push({
        id: makeEdgeId(makeNodeId(ENTITY_TYPES.USER, e.user_id), makeNodeId(ENTITY_TYPES.EDIT, e.id), RELATIONSHIP_TYPES.EDITED),
        source: makeNodeId(ENTITY_TYPES.USER, e.user_id),
        target: makeNodeId(ENTITY_TYPES.EDIT, e.id),
        type: RELATIONSHIP_TYPES.EDITED,
        weight: 1
      });
    }
  }

  // approved/rejected: users -> submissions (via edit status)
  const approvedEdits = await query(
    "SELECT id, tool_id, user_id, status FROM edits WHERE status IN ('approved', 'rejected') AND tool_id IS NOT NULL"
  );
  for (const e of approvedEdits.rows) {
    if (e.user_id && e.tool_id && e.status) {
      const relType = e.status === 'approved' ? RELATIONSHIP_TYPES.APPROVED : RELATIONSHIP_TYPES.REJECTED;
      edges.push({
        id: makeEdgeId(makeNodeId(ENTITY_TYPES.USER, e.user_id), makeNodeId(ENTITY_TYPES.SUBMISSION, e.tool_id), relType),
        source: makeNodeId(ENTITY_TYPES.USER, e.user_id),
        target: makeNodeId(ENTITY_TYPES.SUBMISSION, e.tool_id),
        type: relType,
        weight: 1
      });
    }
  }

  // upvoted/downvoted: users -> submissions (via votes)
  const votes = await query(
    'SELECT user_id, submission_id, type FROM votes'
  );
  for (const v of votes.rows) {
    if (v.user_id && v.submission_id) {
      const relType = v.type === 'up' ? RELATIONSHIP_TYPES.UPVOTED : RELATIONSHIP_TYPES.DOWNVOTED;
      edges.push({
        id: makeEdgeId(makeNodeId(ENTITY_TYPES.USER, v.user_id), makeNodeId(ENTITY_TYPES.SUBMISSION, v.submission_id), relType),
        source: makeNodeId(ENTITY_TYPES.USER, v.user_id),
        target: makeNodeId(ENTITY_TYPES.SUBMISSION, v.submission_id),
        type: relType,
        weight: v.type === 'up' ? 1 : -1
      });
    }
  }

  return edges;
}

// Get submission nodes
async function getSubmissionNodes(limit = 500) {
  const result = await query(
    'SELECT id, user_id, user_name, user_avatar, name, url, tagline, category, description, status, upvotes, downvotes, created_at FROM submissions ORDER BY created_at DESC LIMIT $1',
    [limit]
  );
  return result.rows.map(s => ({
    id: makeNodeId(ENTITY_TYPES.SUBMISSION, s.id),
    type: ENTITY_TYPES.SUBMISSION,
    label: s.name || s.url,
    subtitle: `${s.category || 'uncategorized'} | ${s.status || 'unknown'}`,
    metadata: {
      url: s.url,
      tagline: s.tagline,
      category: s.category,
      status: s.status,
      score: (s.upvotes || 0) - (s.downvotes || 0),
      userName: s.user_name,
      userAvatar: s.user_avatar
    },
    createdAt: s.created_at,
    updatedAt: s.created_at
  }));
}

// Get category nodes
async function getCategoryNodes() {
  const result = await query(
    'SELECT DISTINCT category FROM submissions WHERE category IS NOT NULL AND category != \'\' ORDER BY category'
  );
  return result.rows.map(c => ({
    id: makeNodeId(ENTITY_TYPES.CATEGORY, c.category.toLowerCase().replace(/\s+/g, '_')),
    type: ENTITY_TYPES.CATEGORY,
    label: c.category,
    subtitle: 'Category',
    metadata: {
      name: c.category
    },
    createdAt: null,
    updatedAt: null
  }));
}

// Get same_category edges (connect submissions in the same category)
// Optimized: limit edges per category to prevent O(n²) explosion
const MAX_SAME_CATEGORY_EDGES_PER_CATEGORY = 20;

async function getSameCategoryEdges() {
  const result = await query(
    'SELECT id, category FROM submissions WHERE category IS NOT NULL AND category != \'\' LIMIT 500'
  );

  const categoryGroups = {};
  for (const s of result.rows) {
    const cat = s.category.toLowerCase().replace(/\s+/g, '_');
    if (!categoryGroups[cat]) {
      categoryGroups[cat] = [];
    }
    categoryGroups[cat].push(s.id);
  }

  const edges = [];
  for (const cat of Object.keys(categoryGroups)) {
    const submissionIds = categoryGroups[cat];
    // Limit connections per category to prevent O(n²) edge explosion
    // Only create edges for first N submissions in each category
    const maxConnections = Math.min(submissionIds.length, MAX_SAME_CATEGORY_EDGES_PER_CATEGORY);
    let edgeCount = 0;
    for (let i = 0; i < submissionIds.length && edgeCount < maxConnections; i++) {
      for (let j = i + 1; j < submissionIds.length && edgeCount < maxConnections; j++) {
        edges.push({
          id: makeEdgeId(
            makeNodeId(ENTITY_TYPES.SUBMISSION, submissionIds[i]),
            makeNodeId(ENTITY_TYPES.SUBMISSION, submissionIds[j]),
            RELATIONSHIP_TYPES.SAME_CATEGORY
          ),
          source: makeNodeId(ENTITY_TYPES.SUBMISSION, submissionIds[i]),
          target: makeNodeId(ENTITY_TYPES.SUBMISSION, submissionIds[j]),
          type: RELATIONSHIP_TYPES.SAME_CATEGORY,
          weight: 0.2
        });
        edgeCount++;
      }
    }
  }

  return edges;
}

// Get file nodes (includes both user_files and quick_uploads)
async function getFileNodes(limit = 500) {
  const nodes = [];

  // PUBLIC FILES ONLY. This is a public endpoint, and `is_public` existed on
  // the column while nothing ever read it — so a private upload would have
  // been rendered for anyone who asked. `path` is deliberately not selected:
  // it is a server-side location and there is no reason to hand it out.
  const userFiles = await query(
    'SELECT id, user_id, username, filename, original_name, size_bytes, mime_type, is_public, created_at '
    + 'FROM user_files WHERE is_public = true ORDER BY created_at DESC LIMIT $1',
    [limit]
  );
  for (const f of userFiles.rows) {
    nodes.push({
      id: makeNodeId(ENTITY_TYPES.FILE, f.id),
      type: ENTITY_TYPES.FILE,
      label: f.original_name || f.filename,
      subtitle: formatBytes(f.size_bytes || 0),
      metadata: {
        username: f.username,
        filename: f.filename,
        mimeType: f.mime_type,
        isPublic: f.is_public,
        sizeBytes: f.size_bytes,
        source: 'user_files'
      },
      createdAt: f.created_at,
      updatedAt: f.created_at
    });
  }

  // Quick uploads are anonymous scratch files with a 7-day life. The uploader's
  // IP was being put in `metadata.ipAddress`, which would have published
  // someone's home address next to the name of their file. Never again.
  const quickUploads = await query(
    'SELECT id, filename, original_name, file_size, created_at, expires_at FROM quick_uploads WHERE expires_at > NOW() ORDER BY created_at DESC LIMIT $1',
    [limit]
  );
  for (const q of quickUploads.rows) {
    // Use file_<id> format to match how edges are stored
    nodes.push({
      id: `file_${q.id}`,
      type: ENTITY_TYPES.FILE,
      label: q.original_name || q.filename,
      subtitle: formatBytes(q.file_size || 0),
      metadata: {
        username: 'anonymous',
        filename: q.filename,
        sizeBytes: q.file_size,
        source: 'quick_uploads'
      },
      createdAt: q.created_at,
      updatedAt: q.created_at
    });
  }

  return nodes.slice(0, limit);
}

// Get AI study nodes by scanning space directory (with caching)
async function getAIStudyNodes(limit = 200) {
  // Check cache first
  const cached = getFsCache();
  if (cached) {
    return cached.slice(0, limit);
  }

  const nodes = [];
  const studiesDir = path.join(SPACE_DIR);

  try {
    const usernames = fs.readdirSync(studiesDir);

    for (const username of usernames) {
      const userStudyDir = path.join(studiesDir, username, 'studies');

      if (!fs.existsSync(userStudyDir)) continue;

      const files = fs.readdirSync(userStudyDir);

      for (const file of files) {
        if (!file.endsWith('.md') || file === 'manifest.md') continue;

        // Parse filename: ${originalFilename}_study.md
        // The studyId is always "study" for the suffix
        const suffix = '_study.md';
        if (!file.endsWith(suffix)) continue;

        const originalFilename = file.slice(0, -suffix.length);
        const studyId = 'study'; // Fixed suffix identifier

        const filePath = path.join(userStudyDir, file);
        const stats = fs.statSync(filePath);

        const studyKey = `${username}/${originalFilename}`;

        nodes.push({
          id: makeNodeId(ENTITY_TYPES.AI_STUDY, `${username}_${originalFilename}`),
          type: ENTITY_TYPES.AI_STUDY,
          label: originalFilename,
          subtitle: `by ${username}`,
          metadata: {
            studyKey: studyKey,
            username: username,
            filename: file
          },
          createdAt: stats.mtime,
          updatedAt: stats.mtime
        });

        if (nodes.length >= limit) break;
      }

      if (nodes.length >= limit) break;
    }
  } catch (err) {
    console.error('Error scanning AI study files:', err);
  }

  // Cache the result
  setFsCache(nodes);

  return nodes;
}

// Get comment nodes (from study_posts)
async function getCommentNodes(limit = 500) {
  const result = await query(
    'SELECT id, study_key, parent_id, author, content, created_at FROM study_posts ORDER BY created_at DESC LIMIT $1',
    [limit]
  );
  return result.rows.map(p => ({
    id: makeNodeId(ENTITY_TYPES.COMMENT, p.id),
    type: ENTITY_TYPES.COMMENT,
    label: (p.content ? p.content.substring(0, 50) : '') + '...',
    subtitle: `by ${p.author || 'anonymous'}`,
    metadata: {
      studyKey: p.study_key,
      parentId: p.parent_id,
      content: p.content,
      author: p.author
    },
    createdAt: p.created_at,
    updatedAt: p.created_at
  }));
}

// Get comment edges (parent-child relationships from study_posts)
async function getCommentEdges() {
  const result = await query(
    'SELECT id, parent_id FROM study_posts WHERE parent_id IS NOT NULL'
  );

  return result.rows.map(p => ({
    id: makeEdgeId(makeNodeId(ENTITY_TYPES.COMMENT, p.parent_id), makeNodeId(ENTITY_TYPES.COMMENT, p.id), RELATIONSHIP_TYPES.CHILD_OF),
    source: makeNodeId(ENTITY_TYPES.COMMENT, p.parent_id),
    target: makeNodeId(ENTITY_TYPES.COMMENT, p.id),
    type: RELATIONSHIP_TYPES.CHILD_OF,
    weight: 1
  }));
}

// Get related_to edges by analyzing file/submission keyword and category similarity
async function getRelatedToEdges() {
  const edges = [];
  const MAX_TOTAL_EDGES = 100;
  const MAX_PER_CATEGORY = 20;

  try {
    const files = await getFileNodes(100);

    const categoryGroups = {};
    for (const f of files) {
      const cat = f.metadata?.category || '';
      if (!categoryGroups[cat]) {
        categoryGroups[cat] = [];
      }
      categoryGroups[cat].push(f);
    }

    for (const cat of Object.keys(categoryGroups)) {
      const groupFiles = categoryGroups[cat];
      let groupEdges = 0;

      for (let i = 0; i < groupFiles.length && groupEdges < MAX_PER_CATEGORY; i++) {
        for (let j = i + 1; j < groupFiles.length && groupEdges < MAX_PER_CATEGORY; j++) {
          const f1 = groupFiles[i];
          const f2 = groupFiles[j];

          const words1 = new Set((f1.label || '').toLowerCase().split(/[\s_-]/));
          const words2 = new Set((f2.label || '').toLowerCase().split(/[\s_-]/));
          const overlap = [...words1].filter(w => w.length > 2 && words2.has(w));

          if (overlap.length >= 2) {
            edges.push({
              id: makeEdgeId(f1.id, f2.id, RELATIONSHIP_TYPES.RELATED_TO),
              source: f1.id,
              target: f2.id,
              type: RELATIONSHIP_TYPES.RELATED_TO,
              weight: 0.6 + (overlap.length * 0.05)
            });
            groupEdges++;
          } else if (cat) {
            edges.push({
              id: makeEdgeId(f1.id, f2.id, RELATIONSHIP_TYPES.RELATED_TO),
              source: f1.id,
              target: f2.id,
              type: RELATIONSHIP_TYPES.RELATED_TO,
              weight: 0.3
            });
            groupEdges++;
          }

          if (edges.length >= MAX_TOTAL_EDGES) break;
        }
        if (edges.length >= MAX_TOTAL_EDGES) break;
      }
    }
  } catch (e) {
    console.error('Related edges error:', e);
  }

  return edges;
}

// Get all edges combined
async function getAllEdgesRaw() {
  const [userEdges, sameCategoryEdges, commentEdges, relatedEdges, customEdges] = await Promise.all([
    getUserEdges(),
    getSameCategoryEdges(),
    getCommentEdges(),
    getRelatedToEdges(),
    getGraphRelationEdges()
  ]);

  return [...userEdges, ...sameCategoryEdges, ...commentEdges, ...relatedEdges, ...customEdges];
}

// Add a custom graph relationship
async function addGraphRelation(sourceId, targetId, type, createdBy = 'anonymous') {
  const id = `rel_${crypto.randomBytes(8).toString('hex')}`;
  await query(
    `INSERT INTO graph_relations (id, source_id, target_id, relationship_type, created_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (source_id, target_id, relationship_type) DO UPDATE SET id = $1`,
    [id, sourceId, targetId, type, createdBy]
  );
  return {
    id,
    source: sourceId,
    target: targetId,
    type,
    weight: 1
  };
}

// Get custom graph relationship edges
async function getGraphRelationEdges() {
  const result = await query('SELECT * FROM graph_relations');
  return result.rows.map(r => {
    // Normalize source_id to graph node format (file_<id> for quick upload files)
    let sourceId = r.source_id;
    if (!sourceId.startsWith('file_') && sourceId.match(/^qu_/)) {
      sourceId = `file_${sourceId}`;
    } else if (!sourceId.startsWith('file_') && !sourceId.startsWith('ai_') && !sourceId.startsWith('user_') && !sourceId.startsWith('submission_')) {
      // For IDs that aren't already prefixed, add file_ prefix for quick upload IDs
      if (sourceId.match(/^[a-zA-Z0-9]+$/)) {
        sourceId = `file_${sourceId}`;
      }
    }
    return {
      id: `custom_${r.id}`,
      source: sourceId,
      target: r.target_id,
      type: r.relationship_type,
      weight: 1
    };
  });
}

// Save study entities (AI-extracted entities from a file study)
async function saveStudyEntities({ fileId, fileName, username, entities }) {
  const sourceNodeId = `file_${fileId}`; // Normalize to graph node ID format
  const results = await Promise.all(
    entities.map(async (entity) => {
      const nodeId = `ai_entity:${entity.type}:${entity.label}`;
      const edgeId = `edge_${sourceNodeId}_${nodeId}`;

      // Upsert the entity node
      await query(`
        INSERT INTO graph_relations (id, source_id, target_id, relationship_type, created_by)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (source_id, target_id, relationship_type) DO NOTHING
      `, [edgeId, sourceNodeId, nodeId, 'ai_extracted_from', 'ai']);

      return { id: nodeId, type: entity.type, label: entity.label, weight: entity.weight };
    })
  );
  return results;
}

// Get study entities for a user
async function getStudyEntities(username) {
  const result = await query(`
    SELECT DISTINCT ON (target_id)
      target_id as id,
      source_id as file_id,
      gr.created_at as studied_at,
      split_part(target_id, ':', 2) as entity_type,
      split_part(target_id, ':', 3) as label
    FROM graph_relations gr
    WHERE relationship_type = 'ai_extracted_from'
      AND created_by = 'ai'
    ORDER BY target_id, gr.created_at DESC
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

// Get graph stats
async function getGraphStats() {
  const [users, submissions, files, votes, edits, posts] = await Promise.all([
    query('SELECT COUNT(*) as count FROM users'),
    query('SELECT COUNT(*) as count FROM submissions'),
    query('SELECT COUNT(*) as count FROM user_files'),
    query('SELECT COUNT(*) as count FROM votes'),
    query('SELECT COUNT(*) as count FROM edits'),
    query('SELECT COUNT(*) as count FROM study_posts')
  ]);

  // Count AI studies from filesystem
  let aiStudyCount = 0;
  try {
    const studyDir = path.join(SPACE_DIR);
    if (fs.existsSync(studyDir)) {
      const usernames = fs.readdirSync(studyDir);
      for (const username of usernames) {
        const userStudyDir = path.join(studyDir, username, 'studies');
        if (fs.existsSync(userStudyDir)) {
          aiStudyCount += fs.readdirSync(userStudyDir).filter(f => f.endsWith('.md') && !f.includes('_manifest')).length;
        }
      }
    }
  } catch (e) { /* ignore */ }

  // Count categories from submissions
  const categories = await query(
    'SELECT COUNT(DISTINCT category) as count FROM submissions WHERE category IS NOT NULL AND category != \'\''
  );

  return {
    users: parseInt(users.rows[0].count, 10),
    submissions: parseInt(submissions.rows[0].count, 10),
    files: parseInt(files.rows[0].count, 10),
    votes: parseInt(votes.rows[0].count, 10),
    edits: parseInt(edits.rows[0].count, 10),
    posts: parseInt(posts.rows[0].count, 10),
    ai_study: aiStudyCount,
    question: 0,
    answer: 0,
    comment: parseInt(posts.rows[0].count, 10),
    category: parseInt(categories.rows[0].count, 10),
    tag: 0
  };
}

// Get node by ID
async function getNodeById(nodeId) {
  if (!nodeId || typeof nodeId !== 'string') return null;

  // Handle ai_entity nodes (format: ai_entity:type:label)
  if (nodeId.startsWith('ai_entity:')) {
    const parts = nodeId.split(':');
    if (parts.length >= 3) {
      const entityType = parts[1];
      const label = parts.slice(2).join(':');
      return {
        id: nodeId,
        type: 'ai_entity',
        label: label,
        entityType: entityType,
        subtitle: entityType,
        metadata: { entityType: entityType, source: 'ai_extraction' }
      };
    }
    return null;
  }

  const parts = nodeId.split('_');
  if (parts.length < 2) return null;

  const type = parts[0];
  const id = parts.slice(1).join('_');

  try {
    switch (type) {
      case ENTITY_TYPES.USER: {
        const result = await query('SELECT * FROM users WHERE id = $1', [id]);
        if (result.rows.length === 0) return null;
        const u = result.rows[0];
        return {
          id: makeNodeId(ENTITY_TYPES.USER, u.id),
          type: ENTITY_TYPES.USER,
          label: u.name || u.id,
          subtitle: u.provider,
          metadata: { avatar: u.avatar, provider: u.provider },
          createdAt: u.created_at,
          updatedAt: u.created_at
        };
      }
      case ENTITY_TYPES.SUBMISSION: {
        const result = await query('SELECT * FROM submissions WHERE id = $1', [id]);
        if (result.rows.length === 0) return null;
        const s = result.rows[0];
        return {
          id: makeNodeId(ENTITY_TYPES.SUBMISSION, s.id),
          type: ENTITY_TYPES.SUBMISSION,
          label: s.name || s.url,
          subtitle: `${s.category || 'uncategorized'} | ${s.status || 'unknown'}`,
          metadata: {
            url: s.url,
            tagline: s.tagline,
            category: s.category,
            status: s.status,
            score: (s.upvotes || 0) - (s.downvotes || 0)
          },
          createdAt: s.created_at,
          updatedAt: s.created_at
        };
      }
      case ENTITY_TYPES.FILE: {
        const result = await query('SELECT * FROM user_files WHERE id = $1', [id]);
        if (result.rows.length === 0) return null;
        const f = result.rows[0];
        return {
          id: makeNodeId(ENTITY_TYPES.FILE, f.id),
          type: ENTITY_TYPES.FILE,
          label: f.original_name || f.filename,
          subtitle: formatBytes(f.size_bytes || 0),
          metadata: {
            username: f.username,
            filename: f.filename,
            mimeType: f.mime_type,
            isPublic: f.is_public
          },
          createdAt: f.created_at,
          updatedAt: f.created_at
        };
      }
      case ENTITY_TYPES.COMMENT: {
        const result = await query('SELECT * FROM study_posts WHERE id = $1', [id]);
        if (result.rows.length === 0) return null;
        const p = result.rows[0];
        return {
          id: makeNodeId(ENTITY_TYPES.COMMENT, p.id),
          type: ENTITY_TYPES.COMMENT,
          label: (p.content ? p.content.substring(0, 50) : '') + '...',
          subtitle: `by ${p.author || 'anonymous'}`,
          metadata: {
            studyKey: p.study_key,
            parentId: p.parent_id,
            content: p.content
          },
          createdAt: p.created_at,
          updatedAt: p.created_at
        };
      }
      case ENTITY_TYPES.AI_STUDY: {
        // AI study nodes are derived from filesystem, not DB
        // Parse the ID to get username and filename
        const parts = id.split('/');
        if (parts.length >= 2) {
          const username = parts[0];
          const filename = parts.slice(1).join('/');
          const filePath = path.join(SPACE_DIR, username, 'studies', `${filename}_study.md`);
          if (fs.existsSync(filePath)) {
            const stats = fs.statSync(filePath);
            return {
              id: nodeId,
              type: ENTITY_TYPES.AI_STUDY,
              label: filename,
              subtitle: `by ${username}`,
              metadata: {
                studyKey: `${username}/${filename}`,
                username: username
              },
              createdAt: stats.mtime,
              updatedAt: stats.mtime
            };
          }
        }
        return null;
      }
      case ENTITY_TYPES.CATEGORY: {
        const categoryName = id.replace(/_/g, ' ');
        return {
          id: nodeId,
          type: ENTITY_TYPES.CATEGORY,
          label: categoryName,
          subtitle: 'Category',
          metadata: { name: categoryName },
          createdAt: null,
          updatedAt: null
        };
      }
      default:
        return null;
    }
  } catch (err) {
    console.error('Error getting node by ID:', err);
    return null;
  }
}

// Get edges for a specific node
async function getNodeEdges(nodeId) {
  const allEdges = await getAllEdgesRaw();
  return allEdges.filter(e => e.source === nodeId || e.target === nodeId);
}

/**
 * Compute importance weights for nodes using a PageRank-inspired algorithm.
 * High-degree nodes (many connections) and nodes connected to other high-degree nodes score higher.
 *
 * @param {GraphNode[]} nodes - Array of graph nodes
 * @param {Array<{source: string, target: string}>} edges - Array of edges
 * @returns {Object.<string, number>} Map of node ID to weight (0-1)
 */
function computeNodeWeights(nodes, edges) {
  // Build adjacency for weight propagation
  const degree = {};
  nodes.forEach(n => degree[n.id] = 0);
  edges.forEach(e => {
    degree[e.source] = (degree[e.source] || 0) + 1;
    degree[e.target] = (degree[e.target] || 0) + 1;
  });

  // Normalize degrees to 0-1 range
  const maxDegree = Math.max(...Object.values(degree), 1);
  const normalizedDegree = {};
  Object.keys(degree).forEach(id => {
    normalizedDegree[id] = degree[id] / maxDegree;
  });

  // Iterative weight propagation (simplified PageRank-like)
  // Start with normalized degree as initial weight
  let weights = { ...normalizedDegree };

  // Run a few iterations of weight propagation
  for (let iter = 0; iter < 3; iter++) {
    const newWeights = {};
    nodes.forEach(n => {
      // Get neighbors through edges
      const neighbors = [];
      edges.forEach(e => {
        if (e.source === n.id) neighbors.push(e.target);
        if (e.target === n.id) neighbors.push(e.source);
      });

      if (neighbors.length === 0) {
        newWeights[n.id] = weights[n.id];
      } else {
        // Average weight of neighbors + own initial weight
        const neighborAvg = neighbors.reduce((sum, nid) => sum + weights[nid], 0) / neighbors.length;
        newWeights[n.id] = (normalizedDegree[n.id] * 0.6) + (neighborAvg * 0.4);
      }
    });
    weights = newWeights;
  }

  // Normalize final weights to 0-1
  const maxW = Math.max(...Object.values(weights), 0.001);
  const minW = Math.min(...Object.values(weights), 0.001);
  const range = maxW - minW || 1;

  Object.keys(weights).forEach(id => {
    weights[id] = (weights[id] - minW) / range;
  });

  return weights;
}

// Main graph aggregation function
async function getGraph({ types, center, depth = 1, limit = 500, filter }) {
  // Load all nodes
  const [userNodes, submissionNodes, categoryNodes, fileNodes, aiStudyNodes, commentNodes] = await Promise.all([
    getUserNodes(),
    getSubmissionNodes(),
    getCategoryNodes(),
    getFileNodes(),
    getAIStudyNodes(),
    getCommentNodes()
  ]);

  // Load all edges
  const allEdges = await getAllEdgesRaw();

  // Combine all nodes
  let allNodes = [
    ...userNodes,
    ...submissionNodes,
    ...categoryNodes,
    ...fileNodes,
    ...aiStudyNodes,
    ...commentNodes
  ];

  // Fetch ai_entity nodes from graph_relations
  const entityTypes = types ? types.split(',').map(t => t.trim()) : null;
  if (!entityTypes || entityTypes.includes('ai_entity')) {
    const aiEntityRows = await query(`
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
      allNodes.push({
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

  // ── file → studied → ai_study: the one relationship this data really has ──
  //
  // It was never written down anywhere. The 14 stored edges all pointed at
  // ids that are not nodes (`file_audit-file-1`, `user_127.0.0.1`), and the
  // both-endpoints filter below discarded every one — so the page drew 45
  // disconnected dots and called it a graph. Deriving the edge from the data
  // we do have means it cannot dangle: it is built from a node that exists.
  //
  // Second rule in the same pass: a study whose file no longer exists is
  // dropped. Two of the five study files on disk (`test.txt`,
  // `test-upload.txt`) belong to uploads that were deleted, and rendering
  // them produced exactly the orphan nodes people read as "messy".
  const _norm = s => String(s || '').replace(/[ ()]/g, '_');
  const _fileByNorm = new Map();
  for (const n of allNodes) {
    if (n.type === ENTITY_TYPES.FILE) _fileByNorm.set(_norm(n.label), n.id);
  }
  const _orphanStudies = new Set();
  for (const n of allNodes) {
    if (n.type !== ENTITY_TYPES.AI_STUDY) continue;
    const target = _fileByNorm.get(_norm(n.label));
    if (!target) { _orphanStudies.add(n.id); continue; }
    allEdges.push({
      id: `studied_${target}_${n.id}`,
      source: target,
      target: n.id,
      type: RELATIONSHIP_TYPES.STUDIED,
      weight: 1
    });
  }
  if (_orphanStudies.size) {
    allNodes = allNodes.filter(n => !_orphanStudies.has(n.id));
  }

  // Filter by types if specified
  if (types && types.length > 0) {
    allNodes = allNodes.filter(n => types.includes(n.type));
  }

  // Apply text filter if specified
  if (filter) {
    const filterLower = filter.toLowerCase();
    allNodes = allNodes.filter(n =>
      (n.label && n.label.toLowerCase().includes(filterLower)) ||
      (n.subtitle && n.subtitle.toLowerCase().includes(filterLower))
    );
  }

  // BFS expansion from center node
  if (center && depth > 0) {
    const centerNodeId = center;
    const visited = new Set([centerNodeId]);
    let frontier = [centerNodeId];
    let currentDepth = 0;

    while (currentDepth < depth && frontier.length > 0) {
      const nextFrontier = [];
      for (const nodeId of frontier) {
        const relatedEdges = allEdges.filter(e => e.source === nodeId || e.target === nodeId);
        for (const edge of relatedEdges) {
          const neighborId = edge.source === nodeId ? edge.target : edge.source;
          if (!visited.has(neighborId)) {
            visited.add(neighborId);
            nextFrontier.push(neighborId);
          }
        }
      }
      frontier = nextFrontier;
      currentDepth++;
    }

    // Filter nodes to only those visited (plus center)
    allNodes = allNodes.filter(n => visited.has(n.id));
  }

  // Filter edges to only those where both nodes are in our node set
  const nodeIds = new Set(allNodes.map(n => n.id));
  const filteredEdges = allEdges.filter(e => nodeIds.has(e.source) && nodeIds.has(e.target));

  // Compute importance weights
  const weights = computeNodeWeights(allNodes, filteredEdges);

  // Attach weights to nodes
  let filteredNodes = allNodes.map(n => ({
    ...n,
    weight: weights[n.id] || 0
  }));

  // Apply limit
  filteredNodes = filteredNodes.slice(0, limit);
  const returnedEdges = filteredEdges.slice(0, limit * 2); // Allow more edges than nodes

  return {
    nodes: filteredNodes,
    edges: returnedEdges,
    meta: {
      totalNodes: allNodes.length,
      totalEdges: filteredEdges.length,
      returnedNodes: filteredNodes.length,
      returnedEdges: returnedEdges.length
    }
  };
}

module.exports = {
  computeNodeWeights,
  ENTITY_TYPES,
  RELATIONSHIP_TYPES,
  NODE_COLORS,
  makeNodeId,
  makeEdgeId,
  getUserNodes,
  getUserEdges,
  getSubmissionNodes,
  getCategoryNodes,
  getSameCategoryEdges,
  getFileNodes,
  getAIStudyNodes,
  getCommentNodes,
  getCommentEdges,
  getRelatedToEdges,
  formatBytes,
  getGraph,
  getNodeById,
  getNodeEdges,
  getAllEdgesRaw,
  getGraphStats,
  addGraphRelation,
  getGraphRelationEdges,
  saveStudyEntities,
  getStudyEntities
};
