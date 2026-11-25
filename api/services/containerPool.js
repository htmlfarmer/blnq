// api/services/containerPool.js — one-shot Docker execution for /api/run.
//
// 2026-09 cleanup:
//   * code travels to the container via base64 ENV (no shell-string escaping,
//     no quote-injection tricks) and is written to a real file.
//   * stdin is actually attached now (it was silently dropped before).
//   * timeouts actually KILL the container (previously it ran on forever).
//   * added c, cpp, go.
//
// Container hardening: no network by default (gated egress is opt-in per run
// via egressNet.js — proxy-only, see services/egressNet.js), read-only
// rootfs, tiny tmpfs, 128 MB, half a CPU, 50 pids, all capabilities dropped,
// no-new-privileges.

const Docker = require('dockerode');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const egressNet = require('./egressNet');

const LIMITS = {
  memory: 128 * 1024 * 1024,
  nanoCpus: 500000000,
  pids: 50,
  timeoutMs: 30000,
  maxOutput: 1024 * 1024
};

// Strip control characters (tab/newline/CR survive). Stateless per character:
// cleaning chunk-by-chunk yields the same string as cleaning the whole output
// once -- the invariant that lets streamed output be an exact prefix of the
// final stdout/stderr copy.
const stripCtl = s => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');

// run: shell snippet executed AFTER the code file exists at /code/main.<ext>
const LANGUAGES = {
  python: { image: 'python:3.12-alpine', ext: 'py',  run: 'python3 /code/main.py' },
  node:   { image: 'node:22-alpine',     ext: 'js',  run: 'node /code/main.js' },
  ruby:   { image: 'ruby:3.3-alpine',    ext: 'rb',  run: 'ruby /code/main.rb' },
  bash:   { image: 'bash:5.2',           ext: 'sh',  run: 'bash /code/main.sh' },
  php:    { image: 'php:8.3-cli',        ext: 'php', run: 'php /code/main.php' },
  perl:   { image: 'perl:5.38',          ext: 'pl',  run: 'perl /code/main.pl' },
  c:      { image: 'gcc:13',             ext: 'c',   run: 'gcc /code/main.c -O2 -o /out/a.out && /out/a.out' },
  cpp:    { image: 'gcc:13',             ext: 'cpp', run: 'g++ /code/main.cpp -O2 -o /out/a.out && /out/a.out' },
  go:     { image: 'golang:1.23-alpine', ext: 'go',  run: 'cd /code && go run main.go' }
};

class SimpleExecutor extends EventEmitter {
  constructor() {
    super();
    this.docker = new Docker();
    this.pulled = new Set();
  }

  async ensureImage(image) {
    if (this.pulled.has(image)) return;
    try {
      await this.docker.getImage(image).inspect();
      this.pulled.add(image);
      return;
    } catch (_e) { /* not local yet */ }
    console.log(`[containerPool] pulling ${image} (first run, may take a while)…`);
    const stream = await this.docker.pull(image);
    await new Promise((resolve, reject) =>
      this.docker.modem.followProgress(stream, err => err ? reject(err) : resolve()));
    this.pulled.add(image);
  }

  async execute(language, code, stdin = '', args = [], timeoutMs = LIMITS.timeoutMs,
                opts = {}) {
    const config = LANGUAGES[language];
    if (!config) throw new Error(`Unsupported language: ${language}`);

    // ── network: granted, never assumed ──────────────────────────────────
    // Default is still 'none'. A run only gets the egress network when
    // (a) the operator turned BLNQ_EGRESS on, (b) the stack is actually up,
    // and (c) the run explicitly asked for it. Any doubt → no network.
    let networkMode = 'none';
    let extraEnv = [];
    if (opts.network) {
      const st = await egressNet.status().catch(() => ({ ready: false, detail: 'unavailable' }));
      if (!st.ready) {
        return { stdout: '',
                 stderr: `Error: network requested but egress is not available `
                       + `(${st.detail}) — refusing to run without the gate`,
                 exitCode: 1, executionTime: 0 };
      }
      const env = await egressNet.proxyEnv();
      if (!env) {
        return { stdout: '', stderr: 'Error: egress proxy unreachable — refusing',
                 exitCode: 1, executionTime: 0 };
      }
      networkMode = egressNet.EGRESS_NET;
      extraEnv = env;
    }

    try {
      await this.ensureImage(config.image);
    } catch (err) {
      return { stdout: '', stderr: `Error: image pull failed for ${config.image}: ${err.message}`,
               exitCode: 1, executionTime: 0 };
    }

    const b64 = Buffer.from(String(code), 'utf8').toString('base64');
    // Args are shell-quoted individually before landing in `sh -c`. Single
    // quotes are the safe delimiter: nothing inside them is interpreted, and
    // an embedded ' becomes '\'' — so a value like `a'; rm -rf /` stays data.
    const argStr = (Array.isArray(args) ? args : [])
      .filter(a => typeof a === 'string')
      .slice(0, 64)
      .map(a => "'" + a.replace(/'/g, "'\\''") + "'")
      .join(' ');
    const script = `printf %s "$BLNQ_B64" | base64 -d > /code/main.${config.ext} && ${config.run}`
                 + (argStr ? ` ${argStr}` : '');
    const startTime = Date.now();

    try {
      const container = await this.docker.createContainer({
        Image: config.image,
        // Run as `nobody`, not root. The image's default USER is root for
        // python:3.12-alpine and friends, and root inside a container can read
        // the container's own /etc/shadow and (on some setups) reach further
        // than an unprivileged process should. The sandbox's real protection is
        // the combination — no network, read-only rootfs, CapDrop ALL,
        // no-newprivileges, pid/cpu/memory limits — and non-root is one more
        // layer that costs nothing: verified that all three tmpfs mounts
        // (/tmp, /code, /out) are writable as 65534 and a script runs fine.
        User: '65534:65534',
        Cmd: ['/bin/sh', '-c', script],
        Env: [`BLNQ_B64=${b64}`, 'PYTHONUNBUFFERED=1', 'PYTHONIOENCODING=utf-8', ...extraEnv],
        Labels: { 'blnq.type': 'runner' },
        HostConfig: {
          NetworkMode: networkMode,
          ReadonlyRootfs: true,
          tmpfs: {
            '/tmp': 'rw,noexec,nosuid,size=64m',
            '/code': 'rw,noexec,nosuid,size=16m',
            '/out': 'rw,exec,nosuid,size=64m'
          },
          Memory: LIMITS.memory,
          NanoCpus: LIMITS.nanoCpus,
          PidsLimit: LIMITS.pids,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges:true'],
          AutoRemove: true
        },
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        OpenStdin: true,
        StdinOnce: true,
        Tty: false
      });

      await container.start();

      // Output: follow-logs replays ALL history from t=0 (nothing can be missed).
      let stdout = '';
      let stderr = '';
      const logStream = await container.logs({ follow: true, stdout: true, stderr: true });
      const outSink = new PassThrough();
      const errSink = new PassThrough();
      // Incremental output: opts.onOutput(text, 'stdout'|'stderr') gets each
      // chunk as it lands, already cleaned and size-capped -- so the streamed
      // concatenation is EXACTLY the prefix of the final stdout and stderr
      // strings below. A client that printed every chunk can skip the final
      // copy without losing or duplicating a byte; that invariant is what lets
      // "blnq script.py" print live and still end with the right total.
      const streamed = { stdout: 0, stderr: 0 };
      const forward = (c, name) => {
        if (typeof opts.onOutput !== 'function') return;
        const cleaned = stripCtl(c.toString());
        if (!cleaned) return;
        const room = LIMITS.maxOutput - streamed[name];
        if (room <= 0) return;
        const text = cleaned.slice(0, room);
        streamed[name] += text.length;
        try { opts.onOutput(text, name); }
        catch (_e) { /* a broken listener must never fail the run */ }
      };
      outSink.on('data', c => { stdout += c.toString(); forward(c, 'stdout'); });
      errSink.on('data', c => { stderr += c.toString(); forward(c, 'stderr'); });
      container.modem.demuxStream(logStream, outSink, errSink);
      logStream.on('error', () => {});

      // Stdin: dedicated hijack channel, write + close.
      try {
        const inStream = await container.attach({ stream: true, stdin: true, stdout: false, stderr: false });
        inStream.on('error', () => {});
        if (stdin) inStream.write(String(stdin));
        inStream.end();
      } catch (_e) { /* process may already have exited */ }

      let timedOut2 = false;
      let killer2 = null;
      const exitP = container.wait().then(info => info.StatusCode ?? 0)
        .catch(() => 124);   // container vanished (auto-remove after kill) — treat as timeout/kill
      const timeoutP = new Promise(resolve => {
        killer2 = setTimeout(() => {
          timedOut2 = true;
          container.kill().catch(() => {});
          resolve(124);
        }, timeoutMs);
        if (killer2.unref) killer2.unref();
      });
      const exitCode = await Promise.race([exitP, timeoutP]);
      if (killer2) clearTimeout(killer2);

      // let the log stream drain its last frames before we snapshot the strings
      await new Promise(resolve => {
        const t = setTimeout(resolve, 800);
        if (t.unref) t.unref();
        logStream.on('end', () => { clearTimeout(t); resolve(); });
        logStream.on('close', () => { clearTimeout(t); resolve(); });
      });

      const clean = s => stripCtl(s || '').slice(0, LIMITS.maxOutput);
      return {
        stdout: clean(stdout),
        stderr: clean(stderr) + (timedOut2 ? `\nTimeout: killed after ${timeoutMs}ms\n` : ''),
        exitCode: timedOut2 ? 124 : exitCode,
        executionTime: Date.now() - startTime,
        timedOut: timedOut2
      };
    } catch (err) {
      return {
        stdout: '',
        stderr: `Error: ${err.message}`,
        exitCode: 1,
        executionTime: Date.now() - startTime
      };
    }
  }

  getStats() {
    return { status: 'ready', languages: Object.keys(LANGUAGES) };
  }

  async shutdown() {
    // Containers are one-shot with AutoRemove; nothing persistent to clean.
  }
}

module.exports = { SimpleExecutor, LANGUAGES, LIMITS };
