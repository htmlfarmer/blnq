const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.PG_HOST || 'localhost',
  port: process.env.PG_PORT || 5432,
  database: process.env.PG_DATABASE || 'postgres',
  user: process.env.PG_USER || 'postgres',
  password: process.env.PG_PASSWORD || 'postgres'
});

/**
 * Reusable query helper
 * @param {string} text - SQL query text
 * @param {Array} params - Query parameters
 * @returns {Promise<Object>} Query result
 */
async function query(text, params) {
  const result = await pool.query(text, params);
  return result;
}

/**
 * Generate metadata triples for a file
 * @param {Object} file - File object with properties like filename, size, username, uploaded_at, mime_type, is_public
 * @param {string} fileType - Type of file (e.g., 'document', 'image', 'video')
 * @returns {Array} Array of 6 metadata triples
 */
function generateMetadataTriples(file, fileType) {
  const triples = [];

  // Triple 1: has_extension
  if (file.original_name) {
    const ext = file.original_name.includes('.') ? '.' + file.original_name.split('.').pop() : '';
    triples.push({
      file_id: file.id || null,
      file_type: fileType || 'unknown',
      subject: file.original_name,
      predicate: 'has_extension',
      object: ext,
      source: 'metadata',
      confidence: null,
      triple_type: 'factual'
    });
  }

  // Triple 2: has_size_bytes
  if (file.size_bytes !== undefined) {
    triples.push({
      file_id: file.id || null,
      file_type: fileType || 'unknown',
      subject: file.original_name,
      predicate: 'has_size_bytes',
      object: String(file.size_bytes),
      source: 'metadata',
      confidence: null,
      triple_type: 'factual'
    });
  }

  // Triple 3: uploaded_by
  if (file.username) {
    triples.push({
      file_id: file.id || null,
      file_type: fileType || 'unknown',
      subject: file.original_name,
      predicate: 'uploaded_by',
      object: file.username,
      source: 'metadata',
      confidence: null,
      triple_type: 'factual'
    });
  }

  // Triple 4: uploaded_at
  if (file.created_at) {
    const date = file.created_at instanceof Date
      ? file.created_at.toISOString().split('T')[0]
      : String(file.created_at);
    triples.push({
      file_id: file.id || null,
      file_type: fileType || 'unknown',
      subject: file.original_name,
      predicate: 'uploaded_at',
      object: date,
      source: 'metadata',
      confidence: null,
      triple_type: 'factual'
    });
  }

  // Triple 5: has_mime_type (only if mime_type exists)
  if (file.mime_type) {
    triples.push({
      file_id: file.id || null,
      file_type: fileType || 'unknown',
      subject: file.original_name,
      predicate: 'has_mime_type',
      object: file.mime_type,
      source: 'metadata',
      confidence: null,
      triple_type: 'factual'
    });
  }

  // Triple 6: is_public
  triples.push({
    file_id: file.id || null,
    file_type: fileType || 'unknown',
    subject: file.original_name,
    predicate: 'is_public',
    object: file.is_public ? 'true' : 'false',
    source: 'metadata',
    confidence: null,
    triple_type: 'factual'
  });

  return triples;
}

/**
 * Save triples to database with bulk insert and ON CONFLICT DO NOTHING
 * @param {Array} triples - Array of triple objects
 * @returns {Promise<Object>} Result with count of inserted triples
 */
async function saveTriples(triples) {
  if (!triples || triples.length === 0) {
    return { inserted: 0 };
  }

  // Build bulk insert with multiple VALUES
  const values = [];
  const params = [];
  let paramIndex = 1;

  for (const triple of triples) {
    values.push(`($${paramIndex}, $${paramIndex + 1}, $${paramIndex + 2}, $${paramIndex + 3}, $${paramIndex + 4}, $${paramIndex + 5}, $${paramIndex + 6}, $${paramIndex + 7})`);
    params.push(
      triple.file_id,
      triple.file_type,
      triple.subject,
      triple.predicate,
      triple.object,
      triple.source,
      triple.confidence,
      triple.triple_type
    );
    paramIndex += 8;
  }

  const sql = `
    INSERT INTO semantic_triples (file_id, file_type, subject, predicate, object, source, confidence, triple_type)
    VALUES ${values.join(', ')}
    ON CONFLICT DO NOTHING
  `;

  const result = await query(sql, params);
  return { inserted: result.rowCount || 0 };
}

/**
 * Get all triples for a specific file
 * @param {number} fileId - File ID
 * @returns {Promise<Object>} { triples: [], counts: { total, metadata, ai } }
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
 * Search triples by subject, predicate, or object using ILIKE
 * @param {string} q - Search query
 * @param {number} limit - Maximum results to return
 * @returns {Promise<Array>} Matching triples
 */
async function searchTriples(q, limit = 50) {
  const result = await query(
    `SELECT * FROM semantic_triples
     WHERE subject ILIKE $1 OR predicate ILIKE $1 OR object ILIKE $1
     ORDER BY file_id DESC
     LIMIT $2`,
    [`%${q}%`, limit]
  );

  return result.rows;
}

/**
 * Get triple statistics
 * @returns {Promise<Object>} { total, bySource: [], byType: [] }
 */
async function getTripleStats() {
  const totalResult = await query('SELECT COUNT(*) as count FROM semantic_triples');
  const total = parseInt(totalResult.rows[0].count, 10);

  const bySourceResult = await query(
    'SELECT source, COUNT(*) as count, COUNT(DISTINCT file_id) as unique_files FROM semantic_triples GROUP BY source ORDER BY count DESC'
  );
  const bySource = bySourceResult.rows.map(r => ({ source: r.source, count: parseInt(r.count, 10), unique_files: parseInt(r.unique_files, 10) }));

  const byTypeResult = await query(
    'SELECT triple_type, COUNT(*) as count FROM semantic_triples GROUP BY triple_type ORDER BY count DESC'
  );
  const byType = byTypeResult.rows.map(r => ({ type: r.triple_type, count: parseInt(r.count, 10) }));

  return { total, bySource, byType };
}

/**
 * Delete all triples for a specific file
 * @param {number} fileId - File ID
 * @returns {Promise<Object>} Result with count of deleted triples
 */
async function deleteTriplesForFile(fileId) {
  const result = await query(
    'DELETE FROM semantic_triples WHERE file_id = $1',
    [fileId]
  );

  return { deleted: result.rowCount || 0 };
}

/**
 * Queue AI analysis for a file (placeholder for async job)
 * @param {Object} file - File object
 * @param {string} fileType - Type of file
 * @returns {Promise<Object>} Queue message info
 */
async function queueAiAnalysis(file, fileType) {
  console.log(`[queueAiAnalysis] Queuing AI analysis for file: ${file.original_name}, type: ${fileType}`);
  return {
    queued: true,
    file: file.original_name,
    fileType,
    timestamp: new Date().toISOString()
  };
}

module.exports = {
  query,
  generateMetadataTriples,
  saveTriples,
  getTriplesForFile,
  searchTriples,
  getTripleStats,
  deleteTriplesForFile,
  queueAiAnalysis
};
