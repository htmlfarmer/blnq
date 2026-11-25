// api/lib/p2pStore.js — the relay's message store and long-poll waiters.
//
// The hub is a POST OFFICE, not a participant: rows contain the signed envelope
// whose payload is AEAD-encrypted to the recipient, so this store never holds a
// readable message body. What it does learn — sender, recipient, size, timing —
// is exactly the metadata the design accepts the hub seeing.
//
// Delivery is at-least-once: a message stays until the recipient ACKs it, and is
// re-served if it was delivered but not acked within REDELIVER_S. Clients dedupe
// on msg_id, which is cheaper and safer than trying to make the hub exactly-once.

const crypto = require('crypto');
const { query } = require('./config');

const DEFAULT_TTL_S = parseInt(process.env.BLNQ_P2P_TTL_S || String(24 * 3600), 10);
const REDELIVER_S = parseInt(process.env.BLNQ_P2P_REDELIVER_S || '10', 10);
const MAX_PAYLOAD_BYTES = parseInt(process.env.BLNQ_P2P_MAX_BYTES || String(256 * 1024), 10);
const MAX_PER_SEND = parseInt(process.env.BLNQ_P2P_RATE_MAX || '120', 10);

// recipient -> array of resolvers woken when something arrives
const waiters = new Map();

function notify(recipient) {
  const list = waiters.get(recipient);
  if (!list) return;
  // Copy then clear: a resolver may re-register while we iterate.
  waiters.delete(recipient);
  for (const resolve of list) resolve(true);
}

function waitFor(recipient, ms) {
  return new Promise((resolve) => {
    let list = waiters.get(recipient);
    if (!list) { list = []; waiters.set(recipient, list); }
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const timer = setTimeout(() => {
      const arr = waiters.get(recipient) || [];
      const i = arr.indexOf(entry);
      if (i >= 0) arr.splice(i, 1);
      done(false);
    }, ms);
    const entry = () => { clearTimeout(timer); done(true); };
    list.push(entry);
  });
}

async function enqueue({ sender, recipient, type, payload, ttlS }) {
  const bytes = Buffer.byteLength(payload, 'utf8');
  if (bytes > MAX_PAYLOAD_BYTES) {
    return { ok: false, code: 413, error: `message too large (${bytes} > ${MAX_PAYLOAD_BYTES})` };
  }
  // Cheap per-sender backpressure so one peer cannot flood another's inbox.
  const recent = await query(
    `SELECT COUNT(*)::int AS n FROM p2p_messages
      WHERE sender = $1 AND created_at > NOW() - INTERVAL '1 minute'`,
    [sender]
  );
  if (recent.rows[0].n >= MAX_PER_SEND) {
    return { ok: false, code: 429, error: 'send rate limit' };
  }

  const msgId = 'p2p_' + crypto.randomBytes(8).toString('hex');
  const r = await query(
    `INSERT INTO p2p_messages (msg_id, sender, recipient, type, payload, bytes, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6, NOW() + ($7 || ' seconds')::interval)
     RETURNING msg_id, bytes, created_at`,
    [msgId, sender, recipient, type, payload, bytes, String(ttlS || DEFAULT_TTL_S)]
  );
  notify(recipient);
  return { ok: true, msg_id: r.rows[0].msg_id, bytes: r.rows[0].bytes };
}

// Unacked messages. `delivered_at` is stamped on first read; a message already
// delivered recently is not re-served (gives the client time to ack), but one
// delivered long ago and never acked IS re-served — the client may have died.
async function fetchUnacked(recipient, limit = 50) {
  // CTE + IN, not `id = (… LIMIT n)`: a scalar subquery must return exactly one
  // row, so the previous shape threw "more than one row returned" the moment a
  // second message arrived — the inbox 500'd only after it had real traffic.
  const r = await query(
    `WITH picked AS (
        SELECT id FROM p2p_messages
         WHERE recipient = $1
           AND expires_at > NOW()
           AND (delivered_at IS NULL OR delivered_at < NOW() - ($2 || ' seconds')::interval)
         ORDER BY id
         LIMIT $3
         FOR UPDATE SKIP LOCKED
      )
      UPDATE p2p_messages m
         SET delivered_at = NOW()
        FROM picked
       WHERE m.id = picked.id
      RETURNING m.msg_id, m.sender, m.recipient, m.type, m.payload, m.bytes, m.created_at`,
    [recipient, String(REDELIVER_S), Math.min(Math.max(limit, 1), 200)]
  );
  return r.rows;
}

async function ack(recipient, msgIds) {
  if (!Array.isArray(msgIds) || !msgIds.length) return 0;
  const ids = msgIds.slice(0, 500).map(String);
  const r = await query(
    `DELETE FROM p2p_messages WHERE recipient = $1 AND msg_id = ANY($2) RETURNING id`,
    [recipient, ids]
  );
  return r.rows.length;
}

async function sweep() {
  const r = await query('DELETE FROM p2p_messages WHERE expires_at < NOW() RETURNING id');
  return r.rows.length;
}

function stats() {
  return { waiters: [...waiters.keys()].length, maxPayload: MAX_PAYLOAD_BYTES, ttlS: DEFAULT_TTL_S };
}

module.exports = {
  enqueue, fetchUnacked, ack, sweep, notify, waitFor, stats,
  DEFAULT_TTL_S, MAX_PAYLOAD_BYTES, MAX_PER_SEND,
};
