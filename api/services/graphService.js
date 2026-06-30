const { Pool } = require('pg');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SPACE_DIR = '/var/www/vhosts/blnq.org/public_html/space';

// Pool configuration (note: fixed port typo from '5432' to 5432)
const pool = new Pool({
  host: process.env.PG_HOST || 'localhost',
  port: process.env.PG_PORT || 5432,
  database: process.env.PG_DATABASE || 'postgres',
  user: process.env.PG_USER || 'postgres',
  password: process.env.PG_PASSWORD || 'postgres'
});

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
  SUGGESTS_CONNECTION: 'suggests_connection'
};

// Node colors for visualization
const NODE_COLORS = {
  user: '#00ff88',      // green
  submission: '#a855f7', // purple
  file: '#00e5ff',      // cyan
  ai_study: '#00b4d8',  // deep cyan
  question: '#fbbf24',  // amber
  answer: '#f97316',   // orange
  edit: '#f43f5e',      // rose
  vote: '#ec4899',      // pink
  comment: '#8b5cf6',   // violet
  category: '#64748b',  // slate
  tag: '#475569',       // dark slate
  ai_entity: '#a855f7'  // purple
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
  const result = await pool.query(
    'SELECT id, provider, email, name, avatar, created_at FROM users ORDER BY created_at DESC LIMIT $1',
    [limit]
  );
  return result.rows.map(u => ({
    id: makeNodeId(ENTITY_TYPES.USER, u.id),
    type: ENTITY_TYPES.USER,
    label: u.name || u.id,
    subtitle: u.provider,
    metadata: {
      avatar: u.avatar,
      provider: u.provider,
      email: u.email
    },
    createdAt: u.created_at,
    updatedAt: u.created_at
  }));
}

// Get user edges (relationships from users to other entities)
async function getUserEdges() {
  const edges = [];

  // submitted_by: users -> submissions
  const submissions = await pool.query(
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
  const files = await pool.query(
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
  const edits = await pool.query(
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
  const approvedEdits = await pool.query(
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
  const votes = await pool.query(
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
  const result = await pool.query(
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
  const result = await pool.query(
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
async function getSameCategoryEdges() {
  const result = await pool.query(
    'SELECT id, category FROM submissions WHERE category IS NOT NULL AND category != \'\''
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
    // Connect all submissions in the same category
    for (let i = 0; i < submissionIds.length; i++) {
      for (let j = i + 1; j < submissionIds.length; j++) {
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
      }
    }
  }

  return edges;
}

// Get file nodes
async function getFileNodes(limit = 500) {
  const result = await pool.query(
    'SELECT id, user_id, username, filename, original_name, path, size_bytes, mime_type, is_public, created_at FROM user_files ORDER BY created_at DESC LIMIT $1',
    [limit]
  );
  return result.rows.map(f => ({
    id: makeNodeId(ENTITY_TYPES.FILE, f.id),
    type: ENTITY_TYPES.FILE,
    label: f.original_name || f.filename,
    subtitle: formatBytes(f.size_bytes || 0),
    metadata: {
      username: f.username,
      filename: f.filename,
      mimeType: f.mime_type,
      isPublic: f.is_public,
      sizeBytes: f.size_bytes
    },
    createdAt: f.created_at,
    updatedAt: f.created_at
  }));
}

// Get AI study nodes by scanning space directory
async function getAIStudyNodes(limit = 200) {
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

  return nodes;
}

// Get comment nodes (from study_posts)
async function getCommentNodes(limit = 500) {
  const result = await pool.query(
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
  const result = await pool.query(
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
  // For files that have content we can analyze, find related files
  // This is a lightweight approach: check if files share similar category tags or keywords
  const edges = [];

  try {
    // Get all file nodes
    const files = await getFileNodes(100);

    // Simple keyword-based relation: files in same category with similar names
    for (let i = 0; i < files.length; i++) {
      for (let j = i + 1; j < files.length; j++) {
        const f1 = files[i];
        const f2 = files[j];

        // Check if same category
        const cat1 = f1.metadata?.category || '';
        const cat2 = f2.metadata?.category || '';

        // Check for keyword overlap in filename
        const words1 = new Set((f1.label || '').toLowerCase().split(/[\s_-]/));
        const words2 = new Set((f2.label || '').toLowerCase().split(/[\s_-]/));
        const overlap = [...words1].filter(w => w.length > 2 && words2.has(w));

        if (overlap.length >= 2) {
          // Strong keyword relation
          edges.push({
            id: makeEdgeId(f1.id, f2.id, RELATIONSHIP_TYPES.RELATED_TO),
            source: f1.id,
            target: f2.id,
            type: RELATIONSHIP_TYPES.RELATED_TO,
            weight: 0.6 + (overlap.length * 0.05)
          });
        } else if (cat1 && cat1 === cat2) {
          // Same category only - weaker
          edges.push({
            id: makeEdgeId(f1.id, f2.id, RELATIONSHIP_TYPES.RELATED_TO),
            source: f1.id,
            target: f2.id,
            type: RELATIONSHIP_TYPES.RELATED_TO,
            weight: 0.3
          });
        }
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
  await pool.query(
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
  const result = await pool.query('SELECT * FROM graph_relations');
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
      await pool.query(`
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
    pool.query('SELECT COUNT(*) as count FROM users'),
    pool.query('SELECT COUNT(*) as count FROM submissions'),
    pool.query('SELECT COUNT(*) as count FROM user_files'),
    pool.query('SELECT COUNT(*) as count FROM votes'),
    pool.query('SELECT COUNT(*) as count FROM edits'),
    pool.query('SELECT COUNT(*) as count FROM study_posts')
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
  const categories = await pool.query(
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
        const result = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
        if (result.rows.length === 0) return null;
        const u = result.rows[0];
        return {
          id: makeNodeId(ENTITY_TYPES.USER, u.id),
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
        const result = await pool.query('SELECT * FROM user_files WHERE id = $1', [id]);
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
        const result = await pool.query('SELECT * FROM study_posts WHERE id = $1', [id]);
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
