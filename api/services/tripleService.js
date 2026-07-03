const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.PG_HOST || 'localhost',
  port: process.env.PG_PORT || 5432,
  database: process.env.PG_DATABASE || 'postgres',
  user: process.env.PG_USER || 'postgres',
  password: process.env.PG_PASSWORD || 'postgres'
});

/**
 * Generate metadata triples for a file
 * @param {Object} file - File object with properties like filename, size, username, uploaded_at, mime_type, is_public
 * @param {string} fileType - Type of file (e.g., 'document', 'image', 'video')
 * @returns {Array} Array of 6 metadata triples
 */
function generateMetadataTriples(file, fileType) {
  const triples = [];

  // Triple 1: has_extension
  if (file.filename) {
    const ext = file.filename.includes('.') ? '.' + file.filename.split('.').pop() : '';
    triples.push({
      file_id: file.id || null,
      file_type: fileType || 'unknown',
      subject: file.filename,
      predicate: 'has_extension',
      object: ext,
      source: 'metadata',
      confidence: null,
      triple_type: 'factual'
    });
  }

  // Triple 2: has_size_bytes
  if (file.size !== undefined) {
    triples.push({
      file_id: file.id || null,
      file_type: fileType || 'unknown',
      subject: file.filename,
      predicate: 'has_size_bytes',
      object: String(file.size),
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
      subject: file.filename,
      predicate: 'uploaded_by',
      object: file.username,
      source: 'metadata',
      confidence: null,
      triple_type: 'factual'
    });
  }

  // Triple 4: uploaded_at
  if (file.uploaded_at) {
    const date = file.uploaded_at instanceof Date
      ? file.uploaded_at.toISOString().split('T')[0]
      : String(file.uploaded_at);
    triples.push({
      file_id: file.id || null,
      file_type: fileType || 'unknown',
      subject: file.filename,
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
      subject: file.filename,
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
    subject: file.filename,
    predicate: 'is_public',
    object: file.is_public ? 'true' : 'false',
    source: 'metadata',
    confidence: null,
    triple_type: 'factual'
  });

  return triples;
}

/**
 * Save triples to database with ON CONFLICT DO NOTHING
 * @param {Array} triples - Array of triple objects
 * @returns {Promise<Object>} Result with count of inserted triples
 */
async function saveTriples(triples) {
  if (!triples || triples.length === 0) {
    return { inserted: 0 };
  }

  const client = await pool.connect();
  try {
    const query = `
      INSERT INTO triples (file_id, file_type, subject, predicate, object, source, confidence, triple_type)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT DO NOTHING
    `;

    let inserted = 0;
    for (const triple of triples) {
      const result = await client.query(query, [
        triple.file_id,
        triple.file_type,
        triple.subject,
        triple.predicate,
        triple.object,
        triple.source,
        triple.confidence,
        triple.triple_type
      ]);
      inserted += result.rowCount || 0;
    }

    return { inserted };
  } finally {
    client.release();
  }
}

/**
 * Get all triples for a specific file
 * @param {number} fileId - File ID
 * @returns {Promise<Object>} { triples: [], counts: { total, metadata, ai } }
 */
async function getTriplesForFile(fileId) {
  const client = await pool.connect();
  try {
    const result = await client.query(
      'SELECT * FROM triples WHERE file_id = $1',
      [fileId]
    );

    const triples = result.rows;
    const counts = {
      total: triples.length,
      metadata: triples.filter(t => t.source === 'metadata').length,
      ai: triples.filter(t => t.source === 'ai').length
    };

    return { triples, counts };
  } finally {
    client.release();
  }
}

/**
 * Search triples by subject, predicate, or object using ILIKE
 * @param {string} q - Search query
 * @param {number} limit - Maximum results to return
 * @returns {Promise<Array>} Matching triples
 */
async function searchTriples(q, limit = 50) {
  const client = await pool.connect();
  try {
    const result = await client.query(
      `SELECT * FROM triples
       WHERE subject ILIKE $1 OR predicate ILIKE $1 OR object ILIKE $1
       ORDER BY file_id DESC
       LIMIT $2`,
      [`%${q}%`, limit]
    );

    return result.rows;
  } finally {
    client.release();
  }
}

/**
 * Get triple statistics
 * @returns {Promise<Object>} { total, bySource: [], byType: [] }
 */
async function getTripleStats() {
  const client = await pool.connect();
  try {
    const totalResult = await client.query('SELECT COUNT(*) as count FROM triples');
    const total = parseInt(totalResult.rows[0].count, 10);

    const bySourceResult = await client.query(
      'SELECT source, COUNT(*) as count FROM triples GROUP BY source ORDER BY count DESC'
    );
    const bySource = bySourceResult.rows.map(r => ({ source: r.source, count: parseInt(r.count, 10) }));

    const byTypeResult = await client.query(
      'SELECT triple_type, COUNT(*) as count FROM triples GROUP BY triple_type ORDER BY count DESC'
    );
    const byType = byTypeResult.rows.map(r => ({ type: r.triple_type, count: parseInt(r.count, 10) }));

    return { total, bySource, byType };
  } finally {
    client.release();
  }
}

/**
 * Delete all triples for a specific file
 * @param {number} fileId - File ID
 * @returns {Promise<Object>} Result with count of deleted triples
 */
async function deleteTriplesForFile(fileId) {
  const client = await pool.connect();
  try {
    const result = await client.query(
      'DELETE FROM triples WHERE file_id = $1',
      [fileId]
    );

    return { deleted: result.rowCount || 0 };
  } finally {
    client.release();
  }
}

/**
 * Queue AI analysis for a file (placeholder for async job)
 * @param {Object} file - File object
 * @param {string} fileType - Type of file
 * @returns {Object} Queue message info
 */
function queueAiAnalysis(file, fileType) {
  console.log(`[queueAiAnalysis] Queuing AI analysis for file: ${file.filename}, type: ${fileType}`);
  return {
    queued: true,
    file: file.filename,
    fileType,
    timestamp: new Date().toISOString()
  };
}

module.exports = {
  generateMetadataTriples,
  saveTriples,
  getTriplesForFile,
  searchTriples,
  getTripleStats,
  deleteTriplesForFile,
  queueAiAnalysis
};
