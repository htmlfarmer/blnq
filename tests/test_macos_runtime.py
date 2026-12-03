#!/usr/bin/env python3
"""tests/test_macos_runtime.py — pick a container runtime this Mac can RUN.

Why this exists (2026-12-03): `blnq docker` on eden (macOS 10.13.6 High
Sierra) went straight for the 600MB Docker Desktop dmg — which cannot launch
there — and MacPorts' `docker` port would only have installed a CLIENT with
no daemon behind it (a green install that changes nothing).

The route is now decided from the OS version FIRST, using the vendors' own
floors (checked 2026-12-03):

    colima          macOS 13+   (colima.run FAQ: "Colima requires macOS 13")
    lima            macOS 11+   (lima-vm/lima discussion #923)
    Docker Desktop  macOS 10.15+ (Intel builds; Virtualization.framework is 11+)

Pinned here:
  * version parsing, including the Darwin-vs-macOS trap (platform.release()
    on a Mac gives the KERNEL, e.g. 17.7.0 — never use it for this)
  * the whole route matrix, above all the eden case (10.13 -> "unsupported")
  * cmd_install on an unsupported macOS dies with the MacPorts explanation
    BEFORE downloading anything

Run: python3 tests/test_macos_runtime.py      Tier: fast-local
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

TMP = pathlib.Path(tempfile.mkdtemp(prefix="blnq-macos-route-"))
(TMP / "home").mkdir()
os.environ["HOME"] = str(TMP / "home")
os.environ["BLNQ_CONFIG_DIR"] = str(TMP / "config")
os.environ["BLNQ_STATE_DIR"] = str(TMP / "state")
os.environ.pop("BLNQ_INSTALL_DIR", None)
os.environ.pop("BLNQ_BIN_DIR", None)

spec = importlib.util.spec_from_file_location("blnq_cli", CLI)
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)

PASS = FAIL = 0


def check(desc: str, cond: bool, detail: str = "") -> None:
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  ok   {desc}")
    else:
        FAIL += 1
        print(f"  FAIL {desc} {detail}")


print("1. macOS version parsing")
check("10.13.6 -> (10,13,6)", cli._parse_macos_version("10.13.6") == (10, 13, 6))
check("13.5 -> (13,5)", cli._parse_macos_version("13.5") == (13, 5))
check("garbage -> ()", cli._parse_macos_version("n/a") == ())
check("empty -> ()", cli._parse_macos_version("") == ())

print("2. the route matrix (vendor floors)")
R = cli._macos_runtime_route
check("eden: 10.13.6 + MacPorts -> unsupported",
      R((10, 13, 6), has_port=True) == "unsupported")
check("10.14 Mojave -> unsupported", R((10, 14, 6)) == "unsupported")
check("10.15 Catalina -> Docker Desktop", R((10, 15, 7)) == "docker-desktop")
check("12 Monterey -> Docker Desktop", R((12, 6, 1)) == "docker-desktop")
check("13 Ventura + MacPorts -> colima-macports",
      R((13, 0, 0), has_port=True) == "colima-macports")
check("13 Ventura + Homebrew -> colima-brew",
      R((13, 0, 0), has_brew=True) == "colima-brew")
check("13 Ventura, no package manager -> Docker Desktop",
      R((13, 0, 0)) == "docker-desktop")
check("15 + a working docker -> already",
      R((15, 1), docker_ok=True) == "already")
check("unknown version keeps the old behaviour -> docker-desktop",
      R(()) == "docker-desktop")
check("a working runtime beats the version gate",
      R((10, 13, 6), docker_ok=True) == "already")

print("3. package-manager discovery never raises")
for fn in (cli._macports_bin, cli._brew_bin):
    v = fn()
    check(f"{fn.__name__}() -> None or str", v is None or isinstance(v, str),
          f"(got {v!r})")

print("4. cmd_install on an unsupported macOS dies BEFORE any download")
_saved = (sys.platform, getattr(cli.platform, "mac_ver", None),
          getattr(cli, "_docker_cli_ok", None),
          getattr(cli, "_macports_bin", None))
try:
    sys.platform = "darwin"
    cli.platform.mac_ver = lambda: ("10.13.6", ("", "", "", "", "x86_64"))
    cli._docker_cli_ok = lambda: False
    cli._macports_bin = lambda: "/opt/local/bin/port"   # eden has MacPorts
    err = io.StringIO()
    rc = 0
    try:
        with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
            cli.cmd_install(argparse.Namespace(what="docker"))
    except SystemExit as e:
        rc = e.code or 0
    out = err.getvalue()
    check("exits non-zero", rc != 0, f"(rc={rc})")
    check("names the OS it refused", "10.13.6" in out, out[:200])
    check("explains the MacPorts trap",
          "CLIENT only" in out, out[:300])
    check("offers real options, not just 'failed'",
          "bubblewrap" in out and "macOS 13+" in out, out[:400])
    check("never blames the network/hub",
          "hub" not in out.lower() or "blnq.org" not in out, out[:300])
finally:
    sys.platform, cli.platform.mac_ver, cli._docker_cli_ok, cli._macports_bin = _saved

print()
print(f"  {PASS} passed, {FAIL} failed")
raise SystemExit(1 if FAIL else 0)
