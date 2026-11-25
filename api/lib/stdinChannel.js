// api/lib/stdinChannel.js — per-job typed-input buffer for interactive terminals.
//
// Browser (job owner) types → POST /api/jobs/:id/stdin pushes a chunk.
// The worker holding the claim long-polls GET /api/jobs/:id/stdin and drains
// chunks into the running child's stdin. A final {eof:true} closes the input.
//
// In-memory (like the inbox): a hub restart drops queued-but-undelivered input,
// which is acceptable for a live terminal (the child keeps running; you just
// retype). Delivered-then-restart is the only lossy window.

const bus = require('./events').bus; // reuse the SSE bus to echo typed input to watchers

const channels = new Map(); // jobId -> { queue:[], waiters:[], closed:false }

function _ch(jobId) {
  let c = channels.get(jobId);
  if (!c) { c = { queue: [], waiters: [], closed: false }; channels.set(jobId, c); }
  return c;
}

// owner types a chunk (data string) or signals eof
function push(jobId, { data = '', eof = false } = {}) {
  const c = _ch(jobId);
  if (c.closed && !eof) return false;
  if (eof) {
    c.closed = true;
    c.queue.push({ eof: true });
  } else if (data) {
    c.queue.push({ data });
    if (jobId) bus.emit('job:' + jobId, { type: 'input', text: data });
  }
  const waiters = c.waiters.splice(0);
  waiters.forEach(w => w());
  return true;
}

// worker drains whatever is pending
function drain(jobId) {
  const c = _ch(jobId);
  const out = c.queue.splice(0);
  const eof = out.some(x => x.eof);
  return { chunks: out.filter(x => x.data), eof };
}

// worker waits (long-poll) for input; resolves on first push or timeout
function waitFor(jobId, waitMs) {
  return new Promise(resolve => {
    const c = _ch(jobId);
    if (c.queue.length) return resolve(drain(jobId));
    if (c.closed) return resolve({ chunks: [], eof: true });
    const timer = setTimeout(() => {
      const i = c.waiters.indexOf(wakeup);
      if (i >= 0) c.waiters.splice(i, 1);
      resolve({ chunks: [], eof: c.closed });
    }, waitMs);
    if (timer.unref) timer.unref();
    function wakeup() { clearTimeout(timer); resolve(drain(jobId)); }
    c.waiters.push(wakeup);
  });
}

function isOpen(jobId) {
  const c = channels.get(jobId);
  return !!(c && !c.closed);
}

// job finished → drop its channel
function close(jobId) {
  const c = channels.get(jobId);
  if (c) { c.closed = true; const w = c.waiters.splice(0); w.forEach(fn => fn()); }
  channels.delete(jobId);
}

module.exports = { push, drain, waitFor, isOpen, close };
