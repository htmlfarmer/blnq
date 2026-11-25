// api/lib/keepalive.js — hub self-keepalive (optional, BLNQ_KEEPALIVE_AGENT=1).
//
// Turns the hub box into its own always-on compute node:
//   1. spawns `blnq-cli.py _agent` at startup (the CLI's version-nag on boot
//      doubles as an auto-update check — push a new CLI, it upgrades itself)
//   2. a 5-minute watchdog re-spawns the agent if it ever dies
//   3. if BLNQ_AGENT_USER is set (and passwordless sudo -u works), the agent
//      runs as that user with their HOME; otherwise it runs as the hub user.
//
// Opt-in only: the default path (volunteer boxes running `blnq start`) is
// untouched. See blnq-keepalive.{service,timer} for the same watchdog via
// systemd on machines where you'd rather not embed it in the API process.

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

// public_html/blnq-cli.py lives one level above api/, and this file is api/lib/
const CLI  = process.env.BLNQ_CLI_PATH || path.join(__dirname, '..', '..', 'blnq-cli.py');
const PY   = process.env.BLNQ_PYTHON || 'python3';
const USER = (process.env.BLNQ_AGENT_USER || '').trim();
const STATE_FILE = path.join(__dirname, '.keepalive', 'agent.pid');

let watchdog = null;
let lastResult = { ok: false, reason: 'not started' };

const exec = (bin, args, ms = 8000) => new Promise(resolve =>
  execFile(bin, args, { timeout: ms }, (err, out) => resolve({ err, out: (out || '').trim() })));

// is an agent for THIS CLI file alive? exact pattern — other apps on this box
// (e.g. hivv) also run ".../hivv-cli.py _agent", so match the CLI filename.
async function alive() {
  const r = await exec('pgrep', ['-f', `${path.basename(CLI)} _agent`]);
  return r.out.split('\n').some(pid => pid && pid !== String(process.pid));
}

function writePid(pid) {
  try { fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true }); fs.writeFileSync(STATE_FILE, String(pid)); }
  catch (_e) { /* non-fatal */ }
}

// The agent writes its own state here (state.json, agent.log, agent.pid).
// If the hub's unit carries ProtectHome=read-only this path is READ-ONLY for
// every child the hub spawns — and the agent then dies at ensure_dirs(),
// before its first log line. That is exactly what happened for eight days on
// blnq.org (2026-11-14 → 2026-11-22): the watchdog respawned the agent every
// 5 minutes, every spawn died instantly, stderr was discarded, and the hub
// box never registered as a node. So: check BEFORE spawning, and refuse
// loudly instead of producing another corpse.
function stateDirFor(user) {
  const home = user === 'root' ? '/root' : `/home/${user}`;
  return path.join(home, '.local', 'share', 'blnq');
}

// Writability must be judged AS THE TARGET USER, not as the hub (which is
// usually root and can write almost anything). `sudo -u USER test -w DIR` asks
// the only question that matters: can the agent itself write there? A missing
// directory is fine — the agent creates it — so fall back to its parent.
async function stateDirWritable(dir, user) {
  const target = fs.existsSync(dir) ? dir : path.dirname(dir);
  if (user && user !== os.userInfo().username) {
    const r = await exec('sudo', ['-n', '-u', user, 'test', '-w', target]);
    if (!r.err) return true;
    // exit 1 = `test` ran and said "not writable". Anything else (sudo could
    // not run at all) is NOT an answer about the directory — fall through to
    // the local check rather than refusing a spawn we know nothing about.
    if (r.err.code === 1) return false;
  }
  try {
    fs.accessSync(target, fs.constants.W_OK);
    return true;
  } catch (e) {
    return false;
  }
}

async function spawnAgent() {
  if (!fs.existsSync(CLI)) return { ok: false, reason: `CLI not found at ${CLI} (set BLNQ_CLI_PATH)` };
  let bin = PY, args = [CLI, '_agent'], env = process.env;
  const targetUser = USER || os.userInfo().username;
  // Preflight FIRST: the agent needs a writable state dir, and it can only have
  // one if this process's mount namespace lets it. `sudo` cannot undo a
  // read-only mount — the restriction is on the filesystem, not on the uid.
  // A doomed spawn is worse than no spawn: it dies at ensure_dirs(), before
  // its first log line, and leaves the operator with a watchdog that says
  // "respawned" over a node that does not exist.
  const stateDir = stateDirFor(targetUser);
  if (!await stateDirWritable(stateDir, targetUser)) {
    return { ok: false, reason:
      `the agent's state dir ${stateDir} is not writable for ${targetUser} ` +
      `(read-only /home?) — a child spawned here would die instantly. ` +
      `Run the agent as its OWN systemd unit (blnq-keepalive.service) instead, ` +
      `or grant ${targetUser} write access to ${stateDir}.` };
  }
  if (USER) {
    const me = os.userInfo().username;
    if (USER !== me) {
      const can = await exec('sudo', ['-n', '-u', USER, 'true']);
      if (can.err) {
        return { ok: false, reason: `cannot sudo -u ${USER} without a password. Add to /etc/sudoers.d/blnq: ` +
          `${me} ALL=(\u0000${USER}) NOPASSWD: ${PY}`.replace('\x00', '') };
      }
      const home = USER === 'root' ? '/root' : `/home/${USER}`;
      bin = 'sudo';
      args = ['-n', '-u', USER, 'env', `HOME=${home}`, PY, CLI, '_agent'];
    }
  }
  // stdio: the child's stderr used to be 'ignore', which is how an agent that
  // died on its first line stayed invisible for eight days. Keep stderr and
  // report the exit code instead.
  const child = spawn(bin, args, { detached: true, stdio: ['ignore', 'ignore', 'pipe'], env });
  child.stderr.on('data', d => {
    const s = d.toString().trim();
    if (s) console.error(`[keepalive] agent stderr: ${s.slice(0, 400)}`);
  });
  child.on('error', e => { lastResult = { ok: false, reason: `spawn error: ${e.message}` }; });
  child.on('exit', (code, signal) => {
    // The agent was supposed to outlive us. If it left, say so — and say why.
    console.error(`[keepalive] agent pid ${child.pid} exited (code=${code} signal=${signal})`);
    lastResult = { ok: false, reason: `agent exited immediately (code=${code} signal=${signal})`, at: new Date().toISOString() };
  });
  child.unref();
  writePid(child.pid);
  return { ok: true, pid: child.pid, via: USER || 'hub-user' };
}

async function tick() {
  if (await alive()) return;
  const r = await spawnAgent();
  lastResult = { ...r, at: new Date().toISOString() };
  console.log(`[keepalive] agent down → ${r.ok ? 'respawned pid ' + r.pid + ' via ' + r.via : 'respawn FAILED: ' + r.reason}`);
}

function start() {
  if (started) return;
  setTimeout(() => tick(), 5000);                      // initial ensure (also runs the version nag path)
  watchdog = setInterval(() => { tick().catch(() => {}); }, 5 * 60 * 1000);
  if (watchdog.unref) watchdog.unref();
  started = true;
  console.log(`[keepalive] hub self-agent watchdog started (5m) · CLI=${CLI} · user=${USER || '(hub-user)'}`);
}
let started = false;

function stop() { if (watchdog) clearInterval(watchdog); }

function status() {
  return { enabled: process.env.BLNQ_KEEPALIVE_AGENT === '1', cli_path: CLI, cli_exists: fs.existsSync(CLI),
           target_user: USER || os.userInfo().username, pid_file: STATE_FILE, last: lastResult };
}

module.exports = { start, stop, alive, spawnAgent, tick, status,
                    stateDirFor, stateDirWritable };
