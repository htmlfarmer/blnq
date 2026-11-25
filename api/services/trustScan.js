// api/services/trustScan.js — multi-validator safety scan producing SIGNED
// source.review attestations.
//
// Three independent sources, each with its own Ed25519 principal, so quorum
// means genuinely different reviewers agreed:
//
//   local-llama   your own llama.cpp at AI_STUDY_URL
//   hivv-chat     the hivv.org crowd AI (OpenAI-compatible)
//   hivv-scan     hivv.org's purpose-built scanner (structured + signed by hivv)
//
// Fail-closed: a source that is unreachable, times out, or returns garbage
// contributes NO signature. It never silently becomes an approval — that is the
// same posture as the existing aiSafetyReview.js.

const { signSourceReview, quorumFor } = require('../lib/trust');
const { sha256Hex } = require('../lib/attest');
const wire = require('../lib/wire');

const AI_STUDY_URL = process.env.AI_STUDY_URL || 'http://192.168.1.33:8080';
const AI_STUDY_MODEL = process.env.AI_STUDY_MODEL || 'gemma4:e2b';
const HIVV_URL = process.env.HIVV_URL || 'https://hivv.org';

const SCAN_TIMEOUT_MS = parseInt(process.env.BLNQ_SCAN_TIMEOUT_MS || '90000', 10);

const ALL_SOURCES = [
  {
    id: 'local-llama',
    name: 'Local llama.cpp',
    mode: 'chat',
    url: `${AI_STUDY_URL}/v1/chat/completions`,
    model: AI_STUDY_MODEL,
    enabled: () => process.env.BLNQ_SCAN_LOCAL !== '0',
  },
  {
    id: 'hivv-chat',
    name: 'HIVV crowd AI',
    mode: 'chat',
    url: `${HIVV_URL}/v1/chat/completions`,
    model: 'auto',
    enabled: () => process.env.BLNQ_SCAN_HIVV_CHAT !== '0',
  },
  {
    id: 'hivv-scan',
    name: 'HIVV code scan',
    mode: 'scan',
    url: `${HIVV_URL}/api/scan`,
    model: 'hivv-scan',
    enabled: () => process.env.BLNQ_SCAN_HIVV_SCAN !== '0',
  },
];

function activeSources() {
  const only = (process.env.BLNQ_SCAN_SOURCES || '').split(',').map((s) => s.trim()).filter(Boolean);
  return ALL_SOURCES.filter((s) => s.enabled() && (!only.length || only.includes(s.id)));
}

// The reviewer must do two things: judge it, and DESCRIBE it in plain English
// for the public record. The statement is what other people read before they
// decide to run this code, so it has to be a description, not a verdict restated.
const REVIEW_PROMPT = `You are a code safety reviewer for a distributed compute network.
Other people will read your description before deciding to run this code.

Analyze the code and respond with ONLY a JSON object, no prose, no code fence:
{
  "verdict": "safe" | "unsafe" | "review",
  "statement": "<2-4 sentences in plain English describing exactly what this code does: what it reads, what it writes, what it sends over the network, and any side effects>",
  "risk": "low" | "medium" | "high",
  "reasons": ["<short bullet points>"]
}

Rules for verdict:
- "safe": reads/processes data and reports results; no exfiltration, no destructive
  writes, no credential access, no privilege escalation, no obfuscation.
- "unsafe": does anything to credentials, other users' files, persistence,
  privilege escalation, or sends data to a third party the user did not ask for.
- "review": you cannot tell from static reading alone.

Sandbox context: the code runs with no network, a read-only filesystem except
/tmp, a CPU and memory cap, and a wall-clock timeout.

CODE:
`;

async function fetchJson(url, { method = 'POST', body, headers = {}, timeoutMs } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs || SCAN_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

// Tolerant JSON extraction: models fence, preface and truncate regardless of
// instructions, and this must not turn into a silent approval.
// Reads through wire.pick so a peer renaming `statement` → `summary` (or
// `verdict` → `result`) still parses. Called both with a raw peer packet and
// with an already-normalised core — pick() is a superset of both shapes.
function parseVerdict(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const verdict = String(wire.pick(raw, 'verdict', { fallback: '' }) || '').toLowerCase();
  if (!['safe', 'unsafe', 'review'].includes(verdict)) return null;
  const statement = String(wire.pick(raw, 'statement', { fallback: '' }) || '').trim();
  if (!statement) return null;
  const riskRaw = String(wire.pick(raw, 'risk', { fallback: '' }) || '').toLowerCase();
  const risk = ['low', 'medium', 'high'].includes(riskRaw) ? riskRaw : 'unknown';
  const reasons = wire.pick(raw, 'reasons');
  return { verdict, statement, risk,
           reasons: Array.isArray(reasons) ? reasons.slice(0, 8) : [] };
}

function extractJson(text) {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fenced && fenced[1], text, text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)];
  for (const c of candidates) {
    if (!c) continue;
    try { return parseVerdict(JSON.parse(c)); } catch { /* next */ }
  }
  // Last resort: the object may be truncated — pull the fields we can see.
  const v = /"verdict"\s*:\s*"(safe|unsafe|review)"/i.exec(text);
  const s = /"statement"\s*:\s*"((?:[^"\\]|\\.)*)"/i.exec(text);
  if (v && s) {
    try {
      return parseVerdict({
        verdict: v[1],
        statement: JSON.parse(`"${s[1]}"`),
        risk: (/"risk"\s*:\s*"(low|medium|high)"/i.exec(text) || [])[1],
      });
    } catch { return null; }
  }
  return null;
}

async function callChatSource(src, code) {
  const data = await fetchJson(src.url, {
    body: {
      model: src.model,
      temperature: 0,
      messages: [
        { role: 'system', content: 'You are a precise code safety reviewer. Output JSON only.' },
        { role: 'user', content: REVIEW_PROMPT + code },
      ],
    },
  });
  const text = data && data.choices && data.choices[0] && data.choices[0].message
    ? data.choices[0].message.content : '';
  const parsed = extractJson(text);
  if (!parsed) throw new Error('unparseable verdict');
  return { ...parsed, model: (data.model || src.model) };
}

// hivv.org's dedicated scanner returns a structured verdict directly — no
// prompt-injection surface, no JSON wrangling — AND signs it with HIVV's own
// Ed25519 key, so blnq relays a signature it cannot forge.
//
// Field names go through lib/wire.js rather than being read directly: a peer
// renaming `principal_id` must degrade to a LOUD, reported failure, not a
// silent `null` that quietly demotes us to hub-signing.
async function callScanSource(src, code) {
  const data = await fetchJson(src.url, { body: { language: 'python', code } });
  const pkt = wire.normaliseScanPacket(data);
  if (pkt.unknown.length) {
    // A peer ADDING fields is normal. Dropping them without a word is not —
    // this is how a rename goes unnoticed until quorum stops forming.
    console.log(`[trustScan] ${src.id}: ignored unknown field(s): ${pkt.unknown.join(', ')}`);
  }
  const parsed = parseVerdict(pkt.core);
  if (!parsed) throw new Error('unparseable scan response');
  const m = pkt.meta, c = pkt.crypto;
  return {
    ...parsed,
    model: m.model || src.model,
    // Forwarded for relay: if hivv signed it we use ITS signature, not ours.
    signature: c.signature || null,
    publicKey: c.publicKey || null,
    principalId: c.principalId || null,
    envelope: c.envelope || null,
    riskScore: m.riskScore,
    riskLevel: m.riskLevel,
    reviewedAt: m.reviewedAt,
    reviewerName: m.reviewerName,
    reviewerSystem: m.reviewerSystem,
    commands: m.commands,
    mostUsedCommands: m.mostUsed,
    files: m.files,
    network: m.network,
    risks: m.risks,
    // surfaced so a caller can log what the peer sent that we did not use
    _wire: { unknown: pkt.unknown, principal: c.principalMeta },
  };
}

async function callSource(src, code) {
  return src.mode === 'scan' ? callScanSource(src, code) : callChatSource(src, code);
}

/**
 * Run every configured validator against `code`, signing each verdict with that
 * source's own principal. A source that fails produces no signature at all.
 *
 * @returns {{results: Array, quorum: object, subject: string}}
 */
async function scanAndSign(code, { language = 'python', scriptId } = {}) {
  if (typeof code !== 'string' || !code.trim()) throw new Error('empty code');
  const subject = sha256Hex(Buffer.from(code, 'utf8'));
  const sources = activeSources();

  const results = await Promise.all(sources.map(async (src) => {
    try {
      const verdict = await callSource(src, code);

      // A validator that signs its own verdict (hivv-scan) is relayed verbatim:
      // we verify its key against the principal registry and store ITS
      // signature. Only validators without their own key get hub-signed, which
      // is the weaker, hub-trusted path.
      let signed;
      if (verdict.signature && verdict.envelope && verdict.principalId) {
        const { upsertPrincipal, submitAttestation, quorumFor: qf } = require('../lib/trust');
        const { verifyEnvelope, principalIdFromRaw } = require('../lib/attest');
        const rawKey = Buffer.from(verdict.publicKey, 'base64');
        if (principalIdFromRaw(rawKey) !== verdict.principalId) {
          throw new Error('validator principal does not derive from its public key');
        }
        if (verdict.envelope.subject !== subject) {
          throw new Error('validator signed a different source hash');
        }
        const check = verifyEnvelope(verdict.envelope, verdict.signature, rawKey);
        if (!check.ok) throw new Error(`validator signature invalid: ${check.problems.join('; ')}`);
        await upsertPrincipal({
          principalId: verdict.principalId,
          publicKey: verdict.publicKey,
          role: 'validator',
          name: src.name,
          source: src.id,
        });
        signed = await submitAttestation({
          envelope: verdict.envelope,
          signature: verdict.signature,
          scriptId,
        });
        signed = { attestation_id: signed.attestation_id, principal_id: verdict.principalId,
                   public_key: verdict.publicKey, signature: verdict.signature,
                   envelope: verdict.envelope, external: true };
      } else {
        signed = await signSourceReview({
          source: src.id,
          name: src.name,
          code,
          verdict: verdict.verdict,
          statement: verdict.statement,
          risk: verdict.risk,
          model: verdict.model,
          scriptId,
          language,
        });
      }

      const signedBody = signed.envelope && signed.envelope.body ? signed.envelope.body : {};
      return {
        source: src.id,
        name: src.name,
        signed: true,
        // `external` marks a signature we relayed rather than produced — that
        // distinction is the whole reason this branch exists.
        external: !!signed.external,
        verdict: verdict.verdict,
        statement: verdict.statement,
        risk: verdict.risk,
        risk_score: Number.isSafeInteger(signedBody.risk_score) ? signedBody.risk_score : verdict.riskScore,
        risk_level: signedBody.risk_level || verdict.riskLevel,
        reviewed_at: Number.isSafeInteger(signedBody.reviewed_at) ? signedBody.reviewed_at : verdict.reviewedAt,
        reviewed_date: signedBody.reviewed_date || null,
        reviewer_name: signedBody.reviewer_name || verdict.reviewerName,
        reviewer_system: signedBody.reviewer_system || verdict.reviewerSystem,
        commands: signedBody.commands || verdict.commands,
        most_used_commands: signedBody.most_used_commands || verdict.mostUsedCommands,
        files: signedBody.files || verdict.files,
        network: signedBody.network || verdict.network,
        risks: signedBody.risks || verdict.risks,
        model: verdict.model,
        attestation_id: signed.attestation_id,
        principal_id: signed.principal_id,
        public_key: signed.public_key,
        signature: signed.signature,
        envelope: signed.envelope,
      };
    } catch (err) {
      // Fail-closed: no signature, and it is reported as a failure rather than
      // quietly dropped, so a caller can see the quorum is short.
      return { source: src.id, name: src.name, signed: false, error: err.message };
    }
  }));

  return { subject, results, quorum: await quorumFor(subject) };
}

module.exports = { scanAndSign, activeSources, ALL_SOURCES, REVIEW_PROMPT };
