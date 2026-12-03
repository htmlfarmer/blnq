#!/usr/bin/env bash
# tests/test_install_python.sh — install.sh must pick a Python that RUNS.
#
# Why this exists (2026-12-03): a macOS install printed
#
#     ✓ python     unknown
#     ✗ downloaded blnq-cli.py failed its healthcheck (it cannot start)
#     → the hub may be serving a broken build — retry in a minute
#
# …and the hub was fine. `command -v python3` had matched the Xcode Command
# Line Tools stub (it exists, runs nothing), the version probe fell back to
# "unknown", and the healthcheck then ran under an interpreter that cannot
# start. Pinned here so it cannot come back:
#   1. an interpreter that cannot run code → dies BEFORE downloading, with
#      Python advice (xcode-select / brew / python.org), never hub advice
#   2. no python at all                    → dies with install advice, never
#      hub advice
#   3. a working python                    → installs, banner shows a real
#      version + path, wrapper runs the client end-to-end
#   4. the wrapper skips a broken candidate → uses the next working one
#
# BLNQ_HUB points the installer at this checkout over file:// — no network.
# BLNQ_PYTHON pins the interpreter search list (the seam install.sh exposes).
#
# Run: bash tests/test_install_python.sh        Tier: fast-local
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/blnq-install-py.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
export HOME="$TMP/home"
mkdir -p "$HOME"

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); printf '  ok   %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  FAIL %s\n' "$1"; }
has()   { if printf '%s' "$OUT" | grep -qF -- "$2"; then ok "$1"; else bad "$1 (missing: $2)"; fi; }
hasnt() { if printf '%s' "$OUT" | grep -qF -- "$2"; then bad "$1 (unexpected: $2)"; else ok "$1"; fi; }
hasre() { if printf '%s' "$OUT" | grep -qE -- "$2"; then ok "$1"; else bad "$1 (no match: $2)"; fi; }
rc_is() { if [[ "$RC" -eq "$2" ]]; then ok "$1"; else bad "$1 (rc=$RC, wanted $2)"; fi; }
rc_not0() { if [[ "$RC" -ne 0 ]]; then ok "$1"; else bad "$1 (rc=0, wanted a failure)"; fi; }

run_install() { # $1 = prefix
    OUT="$(BLNQ_HUB="file://$ROOT" bash "$ROOT/install.sh" --yes --no-llm --no-service --no-sandbox --prefix="$1" 2>&1)"
    RC=$?
}

# A stand-in for macOS High Sierra's /usr/bin/python3: it exists (so
# `command -v python3` succeeds) and exits 1 without running anything.
STUB="$TMP/stub"
mkdir -p "$STUB"
cat > "$STUB/python3" <<'STUBEOF'
#!/bin/bash
echo "xcode-select: error: tool xcode-select requires Xcode, but active developer directory '/Library/Developer/CommandLineTools' is a command line tools instance" >&2
exit 1
STUBEOF
chmod +x "$STUB/python3"

# A fake Linux `uname`, so scenario 2 exercises the non-Darwin advice path
# even when this test runs ON a Mac (on Darwin the installer would
# bootstrap a Python instead of dying — that is scenario 5).
LFAKE="$TMP/linuxbin"; mkdir -p "$LFAKE"
cat > "$LFAKE/uname" <<'LUNEOF'
#!/bin/bash
case "$1" in
  -m)   echo x86_64 ;;
  -srm) echo "Linux 6.1.0 x86_64" ;;
  *)    echo Linux ;;
esac
LUNEOF
chmod +x "$LFAKE/uname"

echo "1. interpreter that cannot run code → python advice, no download, no hub blame"
# Forced onto the non-macOS branch: on Darwin a broken python3 is not an
# error to report, it is a Python to INSTALL (scenario 7 pins that).
export BLNQ_PYTHON="$STUB/python3"
export PATH="$LFAKE:$PATH"
run_install "$TMP/p1"
PATH="${PATH#"$LFAKE:"}"
rc_not0 "dies instead of installing"
has "says the interpreter is too old / a stub"        "found a python, but none runs as Python 3.8+"
has "points at the macOS fix"                         "xcode-select --install"
has "points at a real Python installer"               "brew install python3"
hasnt "does not blame the hub"                        "the hub may be serving a broken build"
hasnt "does not report a healthcheck failure"         "failed its healthcheck"
hasnt "does not even start the download"              "downloading blnq-cli.py"
if [[ ! -e "$TMP/p1" ]]; then ok "leaves no partial install behind"; else bad "created $TMP/p1 anyway"; fi

echo "2. no python at all (non-macOS) → install advice, no hub blame"
export BLNQ_PYTHON="definitely-not-a-python-xyz"
export PATH="$LFAKE:$PATH"
run_install "$TMP/p2"
PATH="${PATH#"$LFAKE:"}"
rc_not0 "dies instead of installing"
has "says python3 is missing"                         "python3 not found"
has "gives the macOS install command"                 "brew install python3"
hasnt "does not blame the hub"                        "the hub may be serving a broken build"
hasnt "does not even start the download"              "downloading blnq-cli.py"
hasnt "does not bootstrap on a non-macOS box"         "no Python 3 on this Mac"
if [[ ! -e "$TMP/p2" ]]; then ok "leaves no partial install behind"; else bad "created $TMP/p2 anyway"; fi

echo "3. working python → a real, runnable install"
# Pin whatever python3 this machine has, so this scenario never falls into
# a real bootstrap (network download) just because the box has none.
_rp="$(command -v python3 || true)"
if [[ -n "$_rp" ]]; then export BLNQ_PYTHON="$_rp"; else unset BLNQ_PYTHON; fi
export PATH="$TMP/p3/bin:$PATH"
run_install "$TMP/p3"
unset BLNQ_PYTHON
rc_is "installer exits 0" 0
has "success card"                                    "CLI installed"
has "banner shows a real version and the pinned path"  "python     3."
has "confirms the wrapper is on PATH"                 "blnq is on your PATH"
if [[ -x "$TMP/p3/bin/blnq" ]]; then ok "wrapper installed"; else bad "wrapper missing"; fi
if [[ -f "$TMP/p3/lib/blnq/blnq-cli.py" ]]; then ok "client installed"; else bad "client missing"; fi
if bash -n "$TMP/p3/bin/blnq" 2>/dev/null; then ok "wrapper passes bash -n"; else bad "wrapper has a syntax error"; fi
if [[ ! -e "$TMP/p3/lib/blnq/blnq-cli.py.new" && ! -e "$TMP/p3/lib/blnq/blnq-cli.py.hc" ]]; then
    ok "no .new/.hc leftovers"
else
    bad "left a .new/.hc file behind"
fi
OUT="$(HOME="$HOME" BLNQ_HUB="file://$ROOT" "$TMP/p3/bin/blnq" --version 2>&1)"; RC=$?
rc_is "installed wrapper runs the client" 0
hasre "client prints its version"                     '^[0-9]+\.[0-9]+\.[0-9]+'

echo "4. wrapper skips a broken candidate and uses the next working one"
OUT="$(HOME="$HOME" BLNQ_HUB="file://$ROOT" BLNQ_PYTHON="$STUB/python3 $(command -v python3)" \
       "$TMP/p3/bin/blnq" --version 2>&1)"; RC=$?
rc_is "wrapper still runs" 0
hasre "client prints its version"                     '^[0-9]+\.[0-9]+\.[0-9]+'
hasnt "never blames the hub"                          "broken build"

# A macOS with no Python 3, where every download fails: the installer must
# ATTEMPT its bootstrap, then die with Python advice — never hub advice.
FAKE="$TMP/fakebin"; mkdir -p "$FAKE"
cat > "$FAKE/uname" <<'UNEOF'
#!/bin/bash
case "$1" in
  -m)    echo x86_64 ;;
  -srm)  echo "Darwin 17.7.0 x86_64" ;;
  *)     echo Darwin ;;
esac
UNEOF
cat > "$FAKE/curl" <<'CURLEOF'
#!/bin/bash
exit 1
CURLEOF
chmod +x "$FAKE/uname" "$FAKE/curl"

echo "5. macOS with no python and no network → bootstrap attempt, then Python advice"
export BLNQ_PYTHON="definitely-not-a-python-xyz"
export PATH="$FAKE:$PATH"
run_install "$TMP/p5"
PATH="${PATH#"$FAKE:"}"
unset BLNQ_PYTHON
rc_not0 "dies instead of installing"
has "recognises the Mac has no Python 3"              "no Python 3 on this Mac"
has "tries the private (no-sudo) route"               "installing a private Python 3.12 into"
has "ends with actionable Python advice"              "could not get a Python 3 onto this Mac"
has "repeats the macOS install routes"                "xcode-select --install"
hasnt "does not blame the hub"                        "the hub may be serving a broken build"
hasnt "does not download the client"                  "downloading blnq-cli.py"
# The prefix dirs may exist (the no-sudo route needs them), but nothing
# may be INSTALLED while the run is failing.
if [[ ! -e "$TMP/p5/bin/blnq" && ! -e "$TMP/p5/lib/blnq/blnq-cli.py" ]]; then
    ok "installs no client or wrapper"
else
    bad "installed files despite failing"
fi


echo "6. a private python already in the prefix is reused, not re-downloaded"
# Resolve a real interpreter even on a box whose PATH has no python3 in it
# (macOS non-login shells) — fall back to the system copy, then to whatever
# scenario 3 installed.
REALPY=""
for _c in "$(command -v python3 || true)" /usr/local/bin/python3 "$TMP/p3/lib/blnq/python/bin/python3"; do
    if [[ -n "$_c" && -x "$_c" ]]; then REALPY="$_c"; break; fi
done
if [[ -z "$REALPY" ]]; then bad "no interpreter to build the fake private python with"; fi
PPY="$TMP/p6/lib/blnq/python/bin/python3"
mkdir -p "$(dirname "$PPY")"
printf '#!/bin/bash\nexec "%s" "$@"\n' "$REALPY" > "$PPY"
chmod +x "$PPY"
export BLNQ_PYTHON="$PPY"
run_install "$TMP/p6"
unset BLNQ_PYTHON
rc_is "installer exits 0" 0
has "success card"                                    "CLI installed"
hasnt "does not bootstrap again"                      "installing a private Python"
hasnt "does not think python is missing"              "no Python 3 on this Mac"
if [[ -x "$TMP/p6/bin/blnq" ]]; then ok "wrapper installed"; else bad "wrapper missing"; fi
echo "7. macOS whose python3 is the Xcode stub → it auto-heals by installing one"
# Scenario 1 on a Mac: a python3 that RESOLVES but runs nothing must not be
# reported as an error — on Darwin the installer installs a working one.
# Downloads are faked to fail so the run ends (deterministically) in advice.
export BLNQ_PYTHON="$STUB/python3"
export PATH="$FAKE:$PATH"
run_install "$TMP/p7"
PATH="${PATH#"$FAKE:"}"
unset BLNQ_PYTHON
rc_not0 "dies instead of installing (downloads are faked to fail)"
has "recognises there is no usable Python 3"          "no Python 3 on this Mac"
has "tries the private (no-sudo) route"               "installing a private Python 3.12 into"
has "ends with actionable Python advice"              "could not get a Python 3 onto this Mac"
hasnt "does not blame the hub"                        "the hub may be serving a broken build"
hasnt "does not blame the Xcode stub either"          "none runs as Python 3.8+"
hasnt "does not download the client"                  "downloading blnq-cli.py"
if [[ ! -e "$TMP/p7/bin/blnq" && ! -e "$TMP/p7/lib/blnq/blnq-cli.py" ]]; then
    ok "installs no client or wrapper"
else
    bad "installed files despite failing"
fi

echo "8. PATH persistence → a freshly opened terminal can just type blnq"
# (a) zsh, macOS's default shell: the line must land in ~/.zshrc EVEN THOUGH
#     this shell already has the bin dir on PATH (the old code saw
#     "already on PATH" and persisted nothing — so a new terminal had none).
rm -f "$HOME/.zshrc"
export SHELL=/bin/zsh
export PATH="$TMP/p8z/bin:$PATH"
run_install "$TMP/p8z"
PATH="${PATH#"$TMP/p8z/bin:"}"
unset SHELL
rc_is "installer exits 0" 0
if grep -qF "$TMP/p8z/bin" "$HOME/.zshrc" 2>/dev/null; then
    ok "zsh: ~/.zshrc got the line even though PATH already had it"
else
    bad "zsh: ~/.zshrc has no blnq line"
fi
has "says new terminals get it automatically"          "new terminals get it automatically"

# (b) bash: login shells read ~/.bash_profile, NOT ~/.bashrc — an existing
#     personal one must be wired up, the original file must survive, and a
#     second run must not duplicate anything.
printf 'export EDITOR=vim\n' > "$HOME/.bash_profile"
rm -f "$HOME/.bashrc"
export SHELL=/bin/bash
run_install "$TMP/p8b"
run_install "$TMP/p8b"   # idempotent re-run
unset SHELL
rc_is "installer exits 0" 0
if grep -qF "$TMP/p8b/bin" "$HOME/.bashrc" 2>/dev/null; then
    ok "bash: ~/.bashrc got the line"
else
    bad "bash: ~/.bashrc has no blnq line"
fi
# The GUARD matters: a bare `export PATH=...` line would re-prepend the
# directory every time the file is sourced.
if grep -qF "$TMP/p8b/bin" "$HOME/.bash_profile" 2>/dev/null &&
   grep -qF 'case ":$PATH:"' "$HOME/.bash_profile" 2>/dev/null; then
    ok "bash: the login file ~/.bash_profile carries its OWN guarded line"
else
    bad "bash: ~/.bash_profile has no guarded blnq line (login shells would miss it)"
fi
if grep -qF "EDITOR=vim" "$HOME/.bash_profile" 2>/dev/null; then
    ok "bash: the user's own ~/.bash_profile content survives"
else
    bad "bash: ~/.bash_profile content was clobbered"
fi
_n="$(grep -cF "$TMP/p8b/bin" "$HOME/.bashrc" 2>/dev/null || true)"
if [[ "$_n" == "1" ]]; then
    ok "second run does not duplicate the line"
else
    bad "second run wrote the line $_n times"
fi
# (c) the real macOS case: a brand-new account has NO profile file at all,
#     so a login shell (a new Terminal window) never reads ~/.bashrc. The
#     installer must create ~/.bash_profile itself — and then an actual
#     fresh login shell has to find blnq. This is the assertion that matters.
rm -f "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"
export SHELL=/bin/bash
run_install "$TMP/p8c"
unset SHELL
rc_is "installer exits 0" 0
if [[ -f "$HOME/.bash_profile" ]] && grep -qF "$TMP/p8c/bin" "$HOME/.bash_profile" &&
   grep -qF 'case ":$PATH:"' "$HOME/.bash_profile"; then
    ok "created ~/.bash_profile carrying the guarded blnq line"
else
    bad "~/.bash_profile missing, or has no guarded blnq line"
fi
OUT="$(env -i HOME="$HOME" TERM=xterm bash -lic 'command -v blnq' 2>&1)"; RC=$?
rc_is "a freshly opened LOGIN shell finds blnq" 0
has "…and shows the installed path"                   "$TMP/p8c/bin/blnq"
OUT="$(env -i HOME="$HOME" TERM=xterm bash -lic 'blnq --version' 2>&1)"; RC=$?
rc_is "…and can actually run it" 0
hasre "…printing a version"                           '^[0-9]+\.[0-9]+\.[0-9]+'
# (d) zsh (macOS's default shell): ~/.zshrc for an interactive window plus
#     ~/.zprofile for a login shell, so both a new Terminal and
#     `ssh host blnq` find it.
if command -v zsh >/dev/null 2>&1; then
    rm -f "$HOME/.zshrc" "$HOME/.zprofile"
    export SHELL=/bin/zsh
    run_install "$TMP/p8d"
    unset SHELL
    rc_is "installer exits 0" 0
    if grep -qF "$TMP/p8d/bin" "$HOME/.zshrc" 2>/dev/null; then
        ok "zsh: ~/.zshrc got the line"
    else
        bad "zsh: ~/.zshrc has no blnq line"
    fi
    if grep -qF "$TMP/p8d/bin" "$HOME/.zprofile" 2>/dev/null; then
        ok "zsh: ~/.zprofile got the line (login + ssh sessions)"
    else
        bad "zsh: ~/.zprofile has no blnq line"
    fi
    OUT="$(env -i HOME="$HOME" TERM=xterm zsh -lic 'command -v blnq' 2>&1)"; RC=$?
    rc_is "fresh login zsh finds blnq" 0
    has "…and shows the installed path"                "$TMP/p8d/bin/blnq"
else
    echo "  (skipped: no zsh on this machine)"
fi


# (e) the login file must also LOAD ~/.bashrc — otherwise everything users
#     keep there (nvm, aliases, their own PATH lines) silently never runs
#     in a new Terminal. Proven with a marker, not by inspection.
rm -f "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"
printf 'export BLNQ_RC_MARKER=loaded-from-bashrc\n' > "$HOME/.bashrc"
export SHELL=/bin/bash
run_install "$TMP/p8e"
unset SHELL
rc_is "installer exits 0" 0
if grep -qF '.bashrc' "$HOME/.bash_profile" 2>/dev/null; then
    ok "login file sources ~/.bashrc"
else
    bad "login file does not source ~/.bashrc"
fi
OUT="$(env -i HOME="$HOME" TERM=xterm bash -lic 'printf "%s" "$BLNQ_RC_MARKER"' 2>&1)"; RC=$?
rc_is "fresh login shell ran the user's ~/.bashrc" 0
has "…and the marker proves it"                        "loaded-from-bashrc"
OUT="$(env -i HOME="$HOME" TERM=xterm bash -lic 'command -v blnq' 2>&1)"; RC=$?
rc_is "…while blnq is still found" 0
has "…and shows its path"                              "$TMP/p8e/bin/blnq"
echo
printf '%s\n' "  $PASS passed, $FAIL failed"
[[ "$FAIL" -eq 0 ]]
