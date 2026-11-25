// api/routes/tasks.js — the versioned /v1 task API.
//
// Public surface (what the spec asks for):
//   POST /v1/tasks                      submit a task
//   GET  /v1/tasks/{id}                 get task status
//   GET  /v1/tasks/{id}/events          stream task progress (SSE)
//   POST /v1/tasks/{id}/cancel          cancel a task
//   POST /v1/nodes/{id}/jobs/claim      claim available work
//   POST /v1/jobs/{id}/complete         return results
//   POST /v1/jobs/{id}/fail             report a failure (drives retries)
//
// Supporting surface (the seven above are not usable without these):
//   GET  /v1/tasks                      list your tasks
//   GET  /v1/tasks/{id}/artifacts       result artifact manifest
//   GET  /v1/tasks/{id}/artifacts/{name} download one artifact
//   POST /v1/jobs/{id}/progress         heartbeat + progress event (renews lease)
//   POST /v1/jobs/{id}/artifacts        upload a result artifact
//
// Auth: submit/list/detail/cancel = session user (owner or admin).
//       claim/complete/fail/progress/artifact-upload = HMAC node signature,
//       reusing lib/workerAuth.js so blnq-cli's existing signing code works
//       unchanged. The claim path additionally requires :nodeId to equal the
//       signed worker id — a node may only claim for itself.

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { query, asyncHandler, clientIp } = require('../lib/config');
const { requireWorkerSignature } = require('../lib/workerAuth');
const { bus } = require('../lib/events');
const taskQueue = require('../services/taskQueue');

const router = express.Router();

const ARTIFACT_DIR = process.env.BLNQ_TASK_ARTIFACT_DIR
  || process.env.BLNQ_ARTIFACT_DIR || '/var/www/vhosts/blnq.org/artifacts';
try { fs.mkdirSync(ARTIFACT_DIR, { recursive: true }); } catch (_e) {}

// Submission is cheap for us and expensive for the fleet: one bad client can
// queue thousands of tasks. Generous for humans, tight for scripts.
const submitLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: parseInt(process.env.BLNQ_TASK_SUBMIT_RATE || '30', 10),
  message: { error: 'Too many task submissions, please wait' },
  standardHeaders: true, legacyHeaders: false,
  keyGenerator: clientIp,
  validate: { trustProxy: false, xForwardedForHeader: false }
});

function requireAuth(req, res, next) {
  if (req.user) return next();
  res.status(401).json({ error: 'Authentication required — log in first' });
}

// ── submit ───────────────────────────────────────────────────────────────
router.post('/tasks', requireAuth, submitLimiter, asyncHandler(async (req, res) => {
  const out = await taskQueue.submitTask({ user: req.user, body: req.body || {} });
  if (out.status === 201) {
    return res.status(201).json({
      task: taskQueue.publicTask(out.task, { owner: true }),
      duplicate: false,
    });
  }
  if (out.status === 200 && out.duplicate) {
    // Idempotent replay: 200, not 201, and the original task comes back.
    return res.status(200).json({
      task: taskQueue.publicTask(out.task, { owner: true }),
      duplicate: true,
      note: 'an existing task already carries this idempotency_key',
    });
  }
  res.status(out.status).json({ error: out.error, code: out.code,
                                issues: out.issues, credits: out.credits });
}));

// ── list ─────────────────────────────────────────────────────────────────
router.get('/tasks', requireAuth, asyncHandler(async (req, res) => {
  const { tasks, total } = await taskQueue.listTasks(req.user, {
    status: req.query.status, limit: req.query.limit, offset: req.query.offset,
  });
  res.json({
    tasks: tasks.map(t => taskQueue.publicTask(t, { owner: true })),
    total,
    count: tasks.length,
  });
}));

// ── detail: everything the task-detail page needs in one round trip ─────
router.get('/tasks/:taskId', asyncHandler(async (req, res) => {
  const out = await taskQueue.getTask(req.params.taskId, req.user);
  if (out.status !== 200) {
    // 404 rather than 403 for someone else's task: task ids are unguessable
    // random handles, so confirming one exists is a free oracle.
    if (out.status === 403) return res.status(404).json({ error: 'task not found' });
    return res.status(out.status).json({ error: out.error });
  }
  const [jobs, artifacts, events] = await Promise.all([
    taskQueue.listJobs(out.task.task_id),
    taskQueue.listArtifacts(out.task.task_id),
    taskQueue.eventsAfter(out.task.task_id, 0, 200),
  ]);
  res.json({
    task: taskQueue.publicTask(out.task, { owner: out.owner }),
    attempts: jobs,
    artifacts,
    events,
  });
}));

// ── progress stream (SSE) ────────────────────────────────────────────────
// Reconnect-safe: the client sends Last-Event-ID (or ?after=), we replay
// everything from task_events after that cursor, then attach the live
// listener. Because events are persisted BEFORE they are fanned out, there
// is no window where an event is visible to one path and lost to the other.
router.get('/tasks/:taskId/events', asyncHandler(async (req, res) => {
  const out = await taskQueue.getTask(req.params.taskId, req.user);
  if (out.status !== 200) {
    if (out.status === 403) return res.status(404).json({ error: 'task not found' });
    return res.status(out.status).json({ error: out.error });
  }
  const taskId = out.task.task_id;
  const after = parseInt(req.headers['last-event-id'] || req.query.after || '0', 10) || 0;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': blnq task stream\n\n');

  let alive = true;
  let closed = false;
  const write = ev => {
    if (!alive) return;
    try {
      res.write('event: ' + ev.type + '\n' +
                'id: ' + (ev.event_id || 0) + '\n' +
                'data: ' + JSON.stringify(ev) + '\n\n');
    } catch (_e) { alive = false; }
  };

  // Buffered until the replay lands, so a live event racing the historical
  // read cannot be written ahead of the events it follows.
  let buffering = true;
  const backlog = [];
  const topic = 'task:' + taskId;
  const finish = () => {
    if (closed) return;
    closed = true;
    alive = false;
    clearInterval(hb);
    bus.off(topic, onEvent);
    try { res.end(); } catch (_e) {}
  };
  const onEvent = ev => {
    if (buffering) { backlog.push(ev); return; }
    write(ev);
    if (ev.type === 'status' && taskQueue.TERMINAL.includes(ev.status)) finish();
  };
  bus.on(topic, onEvent);
  req.on('close', finish);

  const hb = setInterval(() => {
    if (alive) { try { res.write(': ping\n\n'); } catch (_e) {} }
  }, 15000);
  if (hb.unref) hb.unref();

  try {
    const hist = await taskQueue.eventsAfter(taskId, after, 1000);
    const cur = (await query('SELECT * FROM tasks WHERE task_id = $1', [taskId])).rows[0];
    for (const ev of hist) write(ev);
    const cursor = hist.length ? hist[hist.length - 1].event_id : after;
    write({ type: 'snapshot', event_id: cursor,
            task: taskQueue.publicTask(cur, { owner: true }) });
    if (taskQueue.TERMINAL.includes(cur.status)) {
      write({ type: 'complete', status: cur.status, task_id: taskId,
              event_id: cursor });
      finish();
      return;
    }
  } catch (e) {
    console.error('[tasks] stream snapshot failed:', e.message);
    write({ type: 'error', error: 'snapshot failed — retry' });
  }

  // Flush anything that arrived while we were reading history.
  buffering = false;
  for (const ev of backlog.splice(0)) {
    write(ev);
    if (ev.type === 'status' && taskQueue.TERMINAL.includes(ev.status)) { finish(); return; }
  }
}));

// ── cancel ───────────────────────────────────────────────────────────────
router.post('/tasks/:taskId/cancel', requireAuth, asyncHandler(async (req, res) => {
  const out = await taskQueue.cancelTask(req.params.taskId, req.user);
  if (out.status !== 200) return res.status(out.status).json({ error: out.error });
  res.json({ ok: true, already_terminal: !!out.already_terminal,
             task: taskQueue.publicTask(out.task, { owner: true }) });
}));

// ── artifacts (read side, owner session) ─────────────────────────────────
async function ownerTask(req, res) {
  const out = await taskQueue.getTask(req.params.taskId, req.user);
  if (out.status !== 200) {
    res.status(out.status === 403 ? 404 : out.status)
       .json({ error: out.status === 403 ? 'task not found' : out.error });
    return null;
  }
  return out.task;
}

router.get('/tasks/:taskId/artifacts', requireAuth, asyncHandler(async (req, res) => {
  if (!await ownerTask(req, res)) return;
  const artifacts = await taskQueue.listArtifacts(req.params.taskId);
  res.json({ artifacts, count: artifacts.length });
}));

router.get('/tasks/:taskId/artifacts/:name', requireAuth, asyncHandler(async (req, res) => {
  if (!await ownerTask(req, res)) return;
  const name = String(req.params.name || '');
  // Same traversal rules as the legacy job artifacts: no absolute paths, no
  // "..", and the resolved target must sit under this task's own directory.
  if (!name || name.includes('..') || path.isAbsolute(name)) {
    return res.status(400).json({ error: 'bad artifact name' });
  }
  const root = path.join(ARTIFACT_DIR, req.params.taskId);
  const target = path.resolve(root, name);
  if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) {
    return res.status(404).json({ error: 'artifact not found' });
  }
  const meta = (await query(
    'SELECT content_type FROM task_artifacts WHERE task_id = $1 AND name = $2',
    [req.params.taskId, name])).rows[0];
  res.setHeader('Content-Type', (meta && meta.content_type) || 'application/octet-stream');
  res.setHeader('Content-Disposition',
    'attachment; filename="' + path.basename(name).replace(/[^\w.\-]/g, '_') + '"');
  fs.createReadStream(target).pipe(res);
}));

// ── node-side: claim ─────────────────────────────────────────────────────
// Signed, and :nodeId must be the signer — a node cannot claim work under
// another node's name (which would let it collect another node's results).
// The path already names the node, so default the signer identity from it —
// a client should not have to repeat the same id in the body. If it DOES
// send a different one, the NODE_MISMATCH check below rejects it, and the
// signature itself must still verify against that node's auth token.
function defaultClaimWorker(req, _res, next) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    req.body = {};
  }
  if (!req.body.worker_id && req.params.nodeId) req.body.worker_id = req.params.nodeId;
  next();
}

router.post('/nodes/:nodeId/jobs/claim',
  defaultClaimWorker,
  requireWorkerSignature('worker_id'),
  asyncHandler(async (req, res) => {
    const nodeId = String(req.params.nodeId || '');
    if (!req.worker) return res.status(401).json({ error: 'worker signature required' });
    if (req.worker.worker_id !== nodeId) {
      return res.status(403).json({
        error: 'signed worker ' + req.worker.worker_id + ' may not claim as ' + nodeId,
        code: 'NODE_MISMATCH',
      });
    }
    if (req.worker.retired_at) {
      return res.status(403).json({ error: 'node is retired', code: 'NODE_RETIRED' });
    }
    const slots = Math.max(0, (req.worker.max_parallel || 2) - (req.worker.current_load || 0));
    if (slots === 0) return res.json({ jobs: [], claimed: 0, message: 'node at capacity' });

    const want = Math.min(parseInt(req.body && req.body.max_claims, 10) || 1, slots);
    const langs = (req.body && req.body.langs && req.body.langs.length)
      ? req.body.langs : req.worker.languages;
    const out = await taskQueue.claimJobs(nodeId, { max_claims: want, langs });
    res.json(out);
  }));

// ── node-side: lease-guarded lifecycle ───────────────────────────────────
// Shared preamble: prove the signature and prove the attempt is still live
// and still yours. Everything below inherits that check.
function requireAttempt(handler) {
  return [
    requireWorkerSignature('worker_id'),
    asyncHandler(async (req, res) => {
      if (!req.worker) return res.status(401).json({ error: 'worker signature required' });
      // Resolve the lease token ONCE here so every downstream handler
      // reads the same value and none of them can throw on a missing body.
      const leaseToken = (req.body && req.body.lease_token) || req.get('X-Lease-Token');
      const out = await taskQueue.authorizeAttemptForRoute(
        req.params.jobId, req.worker.worker_id, leaseToken);
      if (!out.ok) {
        return res.status(out.status).json({ error: out.error, code: out.code,
                                             duplicate: out.duplicate });
      }
      req.leaseToken = leaseToken;
      req.job = out.job;
      handler(req, res, out.job);
    }),
  ];
}

router.post('/jobs/:jobId/complete', requireAttempt(async (req, res) => {
  const out = await taskQueue.completeJob(req.params.jobId, req.worker.worker_id,
    req.leaseToken, req.body || {});
  if (out.status !== 200) {
    return res.status(out.status).json({ error: out.error, code: out.code,
                                         duplicate: out.duplicate });
  }
  res.json({ ok: true, duplicate: !!out.duplicate,
             task_id: out.task && out.task.task_id,
             status: out.task && out.task.status });
}));

router.post('/jobs/:jobId/fail', requireAttempt(async (req, res) => {
  const out = await taskQueue.failJob(req.params.jobId, req.worker.worker_id,
    req.leaseToken, req.body || {});
  if (out.status !== 200) {
    return res.status(out.status).json({ error: out.error, code: out.code,
                                         duplicate: out.duplicate });
  }
  res.json({ ok: true, duplicate: !!out.duplicate, retried: !!out.retried,
             retry_in_ms: out.retry_in_ms, reason: out.reason,
             attempt: out.attempt, max_attempts: out.max_attempts,
             task_id: out.task && out.task.task_id,
             status: out.task && out.task.status });
}));

// Progress + lease renewal. A node calls this every heartbeat_interval so
// the reaper does not mistake a long, healthy run for a dead one.
router.post('/jobs/:jobId/progress', requireAttempt(async (req, res) => {
  const job = req.job;
  const body = req.body || {};
  const pct = body.percent;
  const message = body.message ? String(body.message).slice(0, 2000) : null;

  await query(
    'UPDATE task_jobs SET heartbeat_at = NOW(), ' +
    'lease_expires_at = NOW() + ($2 || \' seconds\')::interval ' +
    'WHERE job_id = $1 AND status IN (\'leased\',\'running\')',
    [req.params.jobId, String(body.lease_seconds || 60)]);

  if (pct !== undefined || message) {
    await taskQueue.recordEvent(job.task_id, 'progress', {
      percent: typeof pct === 'number' ? Math.max(0, Math.min(100, pct)) : undefined,
      message, attempt: job.attempt, job_id: job.job_id,
    }, job.attempt);
  }
  res.json({ ok: true, lease_extended: true });
}));

// ── node-side: result artifact upload ────────────────────────────────────
// Raw body first: the HMAC must cover the exact bytes being stored, so the
// parser has to run before signature verification (same ordering as the
// legacy /api/jobs/:id/artifact).
router.post('/jobs/:jobId/artifacts',
  express.raw({ type: ['application/octet-stream', 'application/gzip'],
                limit: taskQueue.ARTIFACT_MAX_BYTES + 1024 }),
  requireWorkerSignature('worker_id'),
  asyncHandler(async (req, res) => {
    if (!req.worker) return res.status(401).json({ error: 'worker signature required' });
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return res.status(400).json({ error: 'empty artifact body (send raw bytes)' });
    }
    if (buf.length > taskQueue.ARTIFACT_MAX_BYTES) {
      return res.status(413).json({ error: 'artifact too large (' + buf.length +
        ' > ' + taskQueue.ARTIFACT_MAX_BYTES + ')' });
    }
    const leaseToken = req.get('X-Lease-Token');
    const auth = await taskQueue.authorizeAttemptForRoute(
      req.params.jobId, req.worker.worker_id, leaseToken);
    if (!auth.ok) {
      return res.status(auth.status).json({ error: auth.error, code: auth.code });
    }
    const job = auth.job;

    // Name comes from the header, not the body: the body is opaque bytes.
    const rawName = String(req.get('X-Artifact-Name') || 'artifact.bin');
    const name = rawName.replace(/\\/g, '/').split('/').pop()
      .replace(/[^\w.\- ]/g, '_').slice(0, 200) || 'artifact.bin';

    const root = path.join(ARTIFACT_DIR, job.task_id);
    await fs.promises.mkdir(root, { recursive: true });
    const target = path.resolve(root, name);
    if (!target.startsWith(root + path.sep)) {
      return res.status(400).json({ error: 'bad artifact name' });
    }
    await fs.promises.writeFile(target, buf);

    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const contentType = (req.get('X-Artifact-Content-Type') || 'application/octet-stream')
      .slice(0, 120);
    await query(
      'INSERT INTO task_artifacts ' +
      '(task_id, job_id, attempt, name, relpath, bytes, sha256, content_type) ' +
      'VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ' +
      'ON CONFLICT (task_id, name) DO UPDATE SET ' +
      'bytes = EXCLUDED.bytes, sha256 = EXCLUDED.sha256, ' +
      'content_type = EXCLUDED.content_type, job_id = EXCLUDED.job_id, ' +
      'attempt = EXCLUDED.attempt, created_at = NOW()',
      [job.task_id, job.job_id, job.attempt, name, name,
       buf.length, sha, contentType]);

    const totals = (await query(
      'SELECT COUNT(*)::int AS n, COALESCE(SUM(bytes),0)::bigint AS b ' +
      'FROM task_artifacts WHERE task_id = $1', [job.task_id])).rows[0];
    await query('UPDATE tasks SET artifact_count = $2, artifact_bytes = $3, ' +
                'updated_at = NOW() WHERE task_id = $1',
                [job.task_id, totals.n, totals.b]);

    await taskQueue.recordEvent(job.task_id, 'artifact', {
      name, bytes: buf.length, sha256: sha, attempt: job.attempt,
      job_id: job.job_id,
    }, job.attempt);

    res.status(201).json({ ok: true, name, bytes: buf.length, sha256: sha,
                           task_id: job.task_id, artifact_count: totals.n });
  }));

module.exports = { router };
