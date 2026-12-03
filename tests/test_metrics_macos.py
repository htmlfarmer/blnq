#!/usr/bin/env python3
"""tests/test_metrics_macos.py — a Mac must report memory and uptime.

Why this exists (2026-12-03): _collect_metrics() read /proc/meminfo and
/proc/uptime — Linux only — with fallbacks for Windows but not macOS, so
`blnq doctor` on eden (10.13.6) printed:

    mem:  ?/? MB (?%)

while `blnq llm bench` on the very same box happily printed RAM 12.0 GB
(it has its own sysctl read). The macOS path now goes sysctl hw.memsize +
vm_stat for memory and sysctl kern.boottime for uptime.

The parsers are PURE functions over the command output, so they are tested
here on Linux with real canned output — including a16 KiB page size, which
is what Apple Silicon reports.

Run: python3 tests/test_metrics_macos.py      Tier: fast-local
"""

import importlib.util
import os
import pathlib
import sys
import tempfile

HERE = pathlib.Path(__file__).resolve().parent
CLI = HERE.parent / "blnq-cli.py"

TMP = pathlib.Path(tempfile.mkdtemp(prefix="blnq-metrics-"))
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


VM_STAT_4K = """Mach Virtual Memory Statistics: (page size of 4096 bytes)
Pages free:                               100000.
Pages active:                            1000000.
Pages inactive:                           500000.
Pages speculative:                         50000.
Pages wired down:                         400000.
"""

VM_STAT_16K = """Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                1000.
Pages active:                             9000.
Pages inactive:                            2000.
Pages speculative:                          500.
"""

EIGHT_GIB = 8589934592
SIXTEEN_GIB = 17179869184

print("1. vm_stat parsing (Intel, 4 KiB pages)")
got = cli._parse_vm_stat(VM_STAT_4K, EIGHT_GIB)
# free+inactive+speculative = 650000 pages * 4096 = 2662400000 B = 2600000 KiB
check("total is the sysctl size in KiB", got == (8388608, 2600000), f"(got {got})")
check("…and used = total - available", got[0] - got[1] == 5788608, f"(got {got})")

print("2. vm_stat parsing (Apple Silicon, 16 KiB pages)")
got = cli._parse_vm_stat(VM_STAT_16K, SIXTEEN_GIB)
# 3500 pages * 16384 = 57344000 B = 56000 KiB
check("page size from the output is honoured", got == (16777216, 56000), f"(got {got})")

print("3. it can never claim more memory than exists")
huge = VM_STAT_4K.replace("Pages free:                               100000.",
                          "Pages free:                            999999999.")
got = cli._parse_vm_stat(huge, EIGHT_GIB)
check("available is clamped to total", got is not None and got[1] <= got[0], f"(got {got})")

print("4. nonsense input says 'unknown' instead of guessing")
check("not vm_stat at all -> None", cli._parse_vm_stat("hello", EIGHT_GIB) is None)
check("zero size -> None", cli._parse_vm_stat(VM_STAT_4K, 0) is None)
check("garbage boottime -> None", cli._parse_boottime("nonsense") is None)
check("real boottime -> epoch",
      cli._parse_boottime("{ sec = 1764000000, usec = 123456 }") == 1764000000)

print("5. the wrappers behave on THIS platform")
if sys.platform == "darwin":
    # On a Mac they must return real numbers — that is the whole point.
    got = cli._mac_mem_kb()
    check("_mac_mem_kb() returns (total, available)",
          isinstance(got, tuple) and got[0] > 0 and 0 <= got[1] <= got[0],
          f"(got {got})")
    up = cli._mac_uptime_s()
    check("_mac_uptime_s() returns a positive uptime",
          isinstance(up, int) and up > 0, f"(got {up})")
    check("total is plausible (>= 1 GiB)",
          got is not None and got[0] >= 1024 * 1024, f"(got {got})")
else:
    # Off-macOS both commands fail (no sysctl hw.memsize / kern.boottime) —
    # they must say None, not raise and not invent numbers.
    check("_mac_mem_kb() is None off-macOS", cli._mac_mem_kb() is None)
    check("_mac_uptime_s() is None off-macOS", cli._mac_uptime_s() is None)

print("6. _collect_metrics still reports memory (Linux regression guard)")
m = cli._collect_metrics()
check("mem_total_mb present", isinstance(m.get("mem_total_mb"), int),
      f"(keys: {sorted(m)[:8]}…)")
check("mem_used_mb <= mem_total_mb",
      m.get("mem_used_mb", 0) <= m.get("mem_total_mb", 0))
check("disk numbers present", isinstance(m.get("disk_total_gb"), (int, float)))

print()
print(f"  {PASS} passed, {FAIL} failed")
raise SystemExit(1 if FAIL else 0)
