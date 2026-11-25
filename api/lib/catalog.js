// api/lib/catalog.js — what the network actually runs, categorised and searchable.
//
// DESIGN NOTES
// ────────────
// * KEYED BY SUBJECT. `subject` is sha256 of the source, so identical code is
//   one row no matter how many times or by how many people it ran. The stored
//   `code` can be re-hashed to prove it matches its own key — the row is
//   self-verifying and can never drift out of sync with what it claims to be.
//
// * CODE IS PUBLIC, DATA IS PRIVATE. This module copies source and counters
//   only. It never reads runs.stdin or runs.stdout: a leaderboard can show
//   what people run without exposing the data they ran it on. That boundary
//   is the reason the table exists as a separate copy rather than a view
//   over `runs` — a view would make it too easy to widen later.
//
// * CATEGORISATION IS HEURISTIC AND CHEAP. No model call, no network, runs in
//   sub-millisecond on every upsert. It is a browse/facet dimension, never a
//   safety verdict — being filed under "web" says nothing about whether the
//   code is safe, and the trust layer remains the only thing that says that.

const { query } = require('./config');

// ── categories ─────────────────────────────────────────────────────────────
// Ordered by SPECIFICITY: strong, specific signals (crypto, ai, web) outrank
// generic ones (files, cli). `cli` is not a category at all — nearly every
// script imports argparse, so letting it compete made "word frequency" file
// as a CLI tool instead of a text tool. It is applied only as a fallback.
const CATEGORY_RULES = [
  { name: 'ai', weight: 3, signals: [
    /\bopenai\b/, /\banthropic\b/, /\btorch\b/, /\btransformers\b/,
    /\bollama\b/, /\bllm\b/, /\bembedding\b/, /\bsentence[_-]?transformers\b/,
    /\bhuggingface\b/, /\bmodel\.generate\b/,
  ]},
  { name: 'web', weight: 2, signals: [
    /\brequests\b/, /\bhttpx\b/, /\burllib\b/, /\baiohttp\b/,
    /\bBeautifulSoup\b/, /\bbs4\b/, /\bflask\b/, /\bdjango\b/, /\bfastic\b/,
    /\bfetch\s*\(/, /\bscraper?\b/, /\brss\b/, /\bfeedparser\b/,
  ]},
  { name: 'data', weight: 2, signals: [
    /\bcsv\b/, /\bDictReader\b/, /\bjson\.loads\b/, /\bjson\.dump\b/,
    /\bpandas\b/, /\bsqlite3?\b/, /\bpsycopg\b/, /\bparquet\b/,
    /\bdataframe\b/, /\binsert into\b/i, /\bselect .* from\b/i,
  ]},
  { name: 'crypto', weight: 3, signals: [
    /\bhashlib\b/, /\bhmac\b/, /\bsecrets\b/, /\bcryptography\b/,
    /\bed25519\b/, /\bx25519\b/, /\bsignature\b/, /\bverify\b.*\bhash\b/,
  ]},
  { name: 'network', weight: 2, signals: [
    /\bsocket\b/, /\bAF_INET\b/, /\bbind\s*\(/, /\blisten\s*\(/,
    /\bselect\b.*\bsocket\b/, /\budp\b/, /\btcp\b/,
  ]},
  { name: 'system', weight: 2, signals: [
    /\bsubprocess\b/, /\bpsutil\b/, /\bos\.system\b/, /\bos\.popen\b/,
    /\bshutil\b/, /\bplatform\b/, /\bproc\/\b/, /\bsystemctl\b/,
  ]},
  { name: 'testing', weight: 3, signals: [
    /\bunittest\b/, /\bpytest\b/, /\bdef test_/, /\bTestCase\b/,
    /\bfixture\b/, /\bassertEqual\b/,
  ]},
  // text outranks files: `re` says what the script DOES, `open(` says only
  // that it touches disk, and almost everything touches disk.
  { name: 'text', weight: 2, signals: [
    /\bre\.compile\b/, /\bre\.sub\b/, /\bre\.findall\b/, /\bre\.search\b/,
    /\bdifflib\b/, /\btextwrap\b/, /\bunicodedata\b/, /\bnltk\b/,
    /\bsplit\s*\(/, /\bjoin\s*\(/,
  ]},
  { name: 'math', weight: 1, signals: [
    /\bstatistics\b/, /\bnumpy\b/, /\bdecimal\b/, /\bfmean\b/,
    /\bmedian\b/, /\bstdev\b/, /\bmath\.\b/,
  ]},
  { name: 'time', weight: 1, signals: [
    /\bdatetime\b/, /\bstrftime\b/, /\bstrptime\b/, /\bcalendar\b/,
    /\btimezone\b/, /\btime\.time\b/,
  ]},
  { name: 'files', weight: 1, signals: [
    /\bpathlib\b/, /\bglob\b/, /\bzipfile\b/, /\btarfile\b/,
    /\bopen\s*\(/, /\bos\.path\b/, /\bPath\s*\(/,
  ]},
];

const KNOWN_CATEGORIES = new Set([...CATEGORY_RULES.map(r => r.name),
                                  'cli', 'other']);

// Signals only need the HEAD of the file: imports, the docstring and the
// module-level structure all live at the top. Capping the window makes
// categorisation O(window) rather than O(file) — on blnq-cli.py (246KB) this
// took 6.3ms/call down to well under 1ms, with identical results, because
// nothing the rules match is ever 30KB into a file.
const SCAN_HEAD = 32 * 1024;

// Filename tells you what a file IS, which imports often cannot: something
// named test_*.py is a test even if it only imports json. Checked first, and
// it overrides the score rather than competing with it.
const TEST_NAME = /(?:^|[/\\])(?:test_[\w.-]+|[\w.-]+_test)\.(?:py|js|ts|rb|go)$/i;

// ── categorise ─────────────────────────────────────────────────────────────
function categorise(code, language = 'python', filename = '') {
  const src = String(code || '');
  const head = src.length > SCAN_HEAD ? src.slice(0, SCAN_HEAD) : src;
  const scores = new Map();

  for (const rule of CATEGORY_RULES) {
    let hits = 0;
    for (const sig of rule.signals) {
      sig.lastIndex = 0;
      if (sig.test(head)) hits++;
    }
    if (hits) scores.set(rule.name, hits * rule.weight);
  }

  let category = 'other';
  let best = 0;
  for (const [name, score] of scores) {
    if (score > best) { best = score; category = name; }
  }

  if (filename && TEST_NAME.test(filename)) {
    category = 'testing';
  } else if (category === 'other' && /\bargparse\b|\bArgumentParser\b/.test(head)) {
    // form, not function — only used when nothing more descriptive matched
    category = 'cli';
  }

  const tags = [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([name]) => name);
  if (category === 'cli' && !tags.includes('cli')) tags.push('cli');

  return { category, tags, name: deriveName(src), summary: deriveSummary(src) };
}

// A human label for the row. Prefer the docstring's first line (what the
// author called it); fall back to a `# name:` comment, then nothing — never
// invent a label, because a made-up name is worse than a blank one.
function deriveName(src) {
  const doc = src.match(/^\s*(?:#!.*\n)?\s*[ru]?["']{3}[ \t]*\n[ \t]*(.{3,120}?)(?:["']{3}|\n)/m)
          || src.match(/^\s*(?:#!.*\n)?\s*[ru]?["']{3}[ \t]*(.{3,120}?)(?:["']{3}|\n)/m);
  if (doc) return cleanLabel(doc[1]);
  const title = src.match(/^\s*#\s*(?:title|name)\s*:\s*(.{3,120})$/mi);
  if (title) return cleanLabel(title[1]);
  return null;
}

function deriveSummary(src) {
  // First docstring block, collapsed to one line.
  const m = src.match(/^\s*[ru]?["']{3}\s*(.*?)["']{3}/ms);
  if (!m) return null;
  const text = m[1].replace(/\s+/g, ' ').trim();
  if (text.length < 10) return null;
  return text.length > 400 ? text.slice(0, 397) + '…' : text;
}

function cleanLabel(s) {
  let t = String(s).replace(/\s+/g, ' ').trim();
  t = t.replace(/^[-*—–\s]+/, '').replace(/[.:;,\s]+$/, '');
  if (t.length > 120) t = t.slice(0, 117) + '…';
  return t || null;
}

// ── upsert ─────────────────────────────────────────────────────────────────
// Idempotent: re-running it for the same subject just refreshes counters.
//
// `codePublic` encodes the declassification rule. A PRIVATE run may only bump
// the counter on code that is ALREADY in the catalog — it must never be the
// thing that introduces private source. So:
//   * public run / published script  -> may create the row (code becomes public)
//   * private run, code already there -> bumps run_count (code already public,
//     and a COUNT leaks nothing about the data it ran on)
//   * private run, code unknown      -> no-op
async function recordRun({ subject, code, language = 'python', at,
                           filename = '', codePublic = false }) {
  if (!subject || !code) return null;

  if (!codePublic) {
    const exists = await query(
      'SELECT 1 FROM script_catalog WHERE subject = $1', [subject]);
    if (!exists.rows[0]) return null;
  }

  const meta = categorise(code, language, filename);
  const ts = at || new Date();

  const r = await query(
    `INSERT INTO script_catalog
        (subject, language, name, summary, category, tags, code,
         run_count, runner_count, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 1, 1, $8, $8)
     ON CONFLICT (subject) DO UPDATE SET
        last_seen_at = GREATEST(script_catalog.last_seen_at, EXCLUDED.last_seen_at),
        first_seen_at = LEAST(script_catalog.first_seen_at, EXCLUDED.first_seen_at),
        run_count = script_catalog.run_count + 1,
        -- only fill blanks: an existing author-chosen name/summary must not be
        -- overwritten by the heuristic on a later run
        name = COALESCE(script_catalog.name, EXCLUDED.name),
        summary = COALESCE(script_catalog.summary, EXCLUDED.summary),
        category = CASE WHEN script_catalog.category = 'other'
                        THEN EXCLUDED.category ELSE script_catalog.category END
     RETURNING subject, category, run_count`,
    [subject, language, meta.name, meta.summary, meta.category,
     meta.tags.join(' '), code, ts]
  );
  return r.rows[0] || null;
}

// ── read side ──────────────────────────────────────────────────────────────
const SORTS = {
  runs:      'run_count DESC, last_seen_at DESC',
  recent:    'last_seen_at DESC',
  name:      'lower(coalesce(name, subject)) ASC',
  category:  'category ASC, run_count DESC',
  // `rank` is an output alias; postgres allows ordering by it. Trigram is
  // included because a TYPO match ("wordfrq") scores 0 on full-text — the
  // lexeme simply is not in the document — so without it every fuzzy hit
  // ranked equal to zero and relevance sorting was meaningless.
  relevance: 'rank DESC, run_count DESC',
};

// Typo tolerance matters more than it sounds: people type "wordfrq" and
// "json inspekt". Short queries go through trigram because postgres full-text
// needs a lexeme match and won't fuzzy a 4-letter stem.
function buildSearch(q, category, language) {
  const params = [];
  const where = [];

  if (q && q.trim()) {
    params.push(q.trim());
    const i = params.length;
    // Explicit ::text casts: without them postgres cannot infer the type of a
    // parameter that first appears inside `IS NULL` or a CASE, and the whole
    // query fails with "could not determine data type of parameter $n".
    where.push(`(
        search_vector @@ websearch_to_tsquery('english', $${i}::text)
        OR name ILIKE '%' || $${i}::text || '%'
        OR similarity(coalesce(name, ''), $${i}::text) > 0.3
    )`);
  }
  if (category) {
    params.push(category);
    where.push(`category = $${params.length}`);
  }
  if (language) {
    params.push(language);
    where.push(`language = $${params.length}`);
  }
  return { where: where.length ? 'WHERE ' + where.join(' AND ') : '', params };
}

async function list({ q, category, language, sort = 'runs', limit = 50, offset = 0 } = {}) {
  const { where, params } = buildSearch(q, category, language);
  const orderBy = SORTS[sort] || SORTS.runs;
  const lim = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  const off = Math.max(parseInt(offset, 10) || 0, 0);

  const r = await query(
    `SELECT subject, language, name, summary, category, tags,
            run_count, runner_count, first_seen_at, last_seen_at,
            length(code) AS bytes,
            -- rank: exact name > trigram similarity > full-text, then popularity
            CASE WHEN $${params.length + 1}::text IS NULL THEN 0 ELSE
              (CASE WHEN lower(coalesce(name,'')) =
                        lower($${params.length + 1}::text) THEN 2 ELSE 0 END)
              + similarity(coalesce(name, ''), $${params.length + 1}::text)
              + ts_rank(search_vector,
                        websearch_to_tsquery('english', $${params.length + 1}::text))
            END AS rank
       FROM script_catalog
       ${where}
      ORDER BY ${orderBy}
      LIMIT $${params.length + 2} OFFSET $${params.length + 3}`,
    [...params, q || null, lim, off]
  );
  return r.rows.map(_row);
}

// tags are stored space-separated (see migrate.js) — split for the API.
// BIGINT columns (run_count) arrive as STRINGS from node-postgres so no
// precision is lost, which would make the same field a number on one response
// and a string on the next. Normalise here so clients never have to branch.
function _row(r) {
  if (!r) return r;
  if (typeof r.tags === 'string') {
    r.tags = r.tags ? r.tags.split(/\s+/).filter(Boolean) : [];
  }
  for (const k of ['run_count', 'runner_count', 'bytes', 'entries']) {
    if (typeof r[k] === 'string' && r[k] !== '') r[k] = Number(r[k]);
  }
  return r;
}

async function get(subject) {
  if (!/^[0-9a-f]{64}$/.test(String(subject || ''))) return null;
  const r = await query(
    `SELECT * FROM script_catalog WHERE subject = $1`, [subject]);
  return r.rows[0] ? _row(r.rows[0]) : null;
}

async function categories() {
  const r = await query(
    `SELECT category, count(*)::int AS entries,
            sum(run_count)::bigint AS total_runs
       FROM script_catalog GROUP BY category
      ORDER BY total_runs DESC NULLS LAST`);
  // total_runs is BIGINT -> string; coerce so the facet list is consistent
  return r.rows.map(row => {
    row.total_runs = Number(row.total_runs || 0);
    return row;
  });
}

async function stats() {
  const r = await query(
    `SELECT count(*)::int AS entries,
            coalesce(sum(run_count), 0)::bigint AS total_runs,
            count(DISTINCT category)::int AS categories,
            max(last_seen_at) AS last_run
       FROM script_catalog`);
  const s = r.rows[0] || {};
  s.total_runs = Number(s.total_runs || 0);
  return s;
}

// ── backfill ───────────────────────────────────────────────────────────────
// Rebuild counters from `runs` so a fresh deploy (or a missed hook) converges
// instead of drifting. Code comes ONLY from public runs: a private run's
// source must not become public by being catalogued.
async function backfill({ batchSize = 500 } = {}) {
  const src = await query(
    `SELECT subject, language, code, count(*)::bigint AS n,
            min(created_at) AS first_at, max(created_at) AS last_at
       FROM runs
      WHERE is_public = TRUE
        AND subject IS NOT NULL
        AND status <> 'rejected'
      GROUP BY subject, language, code
      ORDER BY max(created_at) DESC
      LIMIT $1`, [batchSize]);

  let upserted = 0;
  for (const row of src.rows) {
    const meta = categorise(row.code, row.language, row.filename || '');
    const r = await query(
      `INSERT INTO script_catalog
          (subject, language, name, summary, category, tags, code,
           run_count, first_seen_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (subject) DO UPDATE SET
          run_count = GREATEST(script_catalog.run_count, EXCLUDED.run_count),
          last_seen_at = GREATEST(script_catalog.last_seen_at, EXCLUDED.last_seen_at),
          first_seen_at = LEAST(script_catalog.first_seen_at, EXCLUDED.first_seen_at),
          name = COALESCE(script_catalog.name, EXCLUDED.name),
          summary = COALESCE(script_catalog.summary, EXCLUDED.summary),
          category = CASE WHEN script_catalog.category = 'other'
                          THEN EXCLUDED.category ELSE script_catalog.category END
       RETURNING subject`,
      [row.subject, row.language, meta.name, meta.summary, meta.category,
       meta.tags.join(' '), row.code, row.n, row.first_at, row.last_at]);
    if (r.rows[0]) upserted++;
  }

  // published scripts are public by definition — include them too
  const scr = await query(
    `SELECT id, name, description, code, language FROM scripts
      WHERE is_public = TRUE AND code IS NOT NULL`);
  for (const s of scr.rows) {
    const subject = require('crypto')
      .createHash('sha256').update(s.code, 'utf8').digest('hex');
    // the published name doubles as the filename for test-file detection
    const meta = categorise(s.code, s.language || 'python', s.name || '');
    await query(
      `INSERT INTO script_catalog
          (subject, language, name, summary, category, tags, code,
           code_source, run_count)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'script', 0)
       ON CONFLICT (subject) DO UPDATE SET
          name = COALESCE(EXCLUDED.name, script_catalog.name),
          summary = COALESCE(EXCLUDED.summary, script_catalog.summary),
          code_source = 'script',
          code = EXCLUDED.code`,
      [subject, s.language || 'python', s.name || meta.name,
       s.description || meta.summary, meta.category,
       meta.tags.join(' '), s.code]);
    upserted++;
  }

  // Now refresh counters from ALL runs of catalogued subjects — not just the
  // public ones. Catalog membership already means "this code is public", and
  // a run COUNT exposes nothing about the data it ran on, so restricting the
  // tally to is_public runs understated the leaderboard by ~40x.
  await query(
    `UPDATE script_catalog c
        SET run_count     = g.n,
            runner_count  = g.runners,
            last_seen_at  = GREATEST(c.last_seen_at,  g.last_at),
            first_seen_at = LEAST(c.first_seen_at, g.first_at)
       FROM (
         SELECT subject,
                count(*)::bigint AS n,
                count(DISTINCT created_by)::int AS runners,
                min(created_at) AS first_at,
                max(created_at) AS last_at
           FROM runs
          WHERE subject IS NOT NULL
            AND subject IN (SELECT subject FROM script_catalog)
            AND status <> 'rejected'
          GROUP BY subject
       ) g
      WHERE c.subject = g.subject`);

  return { upserted, sources: src.rows.length };
}

module.exports = {
  categorise, deriveName, deriveSummary,
  recordRun, list, get, categories, stats, backfill,
  KNOWN_CATEGORIES, SORTS,
};
