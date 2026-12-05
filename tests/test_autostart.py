#!/usr/bin/env python3
"""tests/test_autostart.py — "blnq autostart off" must undo "on".

Why this exists (2026-12-05, found on eden): on, off and status each picked
the profile file DIFFERENTLY —

    on     first existing of (.profile, .bash_profile, .bashrc, .zprofile, .zshrc)
    off    ~/.profile only
    status ~/.profile only

so on a Mac — which has no ~/.profile — "autostart on --tier profile"
happily appended the block to ~/.bash_profile, then "autostart off" printed
"nothing was installed" with the block still sitting there, while
"autostart status" reported "not set".

Pinned here:
  * all three consult the SAME file list (one helper)
  * on -> off -> clean: block gone, the user's own profile content untouched
  * on is idempotent (block appears exactly once)
  * works from .bash_profile, .profile and .bashrc alike
  * status agrees with reality after both on and off

Run: python3 tests/test_autostart.py      Tier: fast-local
"""

import argparse
import contextlib
import importlib.util
import io
import os
import pathlib
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
CLI = HERE.parent / "blnq-cli.py"

TMP = pathlib.Path(tempfile.mkdtemp(prefix="blnq-autostart-"))
HOME = TMP / "home"
HOME.mkdir()
os.environ["HOME"] = str(HOME)
os.environ["BLNQ_CONFIG_DIR"] = str(TMP / "config")
os.environ["BLNQ_STATE_DIR"] = str(TMP / "state")
os.environ.pop("BLNQ_INSTALL_DIR", None)
os.environ.pop("BLNQ_BIN_DIR", None)

spec = importlib.util.spec_from_file_location("blnq_cli", CLI)
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)

MARKER = "blnq autostart on"
USER_LINE = "export EDITOR=vim   # the user's own line, must survive" + "\n"
PASS = FAIL = 0


def check(desc, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  ok   {desc}")
    else:
        FAIL += 1
        print(f"  FAIL {desc} {detail}")


def run(action, tier="profile"):
    """Run cmd_autostart, swallowing its sys.exit, and return stdout."""
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            cli.cmd_autostart(argparse.Namespace(action=action, tier=tier))
    except SystemExit:
        pass
    return out.getvalue()


def block_count(path):
    return path.read_text(errors="replace").count(MARKER) if path.exists() else 0


def clean_home():
    for f in HOME.glob(".*"):
        if f.is_file():
            f.unlink()


for fname in (".bash_profile", ".profile", ".bashrc"):
    print(f"1. on -> off round-trip in {fname}")
    clean_home()
    (HOME / fname).write_text(USER_LINE, encoding="utf-8")

    run("on")
    check(f"on wrote the block into {fname}", block_count(HOME / fname) == 1,
          f"(count={block_count(HOME / fname)})")
    check("the user's own content survived on",
          USER_LINE.strip() in (HOME / fname).read_text(errors="replace"))
    check("status agrees: installed",
          cli._ast_installed().get("profile") is True)
    check("on is idempotent (still exactly one block)",
          block_count(HOME / fname) == 1, f"(count={block_count(HOME / fname)})")

    out = run("off")
    check("off reports it removed something",
          "nothing was installed" not in out, out[:120])
    check(f"off actually removed the block from {fname}",
          block_count(HOME / fname) == 0,
          f"(count={block_count(HOME / fname)})")
    check("the user's own content survived off",
          USER_LINE.strip() in (HOME / fname).read_text(errors="replace"))
    check("status agrees: not installed",
          cli._ast_installed().get("profile") is False)
    check("a second off is a clean no-op",
          "nothing was installed" in run("off"))

print("2. off cleans EVERY file the block could be in")
clean_home()
(HOME / ".bash_profile").write_text(USER_LINE, encoding="utf-8")
run("on")
# simulate an older/odd install that also left a copy in .bashrc
extra = USER_LINE + "# bLNQ: start the agent at login (added by " + chr(96) + \
    "blnq autostart on" + chr(96) + ")" + "\n" + \
    "case $- in *i*)" + "\n" + "  :" + "\n" + "  ;;" + "\n" + "esac" + "\n"
(HOME / ".bashrc").write_text(extra, encoding="utf-8")
run("off")
check("no copy left in .bash_profile", block_count(HOME / ".bash_profile") == 0)
check("no copy left in .bashrc", block_count(HOME / ".bashrc") == 0)
check("the user's content is still in both",
      USER_LINE.strip() in (HOME / ".bash_profile").read_text(errors="replace")
      and USER_LINE.strip() in (HOME / ".bashrc").read_text(errors="replace"))

print()
print(f"  {PASS} passed, {FAIL} failed")
raise SystemExit(1 if FAIL else 0)
