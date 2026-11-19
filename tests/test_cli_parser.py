#!/usr/bin/env python3
"""
Contract tests for blnq-cli.py's argparse surface.

Why this exists (2026-11-19): v0.6.6 shipped `help="half-share % for ..."`
with an unescaped percent. Python ≤3.13 only %-expands help when it is
RENDERED, so nothing caught it; Python 3.14 validates every help string at
add_argument() time, build_parser() raised, and every command died —
including `blnq update`, the one command that could have fetched the fix.

These checks run the REAL formatter path on whatever Python you have, so the
bug class fails loudly on 3.11 too, not just on a 3.14 box.

Also pins the registration rules from docs/STYLE-GUIDE.md §12 ("register in
four places"): COMMANDS table ↔ argparse subparser ↔ dotted resolution ↔
_print_sub_help.

Run:  python3 tests/test_cli_parser.py
Tier: fast-local (no hub, no db, no network)
"""

import argparse
import importlib.util
import io
import os
import re
import sys
from contextlib import redirect_stdout

THIS_DIR = os.path.dirname(os.path.abspath(__file__))
CLI_PATH = os.path.normpath(os.path.join(THIS_DIR, "..", "blnq-cli.py"))

spec = importlib.util.spec_from_file_location("blnq_cli", CLI_PATH)
blnq_cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(blnq_cli)

# Commands main() rewrites BEFORE argparse ever sees them, so their top-level
# subparser is legitimately absent from COMMANDS. Derived from the source
# below — if the rewrite goes away, this test notices.
def _main_rewrites() -> set:
    src = open(CLI_PATH, encoding="utf-8").read()
    return set(re.findall(r'cmd_parts\s*==\s*\["([a-z_]+)"\]', src))


# Commands main() dispatches before build_parser() runs — no subparser exists
# or is needed for them.
PRE_PARSER = {"_agent"}

# _print_sub_help debt. STYLE-GUIDE §12 says a missing entry is a bug, but
# 21 predate this test and inventing copy for all of them is a separate job.
# RATCHET: this set may only SHRINK. A new command without help fails here.
MISSING_HELP_OK = {
    "redo", "recheck", "keepalive", "vouch", "endorse", "object",
    "send", "leaderboard", "jobs list", "jobs submit", "jobs status",
    "jobs cancel", "watch", "credits", "artifact", "contact",
    "runs", "history", "why", "issues", "last",
}


def _subparser_actions(parser):
    """Every (name, subparser) pair reachable from here, depth-first."""
    for act in parser._actions:
        if isinstance(act, argparse._SubParsersAction):
            for name, sub in act.choices.items():
                yield name, sub
                yield from ((name + " " + n, s) for n, s in _subparser_actions(sub))


def _all_actions(parser):
    """Every action on every parser, including subparser choice pseudo-actions
    (those hold the `add_parser(help=...)` strings)."""
    for act in parser._actions:
        yield parser, act
        if isinstance(act, argparse._SubParsersAction):
            for choice in act._choices_actions:
                yield parser, choice
            for _name, sub in act.choices.items():
                yield from _all_actions(sub)


def check_help_expansion(parser) -> list:
    """Python 3.14 semantics: every truthy help string must survive %-expansion
    at REGISTRATION time. We call the real _expand_help, so a lone `%` raises
    here exactly as it would there."""
    fails = []
    for owner, act in _all_actions(parser):
        if not act.help:          # 3.14 gates on `if action.help`
            continue
        try:
            owner._get_formatter()._expand_help(act)
        except Exception as exc:
            label = "/".join(act.option_strings) or act.dest
            fails.append((label, f"{type(exc).__name__}: {exc}"))
    return fails


def check_format_help(parser) -> list:
    """Render help on every parser — the path a user hits with `--help`."""
    fails = []
    try:
        parser.format_help()
    except Exception as exc:
        fails.append(("<root>", f"{type(exc).__name__}: {exc}"))
    for name, sub in _subparser_actions(parser):
        try:
            sub.format_help()
        except Exception as exc:
            fails.append((name, f"{type(exc).__name__}: {exc}"))
    return fails


def check_commands_resolve(parser) -> list:
    """Every COMMANDS key must reach a top-level subparser (main() looks up
    cmd_parts[0] there), except the ones dispatched before parsing."""
    fails = []
    top = next(a for a in parser._actions
               if isinstance(a, argparse._SubParsersAction))
    for key in blnq_cli.COMMANDS:
        first = key.split()[0]
        if first in PRE_PARSER:
            continue
        if first not in top.choices:
            fails.append((key, f"first word {first!r} is not a top-level subparser"))
    return fails


def check_subparsers_reachable(parser) -> list:
    """Every top-level subparser must be dispatchable: in COMMANDS, a group
    parent (jobs/scripts…), or rewritten by main() before parsing."""
    fails = []
    top = next(a for a in parser._actions
               if isinstance(a, argparse._SubParsersAction))
    rewrites = _main_rewrites()
    for name, sub in top.choices.items():
        is_parent = any(isinstance(a, argparse._SubParsersAction)
                        for a in sub._actions)
        if name in blnq_cli.COMMANDS or is_parent or name in rewrites:
            continue
        fails.append((name, "not in COMMANDS, not a group parent, "
                            "and main() does not rewrite it"))
    return fails


def check_sub_help_coverage() -> tuple:
    """Every COMMANDS key needs a _print_sub_help entry (STYLE-GUIDE §12).
    Returns (new_violations, entries_now_covered)."""
    missing = []
    for key in blnq_cli.COMMANDS:
        if key in PRE_PARSER:
            continue
        buf = io.StringIO()
        with redirect_stdout(buf):
            blnq_cli._print_sub_help(key)
        if "(no help yet)" in buf.getvalue():
            missing.append(key)
    new = sorted(set(missing) - MISSING_HELP_OK)
    fixed = sorted(MISSING_HELP_OK - set(missing))
    return new, fixed


def run() -> int:
    passed = failed = 0

    def case(label, fails, hint=""):
        nonlocal passed, failed
        ok = not fails
        if ok:
            passed += 1
        else:
            failed += 1
        print(f"  {'✓' if ok else '✗'} {label}")
        for where, why in fails:
            print(f"      {where}: {why}")
        if not ok and hint:
            print(f"      → {hint}")

    print("blnq-cli.py parser contract")

    try:
        parser = blnq_cli.build_parser()
        print("  ✓ build_parser() constructs")
        passed += 1
    except Exception as exc:
        print(f"  ✗ build_parser() constructs: {type(exc).__name__}: {exc}")
        print("      → every command dies with this; fix the help string "
              "it names (literal % must be %%)")
        return 1

    case("every help string survives %-expansion (py3.14 add_argument)",
         check_help_expansion(parser),
         hint="literal % in a help string must be written %%")

    case("help renders on every subparser (blnq <cmd> --help)",
         check_format_help(parser),
         hint="same fix: escape the % as %%")

    case("every COMMANDS key reaches a subparser",
         check_commands_resolve(parser),
         hint="register it in build_parser() or in COMMANDS (STYLE-GUIDE §12)")

    case("every subparser is dispatchable",
         check_subparsers_reachable(parser),
         hint="add it to COMMANDS, make it a group parent, or rewrite it in main()")

    new_missing, fixed = check_sub_help_coverage()
    case("_print_sub_help covers every command (ratchet: may only shrink)",
         [(k, "no help entry — add one to the _print_sub_help table")
          for k in new_missing],
         hint="STYLE-GUIDE §12: '(no help yet)' is a bug")
    if fixed:
        print(f"  ℹ ratchet can shrink: remove from MISSING_HELP_OK: "
              f"{', '.join(fixed)}")

    print()
    print(f"  {passed} passed, {failed} failed")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(run())
