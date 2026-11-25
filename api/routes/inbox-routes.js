// api/routes/inbox-routes.js — long-poll inbox for blnq agents (mirror of hivv's).
//
// Spec (from SITE-NOTES.md):
//   GET    /api/agents/<worker_id>/inbox?wait=50
//   POST   /api/agents/<worker_id>/inbox/ack       body {ids:["m_xxx",...]}
//
// Security: once a worker has registered with an auth token (every blnq agent
// does), its inbox is readable/ackable ONLY by that signed worker — otherwise
// anyone who guessed a worker_id could read its job nudges & push-updates.
// Token-less (pure legacy) workers keep the old open inbox so we never break
// a heartbeat-only box mid-flight.

const express = require('express');
const { getWorker, verifySignature } = require('../lib/workerAuth');
const router = express.Router();

async function guardInbox(req, res, next) {
  try {
    if (process.env.BLNQ_REQUIRE_JOB_AUTH === '0') return next();
    const worker = await getWorker(req.params.workerId);
    if (!worker) return res.status(404).json({ error: 'worker not found' });
    if (!worker.auth_token) return next();            // legacy: nothing secret was ever sent here
    if (!worker.is_active) return res.status(403).json({ error: 'worker inactive' });
    const v = verifySignature(req, worker.auth_token);
    if (!v.ok) return res.status(401).json({ error: 'signature check failed: ' + v.reason });
    next();
  } catch (e) {
    next(e);
  }
}

const TTL_MS = 24 * 60 * 60 * 1000;
const POLL_DEFAULT_MS = 50 * 1000;

// In-memory store: workerId -> [{id, type, payload, ts}]
const store = new Map();

function _prune(workerId) {
  const list = store.get(workerId);
  if (!list) return;
  const cutoff = Date.now() - TTL_MS;
  const kept = list.filter(m => m.ts >= cutoff);
  if (kept.length === 0) store.delete(workerId);
  else store.set(workerId, kept);
}

function enqueue(workerId, msg) {
  const id = 'm_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const full = { id, ts: Date.now(), ...msg };
  const list = store.get(workerId) || [];
  list.push(full);
  store.set(workerId, list);
  _prune(workerId);
  return id;
}

function pending(workerId) {
  _prune(workerId);
  return store.get(workerId) || [];
}

function ack(workerId, ids) {
  const list = store.get(workerId);
  if (!list) return 0;
  const before = list.length;
  const kept = list.filter(m => !ids.includes(m.id));
  if (kept.length === 0) store.delete(workerId);
  else store.set(workerId, kept);
  return before - kept.length;
}

// `.inject(orch)` is a no-op on blnq (workers live in Postgres, not an in-memory
// orchestrator). The store functions are exported directly via `module.exports`.
router.inject = () => {};

router.get('/:workerId/inbox', guardInbox, (req, res) => {
  const workerId = req.params.workerId;
  const wait = Math.min(parseInt(req.query.wait) || POLL_DEFAULT_MS, POLL_DEFAULT_MS);
  const deadline = Date.now() + wait;
  const POLL_MS = 250;

  const tick = () => {
    if (res.writableEnded || res.destroyed) return;
    const msgs = pending(workerId);
    if (msgs.length > 0) return res.json({ messages: msgs });
    if (Date.now() >= deadline) return res.json({ messages: [] });
    setTimeout(tick, POLL_MS);
  };
  tick();
  req.on('close', () => { try { res.end(); } catch (_e) {} });
});

router.post('/:workerId/inbox/ack', guardInbox, express.json(), (req, res) => {
  const workerId = req.params.workerId;
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids : [];
  const pruned = ack(workerId, ids);
  res.json({ ok: true, pruned });
});

router.get('/:workerId/inbox/peek', guardInbox, (req, res) => {
  res.json({ messages: pending(req.params.workerId) });
});

module.exports = router;
module.exports.enqueue  = enqueue;
module.exports.pending  = pending;
module.exports.ack      = ack;
module.exports.store    = store;
