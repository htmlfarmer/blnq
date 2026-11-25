// api/lib/events.js — in-process pub/sub powering SSE live-output streams.
// Topics: 'job:<id>' (output/complete), 'run:<id>' (status/output/complete).

const { EventEmitter } = require('events');

const bus = new EventEmitter();
bus.setMaxListeners(0);

function topicOf(kind, id) { return `${kind}:${id}`; }

function emit(kind, id, event) {
  if (!id) return;
  bus.emit(topicOf(kind, id), event);
}

// Generic SSE handler: writes headers, sends a snapshot, then live events.
// sendSnapshot(res) must return {final: bool} or the res is left open.
function sseStream(req, res, kind, id, sendSnapshot) {
  const topic = topicOf(kind, id);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write(': blnq stream\n\n');

  let alive = true;
  const write = ev => {
    if (!alive) return;
    try { res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`); }
    catch (_e) { alive = false; }
  };

  const listener = ev => {
    write(ev);
    if (ev.type === 'complete') cleanup();
  };
  const hb = setInterval(() => { if (alive) { try { res.write(': ping\n\n'); } catch (_e) {} } }, 15000);
  if (hb.unref) hb.unref();

  function cleanup() {
    alive = false;
    clearInterval(hb);
    bus.off(topic, listener);
  }

  bus.on(topic, listener);
  req.on('close', cleanup);

  const snap = sendSnapshot(write);
  const maybeFinal = r => { if (r && r.final) cleanup(); };
  if (snap && typeof snap.then === 'function') snap.then(maybeFinal).catch(() => {});
  else maybeFinal(snap);
}

module.exports = { emit, sseStream, bus };
