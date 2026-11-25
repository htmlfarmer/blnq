// api/lib/wire.js — tolerant reading of peer packets (hivv.org today, others later).
//
// WHY THIS EXISTS
// ───────────────
// callScanSource used to read fifteen fields by their EXACT snake_case names.
// That is fine until a peer renames one: the field then reads as `null`, the
// signature path silently falls back to hub-signing, and nobody finds out until
// a quorum mysteriously stops forming. A rename must degrade LOUDLY, not
// quietly.
//
// WHAT IT DOES
//   * pick()       — tries an ordered list of accepted spellings (current
//                    spelling first, then documented aliases)
//   * normalise()  — principal ids are accepted under any contract-legal
//                    prefix (current or legacy) for READING; verification still
//                    enforces the contract, so tolerance here cannot weaken it
//   * report()     — fields present in the packet that we did NOT consume are
//                    surfaced, so a peer adding something new shows up in logs
//                    instead of vanishing
//
// COMPATIBILITY POLICY
//   Reading is permissive; verification is strict. We accept what a peer sends
//   so we can report precisely what we could not use — but an envelope that
//   fails lib/attest.js verification is still rejected, whatever spelling it
//   arrived in.

const {
  PRINCIPAL_PREFIX,
  LEGACY_PRINCIPAL_PREFIX,
  isKnownPrincipalId,
} = require('./attestation-contract');

// Ordered: current spelling first, aliases after. Only genuinely EQUIVALENT
// names belong here — `risk` (verdict severity) and `risk_level` (scale) are
// different fields in hivv's packet and must never be aliased to each other.
const SCAN_ALIASES = {
  verdict:        ['verdict', 'result', 'safety_verdict'],
  statement:      ['statement', 'summary', 'description'],
  risk:           ['risk', 'severity'],
  reasons:        ['reasons', 'flags', 'issues'],
  model:          ['model', 'scanner_model'],
  signature:      ['signature', 'sig'],
  publicKey:      ['public_key', 'publicKey', 'signing_key'],
  principalId:    ['principal_id', 'principalId', 'issuer', 'principal'],
  envelope:       ['envelope', 'attestation', 'payload'],
  riskScore:      ['risk_score', 'riskScore', 'score'],
  riskLevel:      ['risk_level', 'riskLevel'],
  reviewedAt:     ['reviewed_at', 'reviewedAt', 'scanned_at', 'scannedAt'],
  // hivv sends both an epoch and a derived YYYY-MM-DD; consuming the latter
  // keeps it out of the "unknown fields" log, which is reserved for fields we
  // have genuinely never seen.
  reviewedDate:   ['reviewed_date', 'reviewedDate'],
  reviewerName:   ['reviewer_name', 'reviewerName'],
  reviewerSystem: ['reviewer_system', 'reviewerSystem', 'system'],
  commands:       ['commands', 'executed_commands'],
  mostUsed:       ['most_used_commands', 'mostUsedCommands', 'frequent_commands'],
  files:          ['files', 'touched_files'],
  network:        ['network', 'network_access'],
  risks:          ['risks', 'findings'],
  prescreen:      ['prescreen', 'prescreen_flags', 'hard_flags'],
  signed:         ['signed', 'is_signed'],
};

/**
 * Read the first present, non-null spelling of `key`.
 *
 * @param {object} obj      packet
 * @param {string} key      canonical key in SCAN_ALIASES
 * @param {object} [opts]
 * @param {*}      [opts.fallback]    returned when nothing matches
 * @param {boolean}[opts.required]    throw instead of returning fallback
 * @param {Array}  [opts.seen]        collect every spelling that was tried
 * @returns {*} the value, or fallback
 */
function pick(obj, key, opts = {}) {
  const names = SCAN_ALIASES[key] || [key];
  const seen = opts.seen;
  for (const n of names) {
    if (seen) seen.push(n);
    if (obj && obj[n] !== undefined && obj[n] !== null) return obj[n];
  }
  if (opts.required) {
    const where = opts.where ? ` in ${opts.where}` : '';
    throw new Error(
      `peer packet missing "${key}"${where} — tried: ${names.join(', ')}`);
  }
  return opts.fallback === undefined ? null : opts.fallback;
}

/**
 * Accept a principal id under ANY contract-legal prefix.
 *
 * Returns { id, prefix, legacy, known } rather than a bare string: callers
 * that only need to DISPLAY or STORE the id take `.id`, while callers that
 * must decide whether it is current get `.legacy`.
 *
 * A value the contract has never legalised is returned unchanged with
 * known:false — so a future prefix change shows up instead of being coerced
 * into something that looks valid.
 */
function normalisePrincipalId(value) {
  const raw = String(value == null ? '' : value).trim();
  const m = /^([a-z][a-z0-9]{0,15})_([0-9a-f]{32})$/.exec(raw);
  if (!m) return { id: raw, prefix: null, legacy: false, known: false };
  // The regex captures the prefix WITHOUT its separator, while the contract
  // carries it ("hivv_"). Comparing them directly made every current id read
  // as unknown — so compare with the separator re-attached.
  const [full, bare, hex] = m;
  const prefix = bare + '_';
  const known = prefix === PRINCIPAL_PREFIX || prefix === LEGACY_PRINCIPAL_PREFIX;
  // Read-time canonicalisation: show the id the contract currently issues,
  // but keep the original so callers can log the discrepancy.
  return {
    id: known && prefix !== PRINCIPAL_PREFIX ? PRINCIPAL_PREFIX + hex : raw,
    original: raw,
    prefix,
    legacy: prefix === LEGACY_PRINCIPAL_PREFIX,
    known,
    fingerprint: hex,
  };
}

/** Which fields arrived that we do not consume? (forward-compatibility signal) */
function unknownFields(raw, consumedSpellings) {
  if (!raw || typeof raw !== 'object') return [];
  const known = new Set(consumedSpellings);
  return Object.keys(raw).filter(k => !known.has(k));
}

const ALL_SPELLINGS = () => {
  const out = new Set();
  for (const list of Object.values(SCAN_ALIASES)) for (const n of list) out.add(n);
  return out;
};

/**
 * Normalise a whole scan packet.
 *
 * @returns {{core: object, crypto: object, meta: object, unknown: string[]}}
 *   core   — verdict/statement/risk (what parseVerdict needs)
 *   crypto — signature/publicKey/principalId/envelope (the relay path)
 *   meta   — provenance: model, reviewer, timings, commands
 */
function normaliseScanPacket(raw) {
  const seen = [];
  const get = (k, o = {}) => pick(raw, k, { ...o, seen });

  const principal = normalisePrincipalId(get('principalId'));

  const core = {
    verdict: String(get('verdict', { fallback: '' }) || '').toLowerCase(),
    statement: String(get('statement', { fallback: '' }) || '').trim(),
    risk: String(get('risk', { fallback: '' }) || '').toLowerCase(),
    reasons: (() => { const r = get('reasons'); return Array.isArray(r) ? r.slice(0, 8) : []; })(),
  };

  const crypto_ = {
    signature: get('signature'),
    publicKey: get('publicKey'),
    principalId: principal.id,
    principalMeta: principal,
    envelope: get('envelope'),
  };

  const asInt = v => (Number.isSafeInteger(v) ? v : null);
  const meta = {
    model: get('model'),
    riskScore: asInt(get('riskScore')),
    riskLevel: get('riskLevel'),
    reviewedAt: asInt(get('reviewedAt')),
    reviewedDate: get('reviewedDate'),
    reviewerName: get('reviewerName'),
    reviewerSystem: get('reviewerSystem'),
    commands: (() => { const c = get('commands'); return Array.isArray(c) ? c : []; })(),
    mostUsed: (() => { const c = get('mostUsed'); return Array.isArray(c) ? c : []; })(),
    files: get('files'),
    network: get('network'),
    risks: get('risks'),
    prescreen: (() => { const p = get('prescreen'); return Array.isArray(p) ? p : []; })(),
    signed: Boolean(get('signed')),
  };

  return {
    core, crypto: crypto_, meta,
    unknown: unknownFields(raw, ALL_SPELLINGS()),
    spellings: seen,
  };
}

module.exports = {
  SCAN_ALIASES,
  pick,
  normalisePrincipalId,
  normaliseScanPacket,
  unknownFields,
  ALL_SPELLINGS,
};
