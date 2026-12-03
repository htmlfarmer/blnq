#!/usr/bin/env python3
"""tests/test_printf_args.py — every printf must have one conversion per arg.

Why this exists (2026-12-03): POSIX printf REUSES the format string for
every extra argument, so

    printf '  %son macOS, volunteer mode needs a runtime...\n' "$DIM" "$RST"

has one %s but two args, so the whole line prints TWICE (the second time with
only the color reset as data). install.sh did this in two places — the macOS
sandbox advice and "to fix it right now" — and nothing in the suite noticed,
because it is a rendering bug, not a crash.

Audits every printf in the shell entry points with a real tokenizer (quotes,
command substitution nesting, redirections and pipelines stripped) so it can
live in the fast gate without false positives.

Run: python3 tests/test_printf_args.py      Tier: fast-local
"""

import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
SCRIPTS = ["install.sh", "blnq", "install-blnq.sh"]
D = "$"   # spelled out so this file never contains a dollar-brace sequence

CONV = re.compile(r"%(?:[-+ #0]*[0-9]*(?:\.[0-9]+)?[lhjztL]*)?[sdbfgqoxXeEiuc%]")
PRINTF = re.compile(r'''printf\s+(?:-[A-Za-z]+\s+)?(['"])(.*?)\1''')


def split_args(s: str) -> list:
    """Split a printf argument list the way the shell would: whitespace only
    at depth 0 outside quotes, stopping at a pipe, redirection or operator."""
    out, cur, stack = [], "", []
    i, n = 0, len(s)
    while i < n:
        c = s[i]
        if stack:
            if c == stack[-1]:
                stack.pop()
            elif c == "\\" and stack[-1] == '"':
                i += 2
                continue
            cur += c
            i += 1
            continue
        if c in "'\"":
            stack.append(c)
            cur += c
            i += 1
            continue
        if c == "\\":
            cur += s[i:i + 2]
            i += 2
            continue
        if s.startswith(D + "(", i):
            stack.append(")")
            cur += c
            i += 1
            continue
        if s.startswith(D + "{", i):
            stack.append("}")
            cur += c
            i += 1
            continue
        if c in "|&;<>":
            break
        if c.isspace():
            if cur:
                out.append(cur)
                cur = ""
            i += 1
            continue
        cur += c
        i += 1
    if cur:
        out.append(cur)
    return out


def audit(path: pathlib.Path) -> list:
    """Report printf calls whose conversion count does not match the args.

    Physical lines are joined when they end with a backslash — but the line
    number kept is the FIRST physical line, so a report points at the real
    printf (joining first made the numbers drift onto innocent lines)."""
    problems = []
    lines = path.read_text(encoding="utf-8", errors="replace").split("\n")
    i = 0
    while i < len(lines):
        lineno = i + 1
        logical = lines[i]
        while logical.rstrip().endswith("\\") and i + 1 < len(lines):
            i += 1
            logical = logical.rstrip()[:-1] + " " + lines[i]
        i += 1
        s = logical.strip()
        if not s.startswith("printf") or "<<" in s:
            continue
        s = s.replace("'\\''", "QQQ")           # shell's escaped quote
        m = PRINTF.search(s)
        if not m:
            continue                            # printf "$var" … — not auditable
        fmt = m.group(2)
        convs = len([c for c in CONV.findall(fmt) if c != "%%"])
        args = split_args(s[m.end():])
        if len(args) > convs:
            problems.append(
                f"{path.name}:{lineno}: {len(args)} args but only {convs} "
                f"conversion(s) — the extra arg re-prints the whole line")
        elif len(args) < convs:
            problems.append(
                f"{path.name}:{lineno}: {convs} conversion(s) but only {len(args)} "
                f"arg(s) — printf fills the rest with nothing")
    return problems


def main() -> int:
    all_problems = []
    checked = 0
    for name in SCRIPTS:
        p = ROOT / name
        if not p.exists():
            continue
        checked += 1
        all_problems += audit(p)
    if all_problems:
        print("  FAIL printf arg/conversion mismatches:")
        for pr in all_problems:
            print(f"    {pr}")
        return 1
    print(f"  ok   audited {checked} shell scripts — every printf has one "
          f"conversion per argument")
    return 0


if __name__ == "__main__":
    sys.exit(main())
