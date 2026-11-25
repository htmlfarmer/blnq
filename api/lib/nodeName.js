// api/lib/nodeName.js — human-readable node names.
//
// WHY
// `worker_2d4a5630452c` identifies nothing: you cannot tell two apart in a
// log, a leaderboard or a support ticket, and it says nothing about the
// machine. A name built from the hostname does — `yalla-nur` tells you which
// box AND gives it a personality people remember.
//
// SELECTION POLICY (deliberate, please keep it)
// The words are virtues and natural concepts from Islamic/Arabic, Sanskrit
// and Pali traditions — light, trust, power, community, machine. They are NOT
// divine figures, prophets or the Buddha. Naming a server after a deity would
// be irreverent; naming it after the quality it aspires to is affectionate.
// If a word does not read as a respectful compliment to its tradition, drop it.
//
// DETERMINISM
// The word is derived from the machine id, not chosen at random, so the same
// box gets the same name across re-registers, reinstalls and restarts. The
// hostname part is sanitised (DNS labels allow [a-z0-9-] only) because this
// string is used in URLs and as a database key.

const crypto = require('crypto');

const WORDS = [
  // Arabic / Islamic
  'nur',      // light
  'ilm',      // knowledge
  'hikma',    // wisdom
  'amanah',   // trustworthiness — the quality the trust layer is built on
  'shams',    // sun
  'qamar',    // moon
  'najm',     // star
  'rizq',     // provision — apt for a node that donates resources
  'baraka',   // blessing
  'salam',    // peace
  'shura',    // consultation — apt for a quorum
  'ijma',     // consensus — apt for validators agreeing
  'sabr',     // patience
  'fajr',     // dawn
  'safar',    // journey
  'hifz',     // preservation
  // Sanskrit
  'yantra',   // machine — apt, literally
  'shakti',   // power — apt for compute
  'karma',    // action — apt for jobs
  'prana',    // life-force
  'gyana',    // knowledge
  'vidya',    // learning
  'siddhi',   // attainment
  'mandala',  // cosmos
  'chakra',   // wheel
  'surya',    // sun
  'chandra',  // moon
  'vayu',     // wind
  'agni',     // fire
  'dharma',   // order
  'tej',      // radiance
  'veer',     // valour
  // Pali / Buddhist
  'sangha',   // community — apt for a network
  'bodhi',    // awakening
  'metta',    // kindness
  'dana',     // generosity — apt for volunteering compute
  'sutra',    // thread — apt for a data stream
  'mudra',    // seal
  'stupa',    // mound
  'zen',      // stillness
  'lotus',    // purity
  'nirvana',  // calm
  'prajna',   // wisdom
  'samadhi',  // focus
  'sila',     // ethics
  'piti',     // delight
  'upeka',    // equanimity
];

/** Sanitise a hostname into a DNS/URL-safe label. */
function slug(hostname) {
  const s = String(hostname || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return s || 'node';
}

/**
 * Deterministic node name: `<hostname>-<word>`.
 *
 * @param {string} hostname  machine hostname (required by /register)
 * @param {string} [hwId]    stable machine id — disambiguates two boxes that
 *                           happen to share a hostname
 * @returns {string}         e.g. "yalla-nur"
 */
function nodeName(hostname, hwId) {
  const seed = String(hwId || hostname || '');
  const h = crypto.createHash('sha256').update(seed).digest();
  const word = WORDS[((h[0] << 8) | h[1]) % WORDS.length];
  return `${slug(hostname)}-${word}`;
}

/**
 * Mint a unique id, appending a counter if the name is already taken by a
 * DIFFERENT registration. Without this, two boxes called "ubuntu" could derive
 * the same id and the ON CONFLICT clause would silently overwrite one with the
 * other — two machines sharing one row, each clobbering the other's heartbeat.
 *
 * @param {(sql: string, params: any[]) => Promise<{rows: any[]}>} query
 */
async function mintWorkerId(query, hostname, hwId, authToken) {
  const base = nodeName(hostname, hwId);
  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
    const clash = await query(
      'SELECT auth_token FROM workers WHERE worker_id = $1', [candidate]);
    // no clash, or it is OUR row (same token) — safe to take
    if (!clash.rows.length || clash.rows[0].auth_token === authToken) {
      return candidate;
    }
  }
  // pathological: fall back to the old scheme rather than loop forever
  return `worker_${crypto.randomBytes(6).toString('hex')}`;
}

module.exports = { nodeName, slug, WORDS, mintWorkerId };
