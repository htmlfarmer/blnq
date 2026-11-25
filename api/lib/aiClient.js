// api/lib/aiClient.js — single client for the local inference server.
//
// The deployed model server is llama.cpp / llama-server, which speaks the
// OpenAI-compatible API (`POST /v1/chat/completions`). Ollama speaks a different
// shape (`POST /api/generate`). The study endpoints used to hardcode the Ollama
// path, which 404s against the real server, so every AI Study silently failed.
// Pick the dialect with AI_STUDY_API=openai|ollama (default: openai).

const { AI_STUDY_URL, AI_STUDY_MODEL, AI_STUDY_TIMEOUT } = require('./config');

const API = (process.env.AI_STUDY_API || 'openai').toLowerCase();
const base = AI_STUDY_URL.replace(/\/+$/, '');

function endpoint() {
  return API === 'ollama' ? `${base}/api/generate` : `${base}/v1/chat/completions`;
}

function bodyFor(prompt, { stream = false, temperature = 0.7, maxTokens = null } = {}) {
  if (API === 'ollama') {
    return {
      model: AI_STUDY_MODEL,
      prompt,
      stream,
      options: { temperature, ...(maxTokens ? { num_predict: maxTokens } : {}) }
    };
  }
  return {
    model: AI_STUDY_MODEL,
    stream,
    temperature,
    ...(maxTokens ? { max_tokens: maxTokens } : {}),
    messages: [{ role: 'user', content: prompt }]
  };
}

async function post(prompt, opts) {
  return fetch(endpoint(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyFor(prompt, opts)),
    signal: AbortSignal.timeout(opts.timeout || AI_STUDY_TIMEOUT)
  });
}

// Non-streaming: resolves to the assistant text ('' on any failure).
async function complete(prompt, opts = {}) {
  const res = await post(prompt, { ...opts, stream: false });
  if (!res.ok) throw new Error(`AI request failed: HTTP ${res.status}`);
  const data = await res.json();
  return API === 'ollama'
    ? (data.response || '')
    : (data.choices?.[0]?.message?.content || '');
}

// Streaming: yields text deltas, then returns the full text.
async function stream(prompt, onDelta, opts = {}) {
  const res = await post(prompt, { ...opts, stream: true });
  if (!res.ok || !res.body) throw new Error(`AI request failed: HTTP ${res.status}`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let full = '';
  let buf = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() || '';                 // keep the partial line
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      const payload = line.startsWith('data:') ? line.slice(5).trim() : line;
      if (!payload || payload === '[DONE]') continue;
      let parsed;
      try { parsed = JSON.parse(payload); } catch { continue; }
      const delta = API === 'ollama'
        ? (parsed.response || '')
        : (parsed.choices?.[0]?.delta?.content || parsed.choices?.[0]?.message?.content || '');
      if (delta) {
        full += delta;
        try { onDelta(delta); } catch { /* client went away */ }
      }
    }
  }
  return full;
}

module.exports = { complete, stream, endpoint, API, model: AI_STUDY_MODEL };
