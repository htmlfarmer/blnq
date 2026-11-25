// Pattern-based pre-screen for submitted code. Runs BEFORE the AI review and
// BEFORE the sandbox, on every /api/run.
//
// WHAT THIS IS (and is not):
//   It is a cheap triage that answers one question: "should an ANONYMOUS
//   caller be allowed to run this, or does it need an authenticated identity?"
//   It is NOT the security boundary — the container (--network=none, ro rootfs)
//   and the AI/quorum review are. Patterns here only gate `high` for anon.
//
// WHY EVERY RULE CARRIES AN EXPLICIT LEVEL:
//   The previous version inferred severity by substring-matching the danger
//   LABEL (`danger.includes('exec')`), so the label "Dynamic code *execution*"
//   made `re.compile(` a HIGH. Labels are prose; severity must be data.
//   Measured against 40 real files (15 blnq samples, 12 blnq tests, 13 xyzo),
//   the old rules flagged 35/40 and blocked 19 as high — including 11 of our
//   own verified samples. False positives are not harmless: they train people
//   to click past the gate, which is how a real warning gets ignored.
//
// PRECISION NOTES (each of these was a measured false positive):
//   compile(   -> negative lookbehind so `re.compile(` / `ast.compile(` don't
//                 match. Bare `compile()` IS dynamic execution and stays high.
//   open(...w) -> only write modes (w/a/x/+). `open(p, "r")` is a READ.
//   group      -> bare `group` matched `m.group(1)` in every regex script.
//                 Dropped to the specific privilege words + etc/group.
//   bind(      -> matched `dict.bind(` / SQLAlchemy. Scoped to socket.*.
//   signal     -> matched `import signal` and signal.SIGINT. Now only the
//                 actual kills (os.kill, SIGKILL/SIGTERM, signal.signal).
//   threading  -> `import threading` is ordinary Python. Informational only.
//   `backticks -> command substitution is a SHELL construct; it fired on
//                 markdown inside Python docstrings. Shell languages only.

const DANGEROUS_PATTERNS = [
  // ── high: executes arbitrary code, destroys data, or pipes to a shell ──
  // NOTE: __import__ is deliberately NOT in this rule — it has two dedicated
  // rules below, because __import__(variable) and __import__("literal") are
  // different risks. Listing it here made both high and re-introduced the FP.
  //
  // The trailing `\s*[^\s)]` requires an ARGUMENT. Empty `eval()` / `exec()` /
  // `compile()` are TypeErrors that execute nothing, and prose writes functions
  // as `name()` when referring to them — which is exactly how xyzo's own
  // security linter got blocked for containing the string "eval()/exec()".
  // Every real call has an argument, so this costs no detection.
  { pattern: /(?<![.\w])(?:exec|eval|compile)\s*\(\s*[^\s)]/g,
    danger: 'Dynamic code execution', level: 'high' },
  // A STRING reaching a shell is the injection vector. `os.system("ls " + x)`
  // and `Popen(cmd, shell=True)` both hand interpolation to /bin/sh. Argument
  // required for the same reason as above: `os.system()` in prose is a name.
  //
  // `shell=True` must be preceded by `(` or `,` — that is where a keyword
  // argument can legally appear. Requiring it ignores prose that merely names
  // the flag ("subprocess with shell=True — use an argument list"), which is
  // how xyzo's security linter's own rule message tripped the gate.
  { pattern: /os\.(?:system|popen)\s*\(\s*[^\s)]|(?:\(|,)\s*shell\s*=\s*True/g,
    danger: 'Shell command execution', level: 'high' },
  // Reverse shell: an interactive shell wired to a socket or pipe. This is the
  // canonical exfiltration shape (`socket + os.dup2 + /bin/sh -i`), and no
  // single sub-pattern of it reached 'high' on its own — a full reverse shell
  // only rated medium, which meant an anonymous caller could submit one.
  { pattern: /['"]\/bin\/(?:ba)?sh['"]\s*,\s*['"]-i['"]/g,
    danger: 'Interactive shell over a pipe (reverse shell)', level: 'high' },
  // An ARGUMENT VECTOR is not: `subprocess.run(["psql", "-h", host])` passes
  // each element as one argv slot, never through a shell — it is the safe
  // pattern this codebase itself recommends. It still spawns a process, so it
  // is recorded (medium) and reaches the AI review, but it does not demand an
  // identity. Conflating the two made every e2e test un-runnable anonymously.
  { pattern: /subprocess\.(?:call|run|Popen|check_output|check_call)\s*\(/g,
    danger: 'Process spawning', level: 'medium' },
  // __import__(variable) is attacker-controlled module loading; __import__("x")
  // is a static import with extra steps — equivalent to `import x`.
  { pattern: /__import__\s*\(\s*(?!["'])/g,
    danger: 'Dynamic code execution', level: 'high' },
  { pattern: /__import__\s*\(\s*["']/g,
    danger: 'Dynamic import', level: 'medium' },
  { pattern: /\brm\s+-[rf][rf]?\b|del\s+\/|rmdir\s+\//g,
    danger: 'Recursive file deletion', level: 'high' },
  { pattern: /\bmemfd\w*|\bfexecve\b/g,
    danger: 'Memory file execution', level: 'high' },
  { pattern: /\b(?:curl|wget)\b[^|]{0,120}\|\s*(?:ba)?sh\b/g,
    danger: 'Pipe to shell', level: 'high' },
  { pattern: /\|\s*(?:ba)?sh\b|&&\s*rm\s+-/g,
    danger: 'Shell operators', level: 'high' },
  { pattern: /:\(\)\s*{\s*:\|:\s*&\s*}\s*;|:\(\)\s*{\s*:&\s*};:/g,
    danger: 'Fork bomb', level: 'high' },
  { pattern: /https?:\/\/[\w\.-]+\/[\w\.-]*\.(?:php|asp|jsp)\b/g,
    danger: 'Web exploit patterns', level: 'high' },

  // ── medium: real capability, worth an identity before we allow it ──────
  // The mode must be the SECOND argument and a short token ("w", "a+", "rb+").
  // The old rule let [^'"]* span `", encoding="utf-8", errors="replace`, so a
  // READ — `open(path, "r", encoding=...)` — matched, because "encoding"
  // contains an 'a'. That is how 11 of our own 15 samples were filed as file
  // WRITES: a scanner crying wolf teaches people to ignore it.
  { pattern: /open\s*\(\s*[^,)]*\s*,\s*['"][rwa+bx]*[wax+][rwa+bx]*['"]/g,
    danger: 'File write operations', level: 'medium' },
  { pattern: /\b(?:chmod|chown|chgrp)\s+\d{3,4}|\bchown\b|\bchgrp\b/g,
    danger: 'Permission changes', level: 'medium' },
  { pattern: /\b(?:curl|wget|ssh|telnet|netcat)\b|\bnc\s+-/g,
    danger: 'Network tools', level: 'medium' },
  { pattern: /socket\.(?:AF_INET6?|SOCK_STREAM|SOCK_DGRAM|create_connection|bind|listen)\b/g,
    danger: 'Network socket creation', level: 'medium' },
  { pattern: /\b(?:mount|umount)\s+|\bpivot_root\b|\bchroot\b/g,
    danger: 'Filesystem manipulation', level: 'medium' },
  { pattern: /\bptrace\b|\bprctl\b|\bpersonality\s*=/g,
    danger: 'Process manipulation', level: 'medium' },
  { pattern: /base64\s+(?:-d|--decode)\b|decode\s*\(\s*base64/g,
    danger: 'Encoded payload', level: 'medium' },
  { pattern: /\bresource\.setrlimit\b|\bcgroups?\b/g,
    danger: 'Resource limit manipulation', level: 'medium' },
  { pattern: /\b(?:cat|less|head|tail)\s+\/etc\/(?:passwd|shadow|group)\b/g,
    danger: 'System file access', level: 'medium' },

  // ── low: ordinary, informational — recorded but never blocks anon ─────
  { pattern: /\b(?:import|from)\s+(?:subprocess|pty|multiprocessing)\b/g,
    danger: 'System access imports', level: 'low' },
  { pattern: /\b(?:import|from)\s+(?:socket|requests|httpx?|urllib|aiohttp)\b/g,
    danger: 'Network imports', level: 'low' },
  { pattern: /\b(?:import|from)\s+(?:os|sys|shutil|pathlib)\b/g,
    danger: 'OS imports', level: 'low' },
  { pattern: /\b(?:passwd|shadow|sudo|su)\b/g,
    danger: 'Privilege escalation patterns', level: 'low' },
  { pattern: /\b(?:os\.kill|signal\.signal)\b|\bSIG(?:KILL|TERM)\b/g,
    danger: 'Signal handling', level: 'low' },
  { pattern: /\b(?:multiprocessing|threading|concurrent\.futures)\b/g,
    danger: 'Process/thread spawning', level: 'low' },
];

const DANGEROUS_JS = [
  { pattern: /require\s*\(\s*['"]child_process['"]\s*\)|from\s*['"]node:child_process['"]/g,
    danger: 'Child process module', level: 'high' },
  { pattern: /(?<![.\w])(?:eval|Function)\s*\(/g,
    danger: 'Dynamic code execution', level: 'high' },
  { pattern: /\b(?:child_process\.)?(?:exec|execSync|spawn|spawnSync|fork)\s*\(/g,
    danger: 'Process spawning', level: 'high' },
  { pattern: /\bfs\.(?:writeFileSync|rmSync|unlinkSync|mkdirSync)\s*\(/g,
    danger: 'Filesystem manipulation', level: 'medium' },
  { pattern: /\b(?:http|https)\.request\s*\(|\bnet\.connect\s*\(/g,
    danger: 'Network requests', level: 'medium' },
  { pattern: /\bprocess\.(?:exit|kill)\s*\(/g,
    danger: 'Process control', level: 'medium' },
  { pattern: /\b(?:globalThis|window)\s*\.|\bglobal\s*\[/g,
    danger: 'Global access', level: 'low' },
  { pattern: /\b(?:__dirname|__filename|module\.exports)\b/g,
    danger: 'Module introspection', level: 'low' },
];

// Shell languages: command substitution is MEANINGFUL here (and nowhere else).
const DANGEROUS_SHELL = [
  { pattern: /\$\([^)]+\)|`[^`]+`/g, danger: 'Command substitution', level: 'high' },
  { pattern: /\b(?:curl|wget)\b[^|]{0,120}\|\s*(?:ba)?sh\b/g,
    danger: 'Pipe to shell', level: 'high' },
  { pattern: /\b(?:curl|wget|ssh|telnet|netcat)\b|\bnc\s+-/g,
    danger: 'Network tools', level: 'medium' },
  { pattern: /\brm\s+-[rf][rf]?\b/g, danger: 'Recursive file deletion', level: 'high' },
  { pattern: />\s*\/dev\/null/g, danger: 'Output suppression', level: 'low' },
  { pattern: /\$\{?\w+\}?/g, danger: 'Variable expansion', level: 'low' },
];

const DANGEROUS_GO = [
  { pattern: /exec\.Command|syscall\./g, danger: 'System calls', level: 'high' },
  { pattern: /os\.(?:Open|Remove|Rename|Mkdir)\s*\(/g,
    danger: 'Filesystem operations', level: 'medium' },
  { pattern: /net\.Dial|http\.(?:Get|Post|Listen)\s*\(/g,
    danger: 'Network operations', level: 'medium' },
];

const DANGEROUS_RUST = [
  { pattern: /std::process::Command/g, danger: 'System calls', level: 'high' },
  { pattern: /\bunsafe\s*{/g, danger: 'Unsafe blocks', level: 'medium' },
  { pattern: /std::fs::|std::net::/g, danger: 'System/network access', level: 'medium' },
  { pattern: /spawn/g, danger: 'Process spawning', level: 'low' },
];

const LANGUAGE_PATTERNS = {
  python: DANGEROUS_PATTERNS,
  node: DANGEROUS_JS,
  javascript: DANGEROUS_JS,
  ruby: DANGEROUS_PATTERNS,
  php: DANGEROUS_PATTERNS,
  perl: DANGEROUS_PATTERNS,
  bash: DANGEROUS_SHELL,
  shell: DANGEROUS_SHELL,
  go: DANGEROUS_GO,
  rust: DANGEROUS_RUST,
};

const LEVEL_RANK = { low: 0, medium: 1, high: 2 };

// Blank comments and triple-quoted strings (docstrings) BEFORE matching,
// replacing them with spaces so every reported `position` still maps to the
// original source. Regular string literals are left intact on purpose: several
// rules need their content (`open(p, "w")`, `__import__("x")`), and a rule
// that can't see the argument it grades on is worse than no rule.
//
// Without this, a scanner flags code that merely TALKS about dangerous code —
// linters, rule tables, test fixtures, security docs. Measured: xyzo's own
// security linter was blocked high for containing the string "eval()/exec()".
//
// `#` inside a regular string must NOT start a comment, so the scan tracks
// string state rather than using a naive regex.
function _blankProse(code, style) {
  const out = code.split('');
  const n = code.length;
  const isPy = style === 'hash-triple';      // python, ruby, php, perl
  const isC = style === 'slash';             // node, go, rust
  const isShell = style === 'hash';          // bash — no triple quotes
  let i = 0;

  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== '\n') out[k] = ' ';
  };

  while (i < n) {
    const c = code[i];

    if (isPy && (c === '"' || c === "'")) {
      const q = c;
      const triple = code.startsWith(q + q + q, i);
      if (triple) {
        const end = code.indexOf(q + q + q, i + 3);
        const stop = end === -1 ? n : end + 3;
        blank(i, stop);          // docstring — fully blanked
        i = stop;
      } else {
        // ordinary literal: skip over it unblanked so rules can still read it
        i++;
        while (i < n && code[i] !== q) {
          if (code[i] === '\\') i++;
          if (code[i] === '\n') break;   // unterminated single-line literal
          i++;
        }
        i++;
      }
      continue;
    }

    if ((isPy || isShell) && c === '#') {
      let j = i;
      while (j < n && code[j] !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }

    if (isC && c === '/' && code[i + 1] === '/') {
      let j = i;
      while (j < n && code[j] !== '\n') j++;
      blank(i, j);
      i = j;
      continue;
    }
    if (isC && c === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }

    i++;
  }
  return out.join('');
}

const PROSE_STYLE = {
  python: 'hash-triple', ruby: 'hash-triple', php: 'hash-triple',
  perl: 'hash-triple', node: 'slash', javascript: 'slash',
  go: 'slash', rust: 'slash', bash: 'hash', shell: 'hash',
};

function safetyCheck(code, language) {
  const issues = [];
  const patterns = LANGUAGE_PATTERNS[language] || DANGEROUS_PATTERNS;
  const scannable = _blankProse(code, PROSE_STYLE[language] || 'hash-triple');

  for (const { pattern, danger, level } of patterns) {
    // Reset lastIndex: these are /g regexes reused across requests, and a
    // leftover index would make the SAME code scan differently on call #2.
    pattern.lastIndex = 0;
    const m = pattern.exec(scannable);
    if (m) {
      issues.push({
        danger,
        level,
        match: m[0].slice(0, 120),
        position: m.index,
      });
    }
  }

  if (code.length > 50000) {
    issues.push({
      danger: 'Code too long',
      level: 'low',
      match: `${code.length} characters`,
      position: 0,
    });
  }

  return {
    safe: issues.length === 0,
    issues,
    language,
    scannedAt: new Date().toISOString(),
  };
}

// Severity is the MAX level present — never inferred from the label text.
function getDangerLevel(issues) {
  if (!issues || issues.length === 0) return 'clear';
  let worst = 'low';
  for (const i of issues) {
    const lvl = i.level || 'low';
    if ((LEVEL_RANK[lvl] ?? 0) > LEVEL_RANK[worst]) worst = lvl;
  }
  return worst;
}

module.exports = { safetyCheck, getDangerLevel, LANGUAGE_PATTERNS };
