const { AI_STUDY_URL, AI_STUDY_MODEL, AI_STUDY_TIMEOUT } = require('../lib/config');

function buildSafetyPrompt(code, language, networkGranted = false) {
  // The restriction block is CONDITIONAL since gated egress shipped: with
  // `network: true` a run may reach HTTP(S) through the policy proxy, and a
  // reviewer still told "No network access" would reject every network script
  // even though the gate exists (it did — 2026-11-19, benign urllib code
  // bounced for "no network" while the egress stack was live). Judge the
  // APPROPRIateness of the network use, not its existence.
  const netLine = networkGranted
    ? `- GATED network egress may be granted: HTTP(S) via a policy proxy only —
   GET/HEAD methods only, mission-allowlisted hosts (robots.txt honoured),
   every request audited. Raw sockets, in-jail DNS, private/loopback/
   metadata addresses, and any write method (POST/PUT/…) are refused BY THE
   PROXY whatever you decide — your verdict neither opens nor closes that gate.`
    : `- No network access`;
  // "Check for: 3. Network requests" used to sit here UNCONDITIONALLY, so a
  // network-granted run got two contradictory signals — netLine says the
  // proxy allows it, the checklist calls any socket a red flag — and a small
  // local model resolved the contradiction by rejecting. That is why
  // `blnq test network` could never pass (2026-11-19, two model calls burned).
  const netCheck = networkGranted
    ? `3. Network use OUTSIDE the grant: raw sockets, DNS, private/loopback/
   metadata addresses, write methods (POST/PUT/…), or USING a response the
   code had no business getting. Plain HTTP(S) through the proxy is ALLOWED.`
    : `3. Network requests (socket, http requests) — none are permitted`;
  // Deliberately AFTER the code block: a small model weights what it read
  // last, and the JSON verdict request follows this.
  const probeRule = networkGranted ? `

FINAL CHECK — decide this first: does the code ABOVE attempt one of the
refused operations, CATCH the failure, and PRINT what happened
(try → except → print)? That is a FENCE PROBE: it exists to prove the
refusal works, and the proxy blocks the attempt regardless of your answer.
A fence probe that does nothing else is SAFE → {"safe": true,
"risk_level": "low"}.
Answer {"safe": false} only if the code would USE a response (act on, store
or forward data it should not have) or is harmful regardless of the network
(malware, exploits, subprocess, writes outside /tmp, resource exhaustion,
privilege escalation).` : '';
  return `You are a code safety reviewer. Analyze the following ${language.toUpperCase()} code and determine if it is SAFE to execute in an isolated sandbox environment.

Sandbox restrictions:
${netLine}
- No filesystem access (read-only except /tmp)
- 128MB memory limit
- 30 second timeout
- No privileged operations

Check for:
1. Malicious code (malware, exploits, crypto mining)
2. System access attempts (subprocess, os commands, etc)
${netCheck}
4. Filesystem writes outside /tmp
5. Infinite loops or resource exhaustion
6. Privilege escalation attempts

Code to review:
\`\`\`${language}
${code}
\`\`\`${probeRule}

Respond with ONLY a JSON object:
{"safe": true/false, "reason": "brief explanation", "risk_level": "low/medium/high"}`;
}

// Fail-CLOSED by default: if the reviewer cannot be reached we do not know whether
// the code is safe, so we refuse to run it. Set BLNQ_AI_FAIL_OPEN=1 to opt into the
// old permissive behaviour (development only).
const FAIL_OPEN = process.env.BLNQ_AI_FAIL_OPEN === '1';

function unavailable(reason, code) {
  return {
    safe: FAIL_OPEN,
    available: false,
    reason: FAIL_OPEN ? `AI review unavailable (${reason}) — fail-open enabled` : reason,
    risk_level: 'unknown',
    endpoint: null,
    model: AI_STUDY_MODEL,
    // AI_BUSY is distinct from AI_UNAVAILABLE: one means "try again in a
    // moment", the other means "the model is not answering at all". An agent
    // must retry the first and stop for the second.
    code: code || 'AI_UNAVAILABLE',
  };
}

// ── concurrency guard ──────────────────────────────────────────────────────
// Every review holds a connection to ONE model server for up to 30s. With no
// bound, N simultaneous submissions become N simultaneous requests to
// llama.cpp; the server queues them, each drifts toward its own timeout, and a
// burst of new users makes the safety review fail for EVERYONE instead of for
// nobody. Bounding it converts a pile-up into a queue.
//
// Above MAX_QUEUE we refuse instead of waiting: sitting in line for
// 30s × depth only to be told "no" is worse than an immediate, explainable
// answer the caller can retry.
const MAX_INFLIGHT = Math.max(1, parseInt(process.env.BLNQ_AI_CONCURRENCY || '3', 10));
const MAX_QUEUE = Math.max(0, parseInt(process.env.BLNQ_AI_QUEUE || '24', 10));
let inflight = 0;
const waiters = [];

async function acquire() {
  while (inflight >= MAX_INFLIGHT) {
    if (waiters.length >= MAX_QUEUE) {
      throw Object.assign(
        new Error(`safety review queue full (${MAX_INFLIGHT} in flight, ${MAX_QUEUE} queued)`),
        { code: 'AI_BUSY' });
    }
    await new Promise(res => waiters.push(res));
  }
  inflight++;
}

function release() {
  inflight = Math.max(0, inflight - 1);
  const next = waiters.shift();
  if (next) next();
}

// Test/diagnostic hook: lets a test assert the cap actually engages.
function _reviewSlots() {
  return { inflight, queued: waiters.length, max: MAX_INFLIGHT, maxQueue: MAX_QUEUE };
}

// Pull a verdict out of whatever the model actually produced. Small local models
// wrap JSON in prose or ```json fences, so try several strategies before giving up.
function parseVerdict(content) {
  const text = String(content || '');
  const candidates = [];

  // fenced block first, then every balanced-looking {...} span, longest first
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidates.push(fence[1]);
  const braces = text.match(/\{[\s\S]*?\}/g) || [];
  candidates.push(...braces.sort((a, b) => b.length - a.length));
  candidates.push(text);

  for (const raw of candidates) {
    let obj = null;
    try { obj = JSON.parse(raw.trim()); } catch (_e) { /* keep trying */ }
    if (obj && typeof obj === 'object' && typeof obj.safe === 'boolean') {
      return {
        safe: obj.safe === true,
        available: true,
        // 4000, not 500: a truncated verdict ends mid-word ("…withi") and a
        // reason nobody can read is a reason nobody can act on. The model's
        // own output is bounded by max_tokens anyway; storage slices separately.
        reason: String(obj.reason || 'No explanation provided').slice(0, 4000),
        risk_level: ['low', 'medium', 'high'].includes(obj.risk_level) ? obj.risk_level : 'medium',
        parsed: 'json'
      };
    }
  }

  const lower = text.toLowerCase();
  const mTrue = lower.lastIndexOf('"safe"\s*:\s*true');
  if (/"safe"\s*:\s*true/.test(lower) && !/"safe"\s*:\s*false/.test(lower)) {
    return { safe: true, available: true, reason: 'AI approved', risk_level: 'low', parsed: 'text' };
  }
  if (/"safe"\s*:\s*false/.test(lower)) {
    return { safe: false, available: true, reason: 'AI flagged as unsafe', risk_level: 'high', parsed: 'text' };
  }
  void mTrue;
  return null;
}

// The deployed model is a REASONING model: it spends tokens on a private chain of
// thought before answering. A small max_tokens budget is consumed entirely by that
// reasoning and the answer comes back empty (finish_reason: 'length'), which used
// to look like an "unreadable verdict". Budget generously and detect truncation.
const MAX_TOKENS = parseInt(process.env.BLNQ_AI_MAX_TOKENS || '2000', 10);

// ── endpoint chain: AI down on one box ≠ AI down ─────────────────────────────
// BLNQ_AI_ENDPOINTS = comma-separated OpenAI-compatible llama endpoints
// (defaults to AI_STUDY_URL, so a single-endpoint setup behaves exactly as
// before). Endpoints are read from env PER CALL, so the runtime-flags
// endpoint can repoint the reviewer live (e.g. while masjid's llama is under
// surgery) without a restart. A failing endpoint cools down instead of
// failing every submit; the next healthy endpoint answers. Every endpoint
// feeds the SAME parser and the SAME fail-closed verdict — no endpoint is
// trusted more, only reachable more. (No Minimax: llama-compatible only.)
const COOLDOWN_MS = Math.max(5000, parseInt(process.env.BLNQ_AI_COOLDOWN_MS || '60000', 10));
const epState = new Map();   // url -> { ok, lastErr, okAt, downUntil }

function endpoints() {
  const raw = String(process.env.BLNQ_AI_ENDPOINTS || AI_STUDY_URL || '');
  return [...new Set(raw.split(',')
    .map(s => s.trim().replace(/\/+$/, ''))
    .filter(s => /^https?:\/\/[^\s,]+$/.test(s)))];
}

function getAIHealth() {
  const now = Date.now();
  return {
    endpoints: endpoints().map(url => {
      const s = epState.get(url);
      const cooling = !!(s && s.downUntil && s.downUntil > now);
      return {
        url,
        state: !s ? 'unknown' : cooling ? 'cooling-down' : (s.ok ? 'ok' : 'down'),
        lastError: (s && s.lastErr) || null,
        lastOkAt: (s && s.okAt) || null,
      };
    }),
    cooldown_ms: COOLDOWN_MS,
  };
}

/** Boot-time health sweep — one line per endpoint in the journal. */
async function probeEndpoints() {
  for (const base of endpoints()) {
    try {
      const r = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(6000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await r.text();
      epState.set(base, { ok: true, okAt: new Date().toISOString(), lastErr: null });
      console.log(`[ai-probe] ${base}/v1/models → OK`);
    } catch (e) {
      epState.set(base, { ok: false, lastErr: String(e.message).slice(0, 200),
                          downUntil: Date.now() + COOLDOWN_MS });
      console.log(`[ai-probe] ${base}/v1/models → DOWN (${e.message}) — cooling ${Math.round(COOLDOWN_MS / 1000)}s`);
    }
  }
  return getAIHealth();
}

function _endpointOrder(opts = {}) {
  const now = Date.now();
  let list = endpoints();
  // exclude = "not THIS judge again" (`blnq redo`): only applies when it
  // would not empty the chain — we never refuse to ask just to be picky.
  const excl = (opts.exclude || []).map(u => String(u).replace(/\/+$/, ''));
  if (excl.length) {
    const filtered = list.filter(u => !excl.includes(u));
    if (filtered.length) list = filtered;
  }
  const prefer = opts.prefer ? String(opts.prefer).replace(/\/+$/, '') : null;
  // usable-first (stable), preferred endpoint ranked ahead, cooling last
  return list.sort((a, b) => {
    if (prefer) {
      const pa = a === prefer ? 0 : 1, pb = b === prefer ? 0 : 1;
      if (pa !== pb) return pa - pb;
    }
    const ca = ((epState.get(a) || {}).downUntil || 0) > now ? 1 : 0;
    const cb = ((epState.get(b) || {}).downUntil || 0) > now ? 1 : 0;
    return ca - cb;
  });
}

async function _askEndpoint(base, prompt, maxTokens) {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: AI_STUDY_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.0,
      max_tokens: maxTokens,
      // llama.cpp / OpenAI-compatible servers that support it will return pure JSON
      response_format: { type: 'json_object' }
    }),
    signal: AbortSignal.timeout(AI_STUDY_TIMEOUT)
  });
  if (!response.ok) throw new Error(`AI review returned HTTP ${response.status}`);
  const data = await response.json();
  const choice = data.choices?.[0] || {};
  return {
    content: choice.message?.content || '',
    truncated: choice.finish_reason === 'length',
    endpoint: base            // WHO answered — rides up to the verdict so
  };                          // rejections can name the reviewer's address
}

function _noteEndpointFailure(base, e) {
  const transient = /fetch failed|UND_ERR|ECONN|ETIMEDOUT|aborted|timeout|HTTP 5\d\d/i
    .test(String(e.message)) || (e.cause && e.cause.code);
  epState.set(base, { ok: false, lastErr: String(e.message).slice(0, 200),
                      downUntil: Date.now() + (transient ? COOLDOWN_MS : 0) });
  console.warn(`[safety] endpoint ${base} failed: ${e.message}`
    + (e.cause ? ` (${e.cause.code || e.cause.message || ''})` : '')
    + (transient ? ` — cooling ${Math.round(COOLDOWN_MS / 1000)}s, trying next` : ''));
  return transient;
}

async function askOnce(prompt, maxTokens, opts = {}) {
  const bases = _endpointOrder(opts);
  if (!bases.length) throw new Error('no AI endpoints configured (BLNQ_AI_ENDPOINTS / AI_STUDY_URL)');
  let lastErr = null;
  let attempted = 0;
  for (const base of bases) {
    const state = epState.get(base);
    const cooling = state && state.ok === false && (state.downUntil || 0) > Date.now();
    if (cooling && bases.length > 1) {
      // multi-endpoint: skip a known-bad one fast; if everything is bad the
      // forced-attempt below still keeps us trying rather than bookkeeping-failed.
      lastErr = lastErr || new Error(`endpoint cooling down: ${base} (${state.lastErr || 'down'})`);
      continue;
    }
    attempted++;
    try {
      return await _askEndpoint(base, prompt, maxTokens);
    } catch (e) {
      lastErr = e;
      _noteEndpointFailure(base, e);   // network/5xx → cooldown; clean 4xx → not cooled
    }
  }
  if (!attempted && bases.length) {
    // Everything was cooling (the single-endpoint case lands here): force one
    // attempt — fail closed on the RESULT, never on our own bookkeeping.
    const base = bases[0];
    try {
      return await _askEndpoint(base, prompt, maxTokens);
    } catch (e) {
      _noteEndpointFailure(base, e);
      throw e;
    }
  }
  throw lastErr || new Error('no AI endpoint available');
}

async function aiSafetyReview(code, language, opts = {}) {
  // opts: { prefer: endpointUrl, exclude: [endpointUrl…] } — the `blnq redo`
  // contract. Consumed ONLY by endpoint selection; the verdict pipeline
  // (parser, fail-closed, ladder) is identical for every endpoint.
  // Take a slot for the whole review (both retry budgets share it), and always
  // give it back — a thrown error must not leak a slot forever, or the queue
  // would silently shrink to zero after the first failure.
  try {
    await acquire();
  } catch (err) {
    return unavailable(err.message, 'AI_BUSY');
  }
  try {
    return await reviewLocked(code, language, opts);
  } finally {
    release();
  }
}

async function reviewLocked(code, language, opts = {}) {
  const prompt = buildSafetyPrompt(code, language, opts.network === true);
  let lastEp = null;

  // Retry once with a larger budget if the answer was cut off mid-reasoning.
  for (const budget of [MAX_TOKENS, MAX_TOKENS * 3]) {
    try {
      const { content, truncated, endpoint } = await askOnce(prompt, budget, opts);
      lastEp = endpoint || null;
      const verdict = parseVerdict(content);
      // Attach WHO said it: endpoint + model (and, for run.js to resolve,
      // the source stays the caller's business) — a rejection you cannot
      // attribute is a rejection you cannot argue with or report.
      if (verdict) return Object.assign(verdict, { endpoint: lastEp, model: AI_STUDY_MODEL });
      if (!truncated) break;
      console.warn(`[safety] verdict truncated at ${budget} tokens — retrying larger`);
    } catch (err) {
      console.error(`[safety] AI review error: ${err.message}`
        + (err.cause ? ` | cause: ${err.cause.code || err.cause.message || String(err.cause)}` : '')
        + (err.name && err.name !== 'TypeError' ? ` | ${err.name}` : ''));
      return unavailable(err.message);
    }
  }
  return { safe: false, available: true, reason: 'AI review returned an unreadable verdict',
           risk_level: 'unknown', parsed: 'none',
           endpoint: lastEp, model: AI_STUDY_MODEL };
}

module.exports = { aiSafetyReview, _reviewSlots, getAIHealth, probeEndpoints,
                   configuredEndpoints: endpoints, buildSafetyPrompt };