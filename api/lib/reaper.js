// api/lib/reaper.js — housekeeping for the collective: artifact GC + orphan reaping.
//
// Two jobs that MUST happen or the hub slowly breaks:
//   1. Artifact GC — uploaded job tars accumulate on disk forever. Delete files
//      for jobs finished more than BLNQ_ARTIFACT_TTL_DAYS ago (default 7), and
//      clear the manifest so the UI stops offering a dead download.
//   2. Orphan reaper — if a worker dies mid-job (crash, laptop closed, network
//      drop) the job sticks in claimed/running forever and its worker slot leaks.
//      A running job stops beating; heartbeat_at goes stale → we fail it, free
//      the worker's current_load, and close its stdin channel.

const fs = require('fs');
const path = require('path');
const { query } = require('./config');
const stdinChan = require('./stdinChannel');

const ARTIFACT_DIR = process.env.BLNQ_ARTIFACT_DIR || '/var/www/vhosts/blnq.org/artifacts';
const ARTIFACT_TTL_DAYS = parseFloat(process.env.BLNQ_ARTIFACT_TTL_DAYS || '7');
const RUNNING_STALE_S = parseInt(process.env.BLNQ_JOB_RUNNING_STALE_S || '120', 10);  // >10s beats
const CLAIMED_STALE_S = parseInt(process.env.BLNQ_JOB_CLAIMED_STALE_S || '180', 10);  // claimed, never started

async function reapOrphanJobs() {
  const r = await query(`
    SELECT job_id, claimed_by FROM jobs
    WHERE status = 'running' AND heartbeat_at < NOW() - ($1 || ' seconds')::interval
    UNION
    SELECT job_id, claimed_by FROM jobs
    WHERE status = 'claimed' AND claimed_at < NOW() - ($2 || ' seconds')::interval
  `, [String(RUNNING_STALE_S), String(CLAIMED_STALE_S)]);

  if (!r.rows.length) return 0;
  for (const job of r.rows) {
    await query(`
      UPDATE jobs SET status = 'timeout', finished_at = NOW(),
             output_error = COALESCE(output_error,'') || 'worker vanished (no heartbeat) — job reaped'
      WHERE job_id = $1 AND status IN ('running','claimed')
    `, [job.job_id]);
    if (job.claimed_by) {
      await query('UPDATE workers SET current_load = GREATEST(0, current_load - 1) WHERE worker_id = $1',
                  [job.claimed_by]);
    }
    try { stdinChan.close(job.job_id); } catch (_e) {}
    try { require('./events').emit('job', job.job_id, { type: 'complete', status: 'timeout', reaped: true }); } catch (_e) {}
  }
  console.log(`[reaper] reaped ${r.rows.length} orphaned job(s)`);
  return r.rows.length;
}

async function gcArtifacts() {
  if (!fs.existsSync(ARTIFACT_DIR)) return 0;
  const cutoffDays = isNaN(ARTIFACT_TTL_DAYS) ? 7 : ARTIFACT_TTL_DAYS;
  let removed = 0;

  // 1) tars/dirs whose job finished past TTL
  const old = await query(`
    SELECT job_id FROM jobs
    WHERE finished_at < NOW() - ($1 || ' days')::interval
      AND status IN ('success','failed','timeout','cancelled')
  `, [String(cutoffDays)]);
  for (const { job_id } of old.rows) {
    _rmArtifact(job_id);
    const cleared = await query(
      `UPDATE jobs SET artifacts = '[]'::jsonb, artifact_bytes = 0
       WHERE job_id = $1 AND COALESCE(artifact_bytes,0) > 0 RETURNING job_id`, [job_id]);
    if (cleared.rows.length) removed++;
  }

  // 2) orphan files on disk with no job row at all (e.g. after a DB restore)
  try {
    for (const ent of fs.readdirSync(ARTIFACT_DIR)) {
      const jobId = ent.replace(/\.tar\.gz$/, '');
      if (!/^job_/.test(jobId)) continue;
      const exists = await query('SELECT 1 FROM jobs WHERE job_id = $1', [jobId]);
      if (!exists.rows.length) { _rmArtifact(jobId); removed++; }
    }
  } catch (_e) { /* dir listing race — ignore */ }

  if (removed) console.log(`[gc] removed ${removed} expired artifact set(s)`);
  return removed;
}

function _rmArtifact(jobId) {
  try { fs.rmSync(path.join(ARTIFACT_DIR, `${jobId}.tar.gz`), { force: true }); } catch (_e) {}
  try { fs.rmSync(path.join(ARTIFACT_DIR, jobId), { recursive: true, force: true }); } catch (_e) {}
}

// ── /v1 task leases ──────────────────────────────────────────────────────
// Separate from reapOrphanJobs() because the semantics differ: the legacy
// reaper only ever fails a job, while this one RETRIES — a vanished node on
// attempt 1 of 3 returns the task to the queue instead of killing it, and
// only gives up when attempts or the whole-task deadline run out.
// Runs on a shorter tick: a lease is the difference between "node died" and
// "task wedged forever", so it should be noticed in seconds, not 15 minutes.
let taskTimer = null;
function startTaskReaper({ intervalMs = 30 * 1000, runNow = true } = {}) {
  async function tick() {
    try { await require('../services/taskQueue').reapExpiredLeases(); }
    catch (e) { console.error('[task-reaper] error:', e.message); }
  }
  if (runNow) setTimeout(() => { tick().catch(() => {}); }, 8000);
  taskTimer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
  if (taskTimer.unref) taskTimer.unref();
  console.log('[task-reaper] started (every ' + Math.round(intervalMs / 1000) + 's)');
}
function stopTaskReaper() { if (taskTimer) { clearInterval(taskTimer); taskTimer = null; } }

let timer = null;
function startMaintenance({ intervalMs = 15 * 60 * 1000, runNow = true } = {}) {
  async function tick() {
    try { await reapOrphanJobs(); } catch (e) { console.error('[reaper] jobs error:', e.message); }
    try { await gcArtifacts(); } catch (e) { console.error('[reaper] gc error:', e.message); }
  }
  if (runNow) setTimeout(() => { tick().catch(() => {}); }, 5000);
  timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
  if (timer.unref) timer.unref();
  console.log(`[maintenance] started (every ${Math.round(intervalMs / 60000)}m) · artifact TTL ${cutoff()}d · running-stale ${RUNNING_STALE_S}s`);
}
function cutoff() { return isNaN(ARTIFACT_TTL_DAYS) ? 7 : ARTIFACT_TTL_DAYS; }
function stop() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = { startMaintenance, stop, reapOrphanJobs, gcArtifacts,
                   startTaskReaper, stopTaskReaper };
