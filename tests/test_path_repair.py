#!/usr/bin/env python3
"""tests/test_path_repair.py — `blnq update`'s PATH repair must reach the
file a LOGIN shell reads.

Why this exists (2026-12-03): on macOS a new Terminal window is a login shell
and reads only ~/.bash_profile (or ~/.bash_login / ~/.profile) — never
~/.bashrc. install.sh learned that the hard way; ensure_path() (the repair
path for installs made before the installer persisted PATH) still wrote only
~/.bashrc, so `blnq update` could "repair" PATH while a fresh login still
said `blnq: command not found`.

Pinned here:
  * ensure_path() writes the guarded line into ~/.bashrc AND the login file
  * it creates ~/.bash_profile only when none of the three exists (so it can
    never shadow a file the user already had)
  * a pre-existing personal ~/.bash_profile is appended to, never replaced
  * re-running is idempotent — one line, second call says "already recorded"
  * SHELL=/bin/zsh → ~/.zshrc + ~/.zprofile

Stdlib only. Exit 0 = all pass.  Run: python3 tests/test_path_repair.py
Tier: fast-local
"""

import importlib.util
import os
import pathlib
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
CLI = HERE.parent / "blnq-cli.py"

TMP = pathlib.Path(tempfile.mkdtemp(prefix="blnq-path-repair-"))
HOME = TMP / "home"
HOME.mkdir()
BIN = TMP / "bin"
BIN.mkdir()
os.environ["HOME"] = str(HOME)
os.environ["BLNQ_BIN_DIR"] = str(BIN)
os.environ.pop("BLNQ_INSTALL_DIR", None)
os.environ["BLNQ_CONFIG_DIR"] = str(TMP / "config")
os.environ["BLNQ_STATE_DIR"] = str(TMP / "state")
os.environ["SHELL"] = "/bin/bash"

spec = importlib.util.spec_from_file_location("blnq_cli", CLI)
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)

PASS = FAIL = 0


def ok(msg: str) -> None:
    global PASS
    PASS += 1
    print(f"  ok   {msg}")


def bad(msg: str) -> None:
    global FAIL
    FAIL += 1
    print(f"  FAIL {msg}")


def guard_present(path: pathlib.Path) -> bool:
    """The line must be the self-guarding form, not a bare export."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return False
    return str(BIN) in text and 'case ":$PATH:"' in text


print("1. no profile files at all → both .bashrc and a NEW .bash_profile")
for name in (".bashrc", ".bash_profile", ".bash_login", ".profile"):
    (HOME / name).unlink(missing_ok=True)

state = cli.ensure_path()
if "added to" in state:
    ok(f"reports what it did: {state}")
else:
    bad(f"unexpected result: {state}")
if guard_present(HOME / ".bashrc"):
    ok("~/.bashrc carries the guarded line")
else:
    bad("~/.bashrc missing or unguarded")
if guard_present(HOME / ".bash_profile"):
    ok("~/.bash_profile created with the guarded line (login shells read it)")
else:
    bad("~/.bash_profile missing or unguarded — a fresh login would miss blnq")

print("2. idempotent: a second repair changes nothing")
state = cli.ensure_path()
if "already recorded" in state or "on PATH" in state:
    ok(f"second call is a no-op: {state}")
else:
    bad(f"second call did work again: {state}")
# Count the guarded LINE, not the path: one line mentions bin_dir twice
# (the guard pattern and the export).
for name in (".bashrc", ".bash_profile"):
    n = (HOME / name).read_text(encoding="utf-8").count('case ":$PATH:"')
    if n == 1:
        ok(f"{name} has the entry exactly once")
    else:
        bad(f"{name} has the entry {n} times")

print("3. a personal ~/.bash_profile is appended to, never replaced")
(HOME / ".bash_profile").write_text("export EDITOR=vim\n", encoding="utf-8")
(HOME / ".bashrc").unlink()
state = cli.ensure_path()
prof = (HOME / ".bash_profile").read_text(encoding="utf-8")
if "EDITOR=vim" in prof:
    ok("the user's own content survives")
else:
    bad("the user's own ~/.bash_profile content was clobbered")
if guard_present(HOME / ".bash_profile"):
    ok("the blnq line was appended alongside it")
else:
    bad("the blnq line was not appended")

print("4. zsh user → ~/.zshrc AND ~/.zprofile (login + ssh sessions)")
os.environ["SHELL"] = "/bin/zsh"
for name in (".zshrc", ".zprofile"):
    (HOME / name).unlink(missing_ok=True)
state = cli.ensure_path()
if "added to" in state:
    ok(f"reports what it did: {state}")
else:
    bad(f"unexpected result: {state}")
for name in (".zshrc", ".zprofile"):
    if guard_present(HOME / name):
        ok(f"~/{name} carries the guarded line")
    else:
        bad(f"~/{name} missing or unguarded")

print()
print(f"  {PASS} passed, {FAIL} failed")
raise SystemExit(1 if FAIL else 0)
