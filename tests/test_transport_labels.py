#!/usr/bin/env python3
"""tests/test_transport_labels.py — a local disk failure must never be
reported as "the hub is down".

Why this exists (2026-12-03): on a Mac whose ~/.local/share was root-owned
(after an earlier `sudo` run), every hub call died inside opener() →
ensure_dirs() with PermissionError. do_http swallowed it as "network error:
[Errno 13] Permission denied", `blnq nodes` then printed "cannot reach the
hub (HTTP 0) — is https://blnq.org up?", and `blnq debug` matched the
generic network entry and blamed the user's VPN — while curl was getting
HTTP 200 from the hub the whole time.

Pinned here:
  * filesystem failures are labelled "local error", network ones "network error"
  * the debug knowledge base ranks the permission entry ABOVE "network error"
    for the exact string that misled the user
  * `blnq nodes` surfaces the transport reason instead of a bare HTTP 0

Run: python3 tests/test_transport_labels.py      Tier: fast-local
"""

import argparse
import contextlib
import errno
import importlib.util
import io
import os
import pathlib
import socket
import tempfile
import urllib.error

HERE = pathlib.Path(__file__).resolve().parent
CLI = HERE.parent / "blnq-cli.py"

TMP = pathlib.Path(tempfile.mkdtemp(prefix="blnq-transport-labels-"))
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


print("1. the label says which side failed")
check("PermissionError → local error",
      cli._transport_error(PermissionError(13, "Permission denied",
                                           "/Users/x/.local/share/blnq"))
      .startswith("local error"))
check("FileNotFoundError → local error",
      cli._transport_error(FileNotFoundError(2, "No such file", "/x"))
      .startswith("local error"))
check("ENOSPC → local error",
      cli._transport_error(OSError(errno.ENOSPC, "No space left on device"))
      .startswith("local error"))
check("URLError → network error",
      cli._transport_error(urllib.error.URLError("timed out"))
      .startswith("network error"))
check("socket.timeout → network error",
      cli._transport_error(socket.timeout("timed out"))
      .startswith("network error"))
check("plain ConnectionError → network error",
      cli._transport_error(ConnectionResetError(104, "Connection reset"))
      .startswith("network error"))
check("URLError wrapping a missing file → local error",
      cli._transport_error(urllib.error.URLError(
          FileNotFoundError(2, "No such file", "/x/api/attest/subject/abc")))
      .startswith("local error"))
check("URLError wrapping a timeout → network error",
      cli._transport_error(urllib.error.URLError("timed out"))
      .startswith("network error"))

print("2. blnq debug blames the right thing for the real-world string")
MISLEADING = ("network error: [Errno 13] Permission denied: "
              "'/Users/asher/.local/share/blnq'")
hits = cli._debug_match(MISLEADING)
top = hits[0][0] if hits else ""
check("permission entry ranks first", "not writable" in top,
      f"(top={top!r}, hits={[h[0] for h in hits[:3]]})")
check("…and its advice is a chown, not a VPN reboot",
      hits and "chown" in hits[0][2], str(hits[:1]))

print("3. blnq nodes names the reason instead of asking if the hub is up")
cli.do_http = lambda *a, **k: (0, MISLEADING)
err = io.StringIO()
rc = 0
try:
    with contextlib.redirect_stderr(err):
        cli.cmd_nodes(argparse.Namespace(json=False))
except SystemExit as e:
    rc = e.code or 0
out = err.getvalue()
check("exits non-zero", rc != 0, f"(rc={rc})")
check("…prints the real reason", "Permission denied" in out, out[:160])
check("…does NOT ask whether blnq.org is up",
      "is https://blnq.org up?" not in out, out[:160])
check("…points at blnq doctor", "blnq doctor" in out, out[:200])

print()
print(f"  {PASS} passed, {FAIL} failed")
raise SystemExit(1 if FAIL else 0)
