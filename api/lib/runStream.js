// api/lib/runStream.js — per-run live-output state for /api/run/:id/stream.
//
// Why this exists: a run's output used to become visible only in the final
// `complete` event, so `blnq script.py` printed everything at the end instead
// of as it happened. Streaming it needs two things this module owns:
//
//   1. REPLAY — a client that connects mid-run must still see the output
//      produced before it arrived (the SSE snapshot reads this buffer).
//   2. THE COMPLETION RACE — if a run finishes between the snapshot's DB read
//      and the SSE listener attaching, the client would wait forever with no
//      terminal event. The completion payload is therefore kept here (short
//      TTL) so the snapshot can always produce one.
//
// The buffer holds the SAME cleaned, size-capped prefix that the run's final
// stdout/stderr columns contain (containerPool cleans and caps chunks before
// they arrive here), so a client that printed every chunk can skip the final
// copy without losing or duplicating a byte.

const OUTPUT_CAP = 1024 * 1024;      // mirrors containerPool LIMITS.maxOutput
const FINAL_TTL_MS = 5 * 60 * 1000;  // covers the race window; bounds the leak

const streams = new Map(); // runId -> { stdout, stderr, final?, finishedAt? }

function sweep(now = Date.now()) {
  for (const [id, e] of streams) {
    if (e.finishedAt && now - e.finishedAt > FINAL_TTL_MS) streams.delete(id);
  }
}

// A re-executed run starts from a clean slate: stale output from the previous
// attempt must never replay into the new one.
function begin(id) {
  sweep();
  streams.delete(id);
}

// Record one already-cleaned chunk. The caller emits the SSE `output` event —
// this module owns state only, never the wire.
function append(id, text, stream) {
  const slot = stream === 'stderr' ? 'stderr' : 'stdout';
  let e = streams.get(id);
  if (!e) { e = { stdout: '', stderr: '' }; streams.set(id, e); }
  const room = OUTPUT_CAP - e[slot].length;
  if (room > 0) e[slot] += String(text).slice(0, room);
}

function buffered(id) {
  const e = streams.get(id);
  return { stdout: e ? e.stdout : '', stderr: e ? e.stderr : '' };
}

// Terminal payload, recorded BEFORE the `complete` event is emitted so a
// snapshot that runs after the emit (listener attached too late) still finds it.
function finish(id, final) {
  sweep();
  let e = streams.get(id);
  if (!e) { e = { stdout: '', stderr: '' }; streams.set(id, e); }
  e.final = final;
  e.finishedAt = Date.now();
}

// What a freshly-connected client must be told. `cur` is the run row the route
// just read; `doneStatuses` are terminal statuses. Order of trust: in-memory
// final (covers the race) -> the DB row (covers runs finished long ago) ->
// buffered output so far (still running).
function snapshot(id, cur, doneStatuses) {
  const e = streams.get(id);
  if (e && e.final) return { final: e.final };
  if (cur && doneStatuses.includes(cur.status)) {
    return { final: { status: cur.status, exit_code: cur.exit_code,
                      stdout: cur.stdout || '', stderr: cur.stderr || '' } };
  }
  return { final: null, stdout: e ? e.stdout : '', stderr: e ? e.stderr : '' };
}

module.exports = { begin, append, buffered, finish, snapshot, sweep,
                   OUTPUT_CAP, FINAL_TTL_MS };
