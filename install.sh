#!/usr/bin/env bash
# install.sh — drop the blnq CLI anywhere, instantly.
#
# Works for a normal user AND for root/admin, on every OS with bash:
#   · no sudo / not root  → installs to $HOME/.local (never touches the system)
#   · root or sudo        → installs system-wide for everyone on this machine
#
# Usage:
#   curl -sSL https://blnq.org/install.sh | bash
#   curl -sSL https://blnq.org/install.sh | bash -s -- --prefix=$HOME/.local
#   curl -sSL https://blnq.org/install.sh | bash -s -- --system
#   curl -sSL https://blnq.org/install.sh | bash -s -- --uninstall
#
# Flags:
#   --prefix=DIR     install location (default /usr/local — use $HOME/.local for user)
#   --system         require a system-wide install (asks for sudo/root; never
#                    falls back to user-local — use when you want everyone to get it)
#   --no-path        skip the "add to PATH" message if prefix is non-standard
#   --yes            skip the "auto-add to PATH?" prompt (don't touch rc files)
#   --with-llm       also install Ollama + a model recommended for your hardware
#   --no-llm         skip the Ollama/model prompt (default = prompt if interactive)
#   --no-service     skip installing the background service (runs by default with sudo)
#   --with-sandbox   install a sandbox (bubblewrap) without prompting
#   --no-sandbox     skip the sandbox install prompt entirely
#   --uninstall      remove what we installed
#   --quiet          less output
#   -h, --help       this help

set -euo pipefail

# ── colors ─────────────────────────────────────────────────────────────
if [[ -t 1 ]] && command -v tput >/dev/null 2>&1 && [[ "$(tput colors 2>/dev/null || echo 0)" -ge 8 ]]; then
    RST=$'\033[0m'; BLD=$'\033[1m'; DIM=$'\033[2m'; UND=$'\033[4m'
    RED=$'\033[31m'; GRN=$'\033[32m'; YLW=$'\033[33m'; BLU=$'\033[34m'
    MAG=$'\033[35m'; CYN=$'\033[36m'; WHT=$'\033[37m'
    # brand: blnq = cyan/electric
    BLNQ=$'\033[38;5;51m'; ACCENT=$'\033[38;5;45m'
else
    RST=""; BLD=""; DIM=""; UND=""; RED=""; GRN=""; YLW=""; BLU=""; MAG=""; CYN=""; WHT=""
    BLNQ=""; ACCENT=""
fi

# ── globals ────────────────────────────────────────────────────────────
APP="blnq"
HUB="${BLNQ_HUB:-https://blnq.org}"   # env override: tests point it at a file:// hub
PREFIX="/usr/local"
PREFIX_GIVEN=0   # 1 = the user pinned --prefix (so --uninstall only looks there)
DO_UNINSTALL=0
FORCE_SYSTEM=0   # 1 = --system: demand root/sudo, never fall back to user-local
NO_PATH=0
ASSUME_YES=0
QUIET=0
WITH_LLM=0   # 0 = auto-prompt if interactive, 1 = yes, -1 = no
WITH_SERVICE=1  # 1 = install service by default when sudo available, 0 = skip
WITH_SANDBOX=0  # 0 = prompt if interactive, 1 = yes, -1 = no
LLM_MODEL=""

# ── arg parsing ────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
    case "$1" in
        --prefix=*) PREFIX="${1#*=}"   ; PREFIX_GIVEN=1; shift ;;
        --prefix)   PREFIX="$2"       ; PREFIX_GIVEN=1; shift 2 ;;
        --system)   FORCE_SYSTEM=1    ; shift ;;
        --no-path)  NO_PATH=1         ; shift ;;
        --yes|-y)   ASSUME_YES=1      ; shift ;;
        --with-llm) WITH_LLM=1        ; shift ;;
        --no-llm)   WITH_LLM=-1       ; shift ;;
        --no-service)  WITH_SERVICE=0  ; shift ;;
        --with-sandbox) WITH_SANDBOX=1  ; shift ;;
        --no-sandbox)   WITH_SANDBOX=-1 ; shift ;;
        --quiet|-q) QUIET=1           ; shift ;;
        --uninstall) DO_UNINSTALL=1   ; shift ;;
        -h|--help)
            if [[ -f "$0" ]]; then
                sed -n '2,/^set -e/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'
            else
                # `curl | bash` → $0 is "bash", there is no file to read. Pull our
                # own source off the hub so --help works from a pipe too; if the
                # network is down, print a compact usage instead of dying silently.
                _help="$(curl -fsSL "$HUB/install.sh" 2>/dev/null || wget -qO- "$HUB/install.sh" 2>/dev/null || true)"
                if [[ -n "$_help" ]]; then
                    printf '%s\n' "$_help" | sed -n '2,/^set -e/p' | sed -e '$d' -e 's/^# \{0,1\}//'
                else
                    printf '%sinstall.sh — the blnq installer%s\n\n' "$BLD" "$RST"
                    printf '  curl -sSL %s/install.sh | bash                # root if available, else ~/.local\n' "$HUB"
                    printf '  curl -sSL %s/install.sh | bash -s -- --system   # require system-wide (sudo)\n' "$HUB"
                    printf '  curl -sSL %s/install.sh | bash -s -- --prefix=$HOME/.local\n' "$HUB"
                    printf '  curl -sSL %s/install.sh | bash -s -- --uninstall\n' "$HUB"
                fi
            fi
            exit 0
            ;;
        *)
            printf '  %s✗%s unknown flag: %s\n' "$RED" "$RST" "$1" >&2
            printf '  %s→ try:%s\n' "$BLD" "$RST" >&2
            printf '      %scurl -sSL %s/install.sh | bash -s -- --help%s   list every flag\n' "$CYN" "$HUB" "$RST" >&2
            printf '      %s(local clone: ./install.sh --help)%s\n' "$DIM" "$RST" >&2
            exit 1
            ;;
    esac
done

# ── tiny output helpers ───────────────────────────────────────────────
_log()  { [[ "$QUIET" -eq 1 ]] || printf '  %s%s%s\n' "$BLU" "$*" "$RST"; }
_say()  { printf '  %s✓%s %s\n' "$GRN" "$RST" "$*"; }
_warn() { printf '  %s!%s %s\n' "$YLW" "$RST" "$*" >&2; }
# Every failure must end with advice — an error the user can't act on is just
# noise. First arg = what broke, remaining args = exactly what to run next.
#   _die "python3 not found" "sudo apt install python3"
_die() {
    printf '  %s✗%s %s\n' "$RED" "$RST" "$1" >&2
    shift
    if [[ $# -gt 0 ]]; then
        printf '  %s→ try:%s\n' "$BLD" "$RST" >&2
        local _hint
        for _hint in "$@"; do printf '      %s%s%s\n' "$CYN" "$_hint" "$RST" >&2; done
    fi
    exit 1
}

# ── spinner (runs in foreground while $1 sleeps) ──────────────────────
_spin() {
    local msg="$1"; shift
    local frames='⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
    local i=0
    "$@" >/dev/null 2>&1 &
    local pid=$!
    while kill -0 "$pid" 2>/dev/null; do
        printf '\r  %s%s%s %s' "$BLNQ" "${frames:i++%${#frames}:1}" "$RST" "$msg"
        sleep 0.08
    done
    wait $pid
    local rc=$?
    if [[ $rc -ne 0 ]]; then
        printf '\r  %s✗%s %s failed%s\n' "$RED" "$RST" "$msg" "$RST"
        printf '  %s→ try:%s\n' "$BLD" "$RST"
        printf '      %sa flaky network is the usual cause — just run it again%s\n' "$DIM" "$RST"
        printf '      %scurl -sSL %s/install.sh | bash%s\n' "$CYN" "$HUB" "$RST"
        printf '      %s…and: blnq doctor%s shows what is missing once installed\n' "$DIM" "$RST"
        exit 1
    fi
    printf '\r  %s✓%s %s\n' "$GRN" "$RST" "$msg"
}

# ── banner ─────────────────────────────────────────────────────────────
banner() {
    printf '\n'
    printf '  %s%s' "$BLNQ" "$BLD"
    cat <<'BANNER'

      ██████╗ ██╗     ██╗███╗   ██╗ ██████╗
      ██╔══██╗██║     ██║████╗  ██║██╔════╝
      ██████╔╝██║     ██║██╔██╗ ██║██║  ███╗
      ██╔══██╗██║     ██║██║╚██╗██║██║   ██║
      ██████╔╝███████╗██║██║ ╚████║╚██████╔╝
      ╚═════╝ ╚══════╝╚═╝╚═╝  ╚═══╝ ╚═════╝

BANNER
    printf '%s' "$RST"
    printf '\n'
    printf '  %s⌨️  run code in the cloud, safely%s\n' "$ACCENT" "$RST"
    printf '  %sscripts scanned · secrets stripped · output streamed back%s\n\n' "$DIM" "$RST"
}

# ── uninstall path ────────────────────────────────────────────────────
# Removes from BOTH scopes unless --prefix pins one: a normal user who
# installed to ~/.local must not be told "removed /usr/local/bin/blnq" (it was
# never there), and a system-wide copy needs root to clear. Never claim a
# removal that didn't happen — every failure ends with the exact command.
if [[ "$DO_UNINSTALL" == "1" ]]; then
    _uninstall_at() {
        local pre="$1" b="$1/bin" l="$1/lib/$APP"
        [[ -e "$b/$APP" || -e "$l/${APP}-cli.py" ]] || return 2   # no copy here
        if [[ -w "$b" ]] && [[ -w "$(dirname "$l")" ]]; then
            rm -f "$b/$APP" "$l/${APP}-cli.py"
            rmdir "$l" 2>/dev/null || true
            _say "removed ${DIM}$b/$APP${RST} and ${DIM}$l/${APP}-cli.py${RST}"
            return 0
        fi
        if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
            sudo rm -f "$b/$APP" "$l/${APP}-cli.py"
            sudo rmdir "$l" 2>/dev/null || true
            _say "removed ${DIM}$b/$APP${RST} and ${DIM}$l/${APP}-cli.py${RST} ${DIM}(sudo)${RST}"
            return 0
        fi
        return 1   # a copy lives here but this account can't touch it
    }

    _log "${BLD}uninstalling${RST}"
    _removed=0
    _blocked=0
    _targets=("$PREFIX")
    if [[ "$PREFIX_GIVEN" -eq 0 ]] && [[ "$PREFIX" != "$HOME/.local" ]]; then
        _targets+=("$HOME/.local")   # default prefix is system — also look where a user install lives
    fi
    for _t in "${_targets[@]}"; do
        _rc=0
        _uninstall_at "$_t" || _rc=$?
        if [[ "$_rc" -eq 0 ]]; then _removed=1
        elif [[ "$_rc" -eq 1 ]]; then _blocked=1
        fi
    done

    # the boot service belongs to a system-wide install — needs root either way
    if [[ -f "/etc/systemd/system/${APP}-website.service" ]]; then
        if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
            sudo systemctl disable --now ${APP}-website 2>/dev/null || true
            sudo rm -f /etc/systemd/system/${APP}-website.service
            _say "removed systemd service"
        elif [[ "$(id -u)" -eq 0 ]]; then
            systemctl disable --now ${APP}-website 2>/dev/null || true
            rm -f "/etc/systemd/system/${APP}-website.service"
            _say "removed systemd service"
        else
            _blocked=1
        fi
    fi

    if [[ "$_blocked" -eq 1 ]]; then
        _die "part of the install needs root to remove" \
             "run the uninstall as root:" \
             "  sudo curl -sSL ${HUB}/install.sh | bash -s -- --uninstall" \
             "…then confirm nothing is left:" \
             "  ls /usr/local/bin/${APP} /etc/systemd/system/${APP}-website.service"
    fi
    if [[ "$_removed" -eq 0 ]]; then
        _die "${APP} is not installed in any known location" \
             "look for a copy somewhere else:" \
             "  which ${APP}  ·  ls \$HOME/.local/bin/${APP} /usr/local/bin/${APP}" \
             "…then point this at it:  --prefix=/the/path/it/lives/in"
    fi
    _log "${DIM}(your data in ~/.config/$APP/ and ~/.local/share/$APP/ was kept)${RST}"
    _log "${DIM}(the PATH line in your shell rc file was left alone — delete it by hand if you like)${RST}"
    exit 0
fi

# ── preflight ─────────────────────────────────────────────────────────
need() { command -v "$1" >/dev/null 2>&1; }

# Windows shell → suggest PowerShell installer
case "${OSTYPE:-$(uname -s 2>/dev/null)}" in
    msys*|cygwin*|mingw*|win32)
        _die "Windows shell detected (${OSTYPE:-Windows}) — this is the bash installer" \
             "run this in PowerShell instead:" \
             "  iwr -useb ${HUB}/install-blnq.ps1 | iex"
        ;;
esac

# ── find a Python 3 that ACTUALLY RUNS ─────────────────────────────────
# `command -v python3` is not proof of a working interpreter — macOS bit us
# on exactly that: on High Sierra /usr/bin/python3 is the Xcode Command Line
# Tools stub (it exists, prints an xcode-select error, exits 1) and the only
# other `python` is 2.7, which cannot even run the version probe below. The
# old code accepted either one, printed "python unknown", then ran the client
# healthcheck with a dead interpreter and blamed the hub for it. So: take the
# first candidate that EXECUTES code and reports Python 3.8+.
# BLNQ_PYTHON overrides the search list (pin one interpreter, or point at a
# path that isn't on PATH) — tests use it too. Word-splitting is intended.
_py_ok() {
    need "$1" &&
        "$1" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 8) else 1)' >/dev/null 2>&1
}
# The last two candidates are a PRIVATE Python a previous run of this
# installer dropped into the prefix (the no-sudo macOS route, below) — a
# re-run must find it instead of downloading it a second time.
PY_CANDIDATES="${BLNQ_PYTHON:-python3.13 python3.12 python3.11 python3.10 python3.9 python3.8 python3 /opt/homebrew/bin/python3 /usr/local/bin/python3 /usr/bin/python3 python ${PREFIX}/lib/${APP}/python/bin/python3 ${HOME}/.local/lib/${APP}/python/bin/python3}"
PYTHON_BIN=""
PY_SEEN=0
for p in $PY_CANDIDATES; do
    if need "$p"; then
        PY_SEEN=1
        if _py_ok "$p"; then PYTHON_BIN="$p"; break; fi
    fi
done

PY_BOOTSTRAP=0
if [[ -z "$PYTHON_BIN" ]]; then
    if [[ "$(uname -s 2>/dev/null)" == "Darwin" ]]; then
        # macOS with no usable Python 3 (High Sierra ships only 2.7 and no
        # python3 at all): INSTALL one instead of dying. Deferred until the
        # prefix is decided, because the no-sudo route writes into it.
        PY_BOOTSTRAP=1
    elif [[ "$PY_SEEN" -eq 1 ]]; then
        # Something python-shaped exists but none of it runs as 3.8+: that is
        # the Xcode-stub case (a `python3` that runs nothing) — point at real
        # Pythons, never at the hub (nothing has been downloaded yet).
        _die "found a python, but none runs as Python 3.8+ (too old, or the Xcode stub)" \
             "macOS — /usr/bin/python3 is often the Xcode Command Line Tools stub:" \
             "it exists, prints an xcode-select error and runs nothing." \
             "  xcode-select --install        # then re-run this installer" \
             "  brew install python3" \
             "  …or https://www.python.org/downloads/   (works on older macOS)" \
             "linux — sudo apt install python3   ·   sudo dnf install python3"
    else
        _die "python3 not found — ${APP} needs Python 3.8+ to run" \
             "macOS:           brew install python3   ·   https://www.python.org/downloads/" \
             "debian/ubuntu:   sudo apt install python3" \
             "fedora:          sudo dnf install python3" \
             "arch:            sudo pacman -S python" \
             "windows (WSL):   sudo apt install python3"
    fi
fi
PY_PATH=""; PY_VER=""
if [[ "$PY_BOOTSTRAP" -eq 0 ]]; then
    PY_PATH="$(command -v "$PYTHON_BIN" 2>/dev/null || printf '%s' "$PYTHON_BIN")"
    PY_VER="$("$PYTHON_BIN" -c 'import sys;print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")' 2>/dev/null || echo unknown)"
    # A version we can't print is an interpreter we can't trust — stop HERE,
    # before downloading anything, instead of blaming the hub for it later.
    [[ "$PY_VER" != "unknown" ]] || _die "python3 ($PY_PATH) runs but produced no version" \
        "that interpreter is broken — reinstall Python:" \
        "  macOS: xcode-select --install   ·   brew install python3" \
        "  linux: sudo apt install --reinstall python3"
fi

if ! need curl && ! need wget; then
    _die "need curl or wget to download the client" \
         "debian/ubuntu:   sudo apt install curl" \
         "fedora:          sudo dnf install curl" \
         "alpine:          sudo apk add curl" \
         "…or wget:         sudo apt install wget"
fi

# print banner + env
banner
printf '  %senvironment%s\n' "$BLD" "$RST"
# Version AND path: "unknown" here used to mean "we accepted an interpreter
# that cannot run code" — show which binary we pinned so a bad pick is visible.
# PY_BOOTSTRAP = macOS with no Python 3 at all: one gets installed further
# down, once we know which prefix we are allowed to write to.
if [[ "$PY_BOOTSTRAP" -eq 1 ]]; then
    printf '  %s!%s python     %snone yet — installing Python 3.12 now%s\n' "$YLW" "$RST" "$DIM" "$RST"
else
    printf '  %s✓%s python     %s %s(%s)%s\n' "$GRN" "$RST" "$PY_VER" "$DIM" "$PY_PATH" "$RST"
fi
printf '  %s✓%s downloader %s%s%s\n' "$GRN" "$RST" "$DIM" "$(need curl && echo curl || echo wget)" "$RST"
printf '  %s✓%s os         %s\n' "$GRN" "$RST" "$(uname -srm 2>/dev/null || echo unknown)"
printf '  %s✓%s prefix     %s%s%s\n' "$GRN" "$RST" "$BLU" "$PREFIX" "$RST"

# ── sandbox detection (protects this PC from other people's code) ──────
# Volunteer mode runs foreign code on this machine. Without a jail
# (bubblewrap/docker) that code would have full network + filesystem access,
# so `blnq volunteer on` refuses until one exists — detect it up front.
_bwrap_probe() {
    command -v bwrap >/dev/null 2>&1 &&
        bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp \
              --unshare-all --die-with-parent true >/dev/null 2>&1
}
_docker_probe() { command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; }
SANDBOX="none"
if _bwrap_probe; then SANDBOX="bwrap"
elif _docker_probe; then SANDBOX="docker"
fi
printf '  %s✓%s sandbox    %s%s%s\n' "$GRN" "$RST" "$BLU" "$SANDBOX" "$RST"
if [[ "$SANDBOX" == "none" ]]; then
    printf '  %s!%s no jail found — YOUR code runs fine, but volunteer mode\n' "$YLW" "$RST"
    printf '    (other people'\''s code here) will be refused until one exists\n'
fi
printf '\n'

# ── install ───────────────────────────────────────────────────────────
# Two targets, decided by what this account can actually do — both first-class:
#   · root / admin (or passwordless sudo) → system-wide, everyone on this box
#   · an ordinary user                    → $HOME/.local, no sudo, system untouched
BIN_DIR="$PREFIX/bin"
LIB_DIR="$PREFIX/lib/$APP"
CLIENT_FILE="$LIB_DIR/${APP}-cli.py"
WRAPPER="$BIN_DIR/$APP"

SUDO=""
SERVICE_INSTALLED=0
_can_sudo() { sudo -n true 2>/dev/null; }
_is_user_prefix() { [[ "$PREFIX" == "$HOME"/* ]]; }

# Create a user-owned target BEFORE testing whether it is writable: a
# writability test against a directory that does not exist yet always fails, so
# on a genuinely fresh machine (no ~/.local/bin yet — common, because /etc/profile
# only adds it to PATH *if it exists at login*) the installer died with
# "can't write to …" instead of installing. That also explains why the bin dir
# then never appeared on PATH. The same rule applies AFTER switching prefix:
# the new target must be created before the next writability check, or a fresh
# $HOME/.local dies the very same way (this was the bug: we switched the prefix
# and never made the dirs, so the gate below failed against nothing).
_user_mkdir() { mkdir -p "$BIN_DIR" "$LIB_DIR" 2>/dev/null; }

# Create the target BEFORE testing whether it is writable — for ANY explicit
# --prefix, not just $HOME/*. Testing a directory we never made always fails,
# and the failure then silently switched a pinned --prefix to $HOME/.local
# (2026-11-19: that override is how a `--prefix=/tmp/…` test run clobbered a
# working ~/.local install). mkdir failing is harmless here: the writability
# gate below still dies with advice for prefixes we genuinely can't write.
if [[ "$PREFIX_GIVEN" -eq 1 ]] || _is_user_prefix; then
    _user_mkdir || true
fi

if [[ ! -w "$BIN_DIR" ]] || [[ ! -w "$(dirname "$LIB_DIR")" ]]; then
    if _can_sudo; then
        printf '  %s⚡ sudo available — system-wide install (helps everyone on this machine)%s\n' "$BLD" "$RST"
        printf '    · installs for ALL users on this computer\n'
        printf '    · sets up background service that runs on boot\n'
        printf '    · no sudo password needed — you already have access\n\n'
        SUDO="sudo"
        WITH_SERVICE=1
    elif _is_user_prefix; then
        :   # a user prefix that still isn't writable → the final gate below dies WITH advice
    elif [[ "$FORCE_SYSTEM" == "1" ]]; then
        # --system was promised: ask for sudo on the tty, or fail listing every route
        printf '  %s--system%s requested — root needed to install for everyone\n' "$BLD" "$RST"
        if need sudo && sudo -v; then
            SUDO="sudo"
            WITH_SERVICE=1
        else
            _die "system-wide install needs root — this account has no sudo access" \
                 "install as root instead:" \
                 "  sudo curl -sSL ${HUB}/install.sh | bash" \
                 "…or let me install just for you (no sudo needed):" \
                 "  curl -sSL ${HUB}/install.sh | bash"
        fi
    else
        # ordinary user, no sudo → user-local. THE FIX: create the target right
        # here; checking writability of a directory we never made is what used
        # to kill fresh installs with a confusing ✗.
        printf '  %s!%s can'\''t write to %s — switching to user-local install (no sudo needed)%s\n' "$YLW" "$RST" "$BIN_DIR" "$RST"
        printf '    · installs for YOU only — system files untouched\n'
        printf '    · upgrade to system-wide whenever you want:\n'
        printf '      %sblnq install system%s            (asks for sudo)\n' "$CYN" "$RST"
        printf '      %ssudo curl -sSL %s/install.sh | bash%s\n\n' "$CYN" "$HUB" "$RST"
        PREFIX="$HOME/.local"
        BIN_DIR="$PREFIX/bin"
        LIB_DIR="$PREFIX/lib/$APP"
        CLIENT_FILE="$LIB_DIR/${APP}-cli.py"
        WRAPPER="$BIN_DIR/$APP"
        WITH_SERVICE=0
        if ! _user_mkdir; then
            _die "can't create $BIN_DIR — \$HOME is not writable for this account" \
                 "see what you own:        ls -ld \$HOME" \
                 "…or pick a writable dir: --prefix=/path/you/can/write" \
                 "…or go system-wide:      sudo curl -sSL ${HUB}/install.sh | bash"
        fi
    fi
fi

# Final gate — whatever route we took, we can only continue if we can write.
if [[ -z "$SUDO" ]]; then
    if [[ ! -w "$BIN_DIR" ]] || [[ ! -w "$(dirname "$LIB_DIR")" ]]; then
        if _is_user_prefix; then
            _die "can't create $BIN_DIR — \$HOME is not writable for this account" \
                 "see what you own:        ls -ld \$HOME" \
                 "…or pick a writable dir: --prefix=/path/you/can/write" \
                 "…or go system-wide:      sudo curl -sSL ${HUB}/install.sh | bash"
        fi
        _die "can't write to $BIN_DIR" \
             "system-wide (everyone on this machine):" \
             "  sudo curl -sSL ${HUB}/install.sh | bash" \
             "user-local (just your account):" \
             "  curl -sSL ${HUB}/install.sh | bash -s -- --prefix=\$HOME/.local" \
             "…or any writable folder:" \
             "  --prefix=/path/you/can/write"
    fi
    if _is_user_prefix; then
        printf '  %s✓%s user-local install — just for you (no sudo needed)%s\n' "$GRN" "$RST" "$RST"
        printf '    · system files untouched — everything lives in %s\n' "$PREFIX"
        printf '    · go system-wide later (helps everyone):\n'
        printf '      %sblnq install system%s   ·   %ssudo curl -sSL %s/install.sh | bash%s\n\n' "$CYN" "$RST" "$CYN" "$HUB" "$RST"
    elif [[ -n "$SUDO" || "$PREFIX" == "/usr/local" || "$PREFIX" == "/usr" ]]; then
        printf '  %s✓%s system-wide install — running as root/admin, every account on this machine gets %s%s\n\n' "$GRN" "$RST" "$APP" "$RST"
    else
        # a pinned --prefix that is neither $HOME nor the system default:
        # say exactly where things went instead of claiming root.
        printf '  %s✓%s custom prefix install — everything lives in %s\n\n' "$GRN" "$RST" "$PREFIX"
    fi
fi

SYSTEM_WIDE=1
if _is_user_prefix; then SYSTEM_WIDE=0; fi

$SUDO mkdir -p "$BIN_DIR" "$LIB_DIR"
# ── macOS with no Python 3: get one (both routes proven on 10.13.6) ─────
# High Sierra ships only Python 2.7 and has no `python3` anywhere; the old
# installer happily picked /usr/bin/python (2.7), printed "python unknown",
# then blamed the hub for a healthcheck that Python 2 could never pass. So
# instead of dying with advice, fetch a Python ourselves. Two routes, both
# verified on a real macOS 10.13.6 machine, hashes pinned:
#   1. system-wide: the python.org universal2 .pkg (supported on 10.13+)
#      installed with `sudo installer` → /usr/local/bin/python3 for everyone
#   2. no sudo? a portable CPython unpacked into $LIB_DIR/python — private
#      to this install, removed again by `blnq uninstall`
# Neither route ever runs bytes whose hash differs from what is pinned here.
MAC_PKG_URL="https://www.python.org/ftp/python/3.12.7/python-3.12.7-macos11.pkg"
MAC_PKG_SHA256="2ec2355c1b3225ce1075fc1b562a6e113017aa6177df87c410667638c1574a09"
MAC_PKG_SIZE="43 MB"
MAC_PORTABLE_URL="https://github.com/astral-sh/python-build-standalone/releases/download/20261201/cpython-3.12.16+20261201-x86_64-apple-darwin-install_only_stripped.tar.gz"
MAC_PORTABLE_SHA256="67787e702e1deee0e5b718668371b122ae3df669298890c47a5a1b03874b1607"

_sha256() {
    if need sha256sum; then sha256sum "$1" 2>/dev/null | awk '{print $1}'
    elif need shasum;    then shasum -a 256 "$1" 2>/dev/null | awk '{print $1}'
    elif need openssl;   then openssl dgst -sha256 "$1" 2>/dev/null | awk '{print $NF}'
    fi
}

# Like dl(), but never kills the script — a failed Python download has to
# fall through to the next route — and allows big files on slow links.
_dl_soft() {
    if need curl; then curl -fsSL --connect-timeout 10 --max-time 900 "$1" -o "$2"
    else wget -q --timeout=900 -O "$2" "$1"; fi
}

_bootstrap_python_macos() {
    printf '  %s!%s no Python 3 on this Mac — it only ships Python 2.7%s\n' "$YLW" "$RST" "$RST"
    printf '    %sblnq needs Python 3.8+, installing one now%s\n\n' "$DIM" "$RST"

    # ── route 1: system-wide, straight from python.org ──────────────────
    local _psudo=""
    if [[ -n "$SUDO" ]]; then
        _psudo="$SUDO"          # already authorized earlier in this run
    elif [[ -t 1 ]] && need sudo && sudo -v; then
        _psudo="sudo"           # interactive: ask once, reuse the ticket
    fi
    if [[ -n "$_psudo" ]]; then
        printf '  %s→%s installing Python 3.12 system-wide (for every user here)\n' "$CYN" "$RST"
        printf '    %sfrom python.org, %s — checksum-verified before it runs%s\n' "$DIM" "$MAC_PKG_SIZE" "$RST"
        # macOS `installer` rejects a flat package whose path does not end in
        # .pkg, and mktemp templates must end in X's — so make a temp
        # directory and give the download a real package name inside it.
        local _pkgdir _pkg _ins_rc=0 _ins_out=""
        _pkgdir="$(mktemp -d "/tmp/blnq-python.XXXXXX" 2>/dev/null || echo "/tmp/blnq-python.$$")"
        mkdir -p "$_pkgdir" 2>/dev/null || true
        _pkg="$_pkgdir/python-3.12.7-macos11.pkg"
        if _dl_soft "$MAC_PKG_URL" "$_pkg"; then
            if [[ "$(_sha256 "$_pkg")" == "$MAC_PKG_SHA256" ]]; then
                _ins_out="$($_psudo installer -pkg "$_pkg" -target / 2>&1)" || _ins_rc=$?
                if [[ "$_ins_rc" -eq 0 ]]; then
                    local _c
                    for _c in /usr/local/bin/python3 python3; do
                        if _py_ok "$_c"; then PYTHON_BIN="$_c"; break; fi
                    done
                else
                    _warn "the python.org package would not install: $(printf '%s\n' "$_ins_out" | grep -v '^[[:space:]]*$' | tail -n 1)"
                fi
            else
                _warn "python.org download did not match its pinned checksum — refusing to run it"
            fi
        else
            _warn "could not download Python from python.org"
        fi
        rm -rf "$_pkgdir" 2>/dev/null || true
    fi

    # ── route 2: a private copy inside the prefix, no sudo at all ───────
    if [[ -z "$PYTHON_BIN" ]]; then
        printf '  %s→%s installing a private Python 3.12 into %s\n' "$CYN" "$RST" "$LIB_DIR/python"
        printf '    %sno sudo, system untouched — `blnq uninstall` removes it%s\n' "$DIM" "$RST"
        local _tgz _tar_sudo=""
        _tgz="$(mktemp "/tmp/blnq-pyportable.XXXXXX" 2>/dev/null || echo "/tmp/blnq-pyportable.$$.tgz")"
        if [[ -n "$SUDO" ]]; then _tar_sudo="$SUDO"; fi
        if _dl_soft "$MAC_PORTABLE_URL" "$_tgz"; then
            if [[ "$(_sha256 "$_tgz")" == "$MAC_PORTABLE_SHA256" ]]; then
                rm -rf "$LIB_DIR/python" 2>/dev/null || true
                if $_tar_sudo tar -xzf "$_tgz" -C "$LIB_DIR" 2>/dev/null &&
                   _py_ok "$LIB_DIR/python/bin/python3"; then
                    PYTHON_BIN="$LIB_DIR/python/bin/python3"
                else
                    _warn "the portable Python would not unpack, or would not run"
                fi
            else
                _warn "portable Python download did not match its pinned checksum — refusing to run it"
            fi
        else
            _warn "could not download the portable Python"
        fi
        rm -f "$_tgz" 2>/dev/null || true
    fi
    [[ -n "$PYTHON_BIN" ]]
}

if [[ "$PY_BOOTSTRAP" -eq 1 ]]; then
    if _bootstrap_python_macos; then
        PY_BOOTSTRAP=0
        PY_PATH="$(command -v "$PYTHON_BIN" 2>/dev/null || printf '%s' "$PYTHON_BIN")"
        PY_VER="$("$PYTHON_BIN" -c 'import sys;print(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")' 2>/dev/null || echo unknown)"
        _say "python $PY_VER ready — $PY_PATH"
    else
        _die "could not get a Python 3 onto this Mac" \
             "install one yourself, then re-run this installer:" \
             "  xcode-select --install   ·   https://www.python.org/downloads/" \
             "  brew install python3" \
             "…or check the connection and retry:  curl -sSL ${HUB}/install.sh | bash"
    fi
fi

dl() {
    local url="$1" out="$2"
    if need curl; then
        curl -fsSL --connect-timeout 10 --max-time 60 "$url" -o "$out"
    else
        wget -q --timeout=60 -O "$out" "$url"
    fi
}

_spin "downloading ${BLNQ}${APP}-cli.py${RST}"      dl "$HUB/${APP}-cli.py" "$CLIENT_FILE.new"
_spin "downloading ${BLNQ}${APP}${RST} wrapper"      dl "$HUB/$APP"          "$WRAPPER.new"

# ── verify BEFORE touching anything live ─────────────────────────────────
# Downloading bytes is not installing a program: v0.6.6 shipped a file that
# imported fine but died building its argument parser. Download to .new,
# healthcheck THAT (it builds the parser + renders every subparser's help),
# and only then move it into place — so a broken hub response can never
# overwrite a working install, and a fresh install fails here with advice
# instead of at the user's first command.
HC_LOG="$CLIENT_FILE.new.hc"
if ! "$PYTHON_BIN" "$CLIENT_FILE.new" --healthcheck >"$HC_LOG" 2>&1; then
    _rm="$CLIENT_FILE.new"  # never leave a rejected candidate where it can be mistaken for the client
    # WHO failed: the interpreter (runs nothing — the macOS Xcode-stub case,
    # which is what killed every High Sierra install) or the client we just
    # downloaded? Blaming the hub for a dead python sends people to
    # re-download a file that was never the problem.
    if ! "$PYTHON_BIN" -c 'print(1)' >/dev/null 2>&1; then
        rm -f "$_rm" "$WRAPPER.new" "$HC_LOG" 2>/dev/null || true
        _die "python3 ($PY_PATH) cannot run code at all" \
            "macOS — /usr/bin/python3 is often the Xcode Command Line Tools stub:" \
            "it exists, prints an xcode-select error and runs nothing." \
            "  xcode-select --install        # then re-run this installer" \
            "  brew install python3" \
            "  …or https://www.python.org/downloads/"
    fi
    # The client itself failed: show what IT said (the healthcheck prints a
    # one-line JSON reason) so the report is actionable instead of "broken hub".
    _hc_msg="$(grep -v '^[[:space:]]*$' "$HC_LOG" 2>/dev/null | tail -n 1 | cut -c 1-300 || true)"
    rm -f "$_rm" "$WRAPPER.new" "$HC_LOG" 2>/dev/null || true
    _die "downloaded ${APP}-cli.py failed its healthcheck (it cannot start)${_hc_msg:+ — $_hc_msg}" \
        "the hub may be serving a broken build — retry in a minute:  curl -sSL ${HUB}/install.sh | bash" \
        "or wait for the hub to recover, then re-run this installer"
fi
rm -f "$HC_LOG" 2>/dev/null || true
if ! bash -n "$WRAPPER.new" 2>/dev/null; then
    rm -f "$CLIENT_FILE.new" "$WRAPPER.new" 2>/dev/null || true
    _die "downloaded ${APP} wrapper has a syntax error" \
         "retry in a minute:  curl -sSL ${HUB}/install.sh | bash"
fi

_spin "installing" bash -c "mv -f '$CLIENT_FILE.new' '$CLIENT_FILE' && mv -f '$WRAPPER.new' '$WRAPPER' && chmod 0755 '$CLIENT_FILE' '$WRAPPER'"

# ── sandbox provisioning (volunteer-mode protection) ────────────────────
# Bubblewrap on Linux is tiny and unprivileged — offer it (default yes) so a
# fresh install can volunteer safely. macOS needs a docker runtime (VM-based);
# too heavy to surprise-install, so print the supported routes instead.
_install_sandbox() {
    if [[ "$(uname -s)" == "Linux" ]]; then
        local pkg=""
        if   need apt-get; then pkg="apt-get install -y bubblewrap"
        elif need dnf;      then pkg="dnf install -y bubblewrap"
        elif need pacman;   then pkg="pacman -S --noconfirm bubblewrap"
        elif need zypper;   then pkg="zypper -n install bubblewrap"
        fi
        if [[ -z "$pkg" ]]; then
            _warn "no supported package manager found for bubblewrap"
            printf '    manual: https://github.com/containers/bubblewrap\n'
            return 1
        fi
        printf '  %sinstalling bubblewrap — the jail for volunteer jobs%s\n' "$BLD" "$RST"
        # sudo asks for a password on the tty; never hide that prompt
        if sudo $pkg; then
            if _bwrap_probe; then
                SANDBOX="bwrap"
                _say "bubblewrap installed — sandbox: bwrap"
                return 0
            fi
            _warn "bubblewrap installed but the probe failed (unprivileged user namespaces disabled?)"
            return 1
        fi
        _warn "could not install bubblewrap — volunteer mode stays refused"
        return 1
    fi
    # macOS: a container runtime is a VM — print the routes, never
    # surprise-install one. `blnq docker` does the detecting: it knows which
    # runtime this OS can actually run (colima needs 13+, Docker Desktop
    # 10.15+, and older than that runs nothing) and picks MacPorts or
    # Homebrew for colima when either is installed.
    printf '  %son macOS, volunteer mode needs a container runtime — run when ready:%s\n' "$DIM" "$RST"
    printf '    %sblnq docker%s                      # detects the right route for this Mac\n' "$CYN" "$RST"
    printf '      %smacOS 13+       %scolima via MacPorts/Homebrew (headless, no license)\n' "$BLD" "$RST"
    printf '      %smacOS 10.15–12  %sDocker Desktop\n' "$BLD" "$RST"
    printf '      %solder than 10.15 %snothing runs there — blnq says so instead of trying\n' "$BLD" "$RST"
    printf '    %s…or install OrbStack (orbstack.dev) / Docker Desktop yourself%s\n' "$CYN" "$RST"
    return 1
}

if [[ "$SANDBOX" == "none" && "$WITH_SANDBOX" -ne -1 ]]; then
    if [[ "$(uname -s)" == "Linux" ]]; then
        _do_sb=0
        if [[ "$WITH_SANDBOX" -eq 1 ]]; then
            _do_sb=1
        else
            printf '  %sInstall bubblewrap now? protects this PC when volunteering [Y/n] %s' "$BLD" "$RST"
            _ans=""
            read -r _ans </dev/tty || _ans=""
            [[ "$_ans" =~ ^[Nn] ]] || _do_sb=1
        fi
        if [[ "$_do_sb" -eq 1 ]]; then
            _install_sandbox || true
        else
            printf '  %sskipped — `blnq volunteer on` will be refused until a sandbox exists%s\n' "$DIM" "$RST"
        fi
    else
        _install_sandbox || true   # macOS: prints the routes only
    fi
fi

# docker tier: pre-pull the default image so the first job isn't a cold pull
if [[ "$SANDBOX" == "docker" ]] && ! docker image inspect python:3.12-alpine >/dev/null 2>&1; then
    printf '  %spulling python:3.12-alpine for the docker sandbox…%s\n' "$DIM" "$RST"
    docker pull python:3.12-alpine >/dev/null 2>&1 || _warn "image pull failed — the agent will retry on first job"
fi

# ── systemd service (runs by default when sudo/root is available) ──────
# Root has no $SUDO prefix and doesn't need one — `$SUDO tee` with an empty
# SUDO runs as root directly, so a root install gets the same boot service
# an admin-via-sudo install does.
if [[ "$WITH_SERVICE" -eq 1 ]] && { [[ -n "$SUDO" ]] || [[ "$(id -u)" -eq 0 ]]; }; then
    if [[ "$(uname -s)" == "Linux" ]] && need systemctl; then
        _log "setting up background service"
        SERVICE_FILE="$LIB_DIR/${APP}-website.service"
        if dl "$HUB/${APP}-website.service" "$SERVICE_FILE"; then
            $SUDO tee /etc/systemd/system/${APP}-website.service < "$SERVICE_FILE" > /dev/null
            $SUDO systemctl daemon-reload
            $SUDO systemctl enable --now ${APP}-website
            _say "background service active"
            SERVICE_INSTALLED=1
        else
            _warn "couldn't fetch ${APP}-website.service — no background service yet"
            printf '    add it later: %sblnq keepalive on%s  ·  or: %sblnq start%s\n' "$CYN" "$RST" "$CYN" "$RST"
        fi
    fi
fi

# ── PATH handling ─────────────────────────────────────────────────────
NEEDS_PATH=0
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then NEEDS_PATH=1; fi

# Which files will a NEW terminal of this user actually read?
#   · macOS's default shell is zsh: ~/.zshrc for an interactive window and
#     ~/.zprofile for a login shell — so `ssh host blnq` works too.
#   · bash: a new macOS Terminal window is a LOGIN shell, and it reads only
#     the FIRST of ~/.bash_profile, ~/.bash_login, ~/.profile — never
#     ~/.bashrc, and macOS's /etc/profile does not bridge them either
#     (verified on 10.13: a fresh login shell could not see blnq while a
#     non-login one could). So the profile file gets its OWN copy of the
#     line; ~/.bash_profile is created only when none of the three exists,
#     so creating it can never shadow a file the user already had.
#   · `sudo curl | bash` runs as root: persist into the INVOKING user's rc,
#     because /var/root/.bashrc is never read by anyone's terminal.
# The PATH line is self-guarding (`case ":$PATH:" in *":dir:"*) ;; …`), so
# writing it into two files can never add the directory twice.
RC_FILES=()
_rc_home="$HOME"
if [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != "root" ]]; then
    _rc_home="$(awk -F: -v u="$SUDO_USER" '$1 == u { print $6; exit }' /etc/passwd 2>/dev/null)"
    [[ -n "$_rc_home" ]] || _rc_home="$HOME"
fi
_shell_ref="${SHELL:-}"
if [[ -z "$_shell_ref" ]] && [[ "$(uname -s 2>/dev/null)" == "Darwin" ]] && need dscl; then
    # $SHELL is normally set by login(1); when it isn't, ask macOS which
    # shell this account really uses instead of guessing.
    _shell_ref="$(dscl . -read "/Users/${SUDO_USER:-${USER:-$(id -un)}}" UserShell 2>/dev/null | awk '{print $2}')"
fi
case "$_shell_ref" in
    */zsh)  RC_FILES=("$_rc_home/.zshrc" "$_rc_home/.zprofile") ;;
    */fish) RC_FILES=("$_rc_home/.config/fish/config.fish") ;;
    *)
        RC_FILES=("$_rc_home/.bashrc")
        _prof=""
        for _c in "$_rc_home/.bash_profile" "$_rc_home/.bash_login" "$_rc_home/.profile"; do
            if [[ -f "$_c" ]]; then _prof="$_c"; break; fi
        done
        if [[ -z "$_prof" ]]; then _prof="$_rc_home/.bash_profile"; fi   # create it
        RC_FILES+=("$_prof")
        ;;
esac
PATH_RC=""   # the first file that carries (or just received) the blnq line

# ── success card ──────────────────────────────────────────────────────
SUCCESS_BAR="${GRN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RST}"
printf '\n  %s\n' "$SUCCESS_BAR"
printf '  %s%s✓ %s CLI installed%s\n' "$BLD" "$GRN" "$APP" "$RST"
printf '  %s\n\n' "$SUCCESS_BAR"

printf '  %slocation%s\n' "$BLD" "$RST"
printf '    wrapper   %s%s%s\n' "$CYN" "$WRAPPER" "$RST"
printf '    client    %s%s%s\n' "$CYN" "$CLIENT_FILE" "$RST"
printf '    config    %s%s/%s/%s%s\n' "$DIM" "$HOME" ".config" "$APP" "$RST"
printf '    state     %s%s/%s/share/%s%s\n' "$DIM" "$HOME" ".local" "$APP" "$RST"
printf '\n'

printf '  %stry it now%s\n' "$BLD" "$RST"
printf '    %s$%s %s%s --help%s               list every subcommand\n'              "$DIM" "$RST" "$BLD" "$APP" "$RST"
printf '    %s$%s %s%s hi%s                   friendly first-run greeter\n'      "$DIM" "$RST" "$BLD" "$APP" "$RST"
printf '    %s$%s %s%s review FILE%s         scan + collect validator signatures\n' "$DIM" "$RST" "$BLD" "$APP" "$RST"
printf '    %s$%s %s%s verify FILE%s         check signatures locally (exit 0 = ok)\n' "$DIM" "$RST" "$BLD" "$APP" "$RST"
printf '    %s$%s %s%s graph stats%s         knowledge graph snapshot\n'        "$DIM" "$RST" "$BLD" "$APP" "$RST"
printf '    %s$%s %s%s graph search "x"%s    semantic search the graph\n'       "$DIM" "$RST" "$BLD" "$APP" "$RST"
printf '    %s$%s %s%s start%s                launch the local agent\n'          "$DIM" "$RST" "$BLD" "$APP" "$RST"
printf '    %s$%s %s%s doctor%s               full health report (pasteable)\n' "$DIM" "$RST" "$BLD" "$APP" "$RST"
printf '\n'

printf '  %sbonus%s\n' "$BLD" "$RST"
printf '    %s$%s echo "print(1+1)" > /tmp/x.py && %s%s /tmp/x.py%s\n' "$DIM" "$RST" "$BLD" "$APP" "$RST"
printf '      %s(scan → upload → run → stream output)%s\n' "$DIM" "$RST"
printf '    %s$%s %s%s scan /tmp/x.py%s         just scan, no upload\n'           "$DIM" "$RST" "$BLD" "$APP" "$RST"
printf '\n'

# ── optional: install LLM backend (llama.cpp preferred, ollama alternative) ─
should_install_llm() {
  [[ "$WITH_LLM" -eq  1 ]] && return 0
  [[ "$WITH_LLM" -eq -1 ]] && return 1
  [[ -t 0 ]] || return 1
  printf '  %sAlso install a local LLM backend? [y/N] %s' "$BLD" "$RST"
  local ans=""
  read -r ans </dev/tty || return 1
  [[ "$ans" =~ ^[Yy] ]]
}

if should_install_llm; then
  case ":$PATH:" in
    *":$BIN_DIR:"*) ;;
    *) export PATH="$BIN_DIR:$PATH" ;;
  esac

  printf '\n  %s%s⌨️  %s local LLM setup%s\n\n' "$BLD" "$BLNQ" "$APP" "$RST"
  printf '  %schoose your backend:%s\n' "$BLD" "$RST"
  printf '    %s1)%s llama.cpp  %s← preferred%s\n' "$GRN" "$RST" "$DIM" "$RST"
  printf '       · handles many concurrent requests efficiently\n'
  printf '       · lower memory usage than full Ollama\n'
  printf '       · Ollama runs llama.cpp internally anyway\n'
  printf '    %s2)%s Ollama      %s← alternative, runs one instance at a time%s\n\n' "$CYN" "$RST" "$DIM" "$RST"

  HAVE_LLAMA=0
  HAVE_OLLAMA=0
  LLAMA_BIN=""

  if command -v llama-cli >/dev/null 2>&1 || command -v llama-server >/dev/null 2>&1 || command -v llama >/dev/null 2>&1; then
    HAVE_LLAMA=1
    _say "llama.cpp already installed"
  fi

  if command -v ollama >/dev/null 2>&1; then
    HAVE_OLLAMA=1
    _say "ollama already installed"
  fi

  if [[ "$HAVE_LLAMA" -eq 0 ]] && [[ "$HAVE_OLLAMA" -eq 0 ]]; then
    printf '  %s📦%s installing llama.cpp for %s%s%s...\n\n' "$BLD" "$BLNQ" "$ACCENT" "$(uname -s)" "$RST"
    ARCH=$(uname -m)
    case "$(uname -s)" in
      Linux)
        case "$ARCH" in
          x86_64)  ASSET="llama-linux-x64.tar.gz" ;;
          aarch64|arm64) ASSET="llama-linux-arm64.tar.gz" ;;
          *) _warn "unsupported arch: $ARCH — download from https://github.com/ggerganov/llama.cpp/releases";;
        esac
        if [[ -n "$ASSET" ]]; then
          _spin "downloading llama.cpp" curl -fsSL "https://github.com/ggerganov/llama.cpp/releases/latest/download/$ASSET" -o /tmp/llama.tar.gz
          _spin "extracting" tar -xzf /tmp/llama.tar.gz -C /tmp
          LLAMA_BIN=$(find /tmp -name 'llama-cli' -o -name 'llama-server' 2>/dev/null | head -1)
          if [[ -n "$LLAMA_BIN" ]] && [[ -f "$LLAMA_BIN" ]]; then
            cp "$LLAMA_BIN" "$BIN_DIR/llama"
            chmod +x "$BIN_DIR/llama"
            _say "installed ${ACCENT}llama.cpp${RST} → ${ACCENT}$BIN_DIR/llama${RST}"
            HAVE_LLAMA=1
          fi
          rm -f /tmp/llama.tar.gz
        fi
        ;;
      Darwin)
        if need brew && brew list llama 2>/dev/null; then
          HAVE_LLAMA=1
          _say "llama.cpp via homebrew"
        else
          _warn "on macOS: brew install llama.cpp — or download from https://github.com/ggerganov/llama.cpp/releases"
        fi
        ;;
      *)
        _warn "unsupported platform — download from https://github.com/ggerganov/llama.cpp/releases"
        ;;
    esac
  fi

  LLM_MODEL=$("$APP" llm suggest --json 2>/dev/null \
    | "$PYTHON_BIN" -c 'import json,sys; print(json.load(sys.stdin).get("primary","gemma4:e2b"))' 2>/dev/null \
    || echo "gemma4:e2b")

  if [[ "$HAVE_LLAMA" -eq 1 ]]; then
    printf '\n  %s📦%s downloading model %s%s%s via huggingface%s\n\n' "$BLD" "$BLNQ" "$ACCENT" "$LLM_MODEL" "$RST" "$RST"
    MODEL_DIR="${HOME}/.local/share/${APP}/models"
    $SUDO mkdir -p "$MODEL_DIR" 2>/dev/null || mkdir -p "$MODEL_DIR"
    HF_URL="https://huggingface.co/$LLM_MODEL/resolve/main/$LLM_MODEL.gguf"
    if _spin "downloading ${ACCENT}${LLM_MODEL}.gguf${RST}" curl -fsSL --connect-timeout 30 --max-time 600 "$HF_URL" -o "${MODEL_DIR}/${LLM_MODEL}.gguf" 2>/dev/null; then
      _say "model saved to ${ACCENT}${MODEL_DIR}/${LLM_MODEL}.gguf${RST}"
      printf '\n  %s✓%s run locally:  %s%s chat "hello" --local%s\n' "$GRN" "$RST" "$CYN" "$APP" "$RST"
    else
      _warn "download failed — check your internet connection or try manually:"
      printf '    curl -fsSL %s -o %s\n' "$HF_URL" "${MODEL_DIR}/${LLM_MODEL}.gguf"
    fi
    printf '  %s✓%s more info:  %s%s llm status%s\n\n' "$GRN" "$RST" "$CYN" "$APP" "$RST"

  elif [[ "$HAVE_OLLAMA" -eq 1 ]]; then
    printf '\n  %s📦%s pulling model %s%s%s via ollama%s\n\n' "$BLD" "$CYN" "$ACCENT" "$LLM_MODEL" "$RST" "$RST"
    if ollama pull "$LLM_MODEL" 2>/dev/null; then
      _say "pulled ${ACCENT}${LLM_MODEL}${RST}"
    else
      _warn "pull failed — retry with: ollama pull ${LLM_MODEL}"
    fi
    printf '\n  %s✓%s run locally:  %s%s chat "hello" --local%s\n' "$GRN" "$RST" "$CYN" "$APP" "$RST"
    printf '  %s✓%s more info:  %s%s llm status%s\n\n' "$GRN" "$RST" "$CYN" "$APP" "$RST"
  else
    _warn "no LLM backend installed — ${APP} will use the API gateway"
    printf '    %sto install later:%s curl -sSL %s/install.sh | bash -s -- --with-llm\n' "$DIM" "$RST" "$HUB"
    printf '    %sor manually:%s https://ollama.com/download  ·  https://github.com/ggerganov/llama.cpp/releases\n\n' "$CYN" "$RST"
  fi
fi

# ── PATH advice ──────────────────────────────────────────────────────
# `curl | bash` runs in a subshell: any `export PATH` here dies with it. The
# only way to make `blnq` work in the NEXT terminal is to persist the line.
# Two rules, both learned the hard way:
#   · persist whenever the rc file lacks the line — "already on PATH in THIS
#     shell" (someone exported it by hand, or sudo put it there) says nothing
#     about a freshly opened terminal;
#   · never touch rc files for default system dirs: /usr/local/bin is on
#     every macOS login PATH already, so a line there is pure clutter.
PATH_STATE="already on PATH"
if [[ "$NEEDS_PATH" -eq 1 ]]; then PATH_STATE="NOT on PATH"; fi

if [[ "$NO_PATH" -eq 0 ]]; then
    for _rc in "${RC_FILES[@]}"; do
        case "$BIN_DIR" in
            /usr/local/bin|/usr/bin|/bin|/usr/sbin|/sbin) continue ;;
        esac
        mkdir -p "$(dirname "$_rc")" 2>/dev/null || true
        if grep -qF "$BIN_DIR" "$_rc" 2>/dev/null; then
            if [[ -z "$PATH_RC" ]]; then PATH_RC="$_rc"; fi
            continue
        fi
        case "$_rc" in
            */config.fish) _pline="fish_add_path $BIN_DIR" ;;
            *) _pline=$(printf 'case ":$PATH:" in *":%s:"*) ;; *) export PATH="%s:$PATH" ;; esac' "$BIN_DIR" "$BIN_DIR") ;;
        esac
        if printf '\n# blnq CLI - added by the installer\n%s\n' "$_pline" >> "$_rc" 2>/dev/null; then
            if [[ -z "$PATH_RC" ]]; then PATH_RC="$_rc"; fi
            # Only the FIRST file (the interactive rc) gets named in the
            # status line — that is the one users are told to source.
            if [[ "$NEEDS_PATH" -eq 1 && "$PATH_STATE" == "NOT on PATH" ]]; then
                PATH_STATE="added to $_rc"
            fi
        fi
    done

    # …and make the login file LOAD ~/.bashrc as well. Users keep nvm,
    # aliases and their own PATH lines there, and a login shell reads only
    # the profile file — without this, `nvm` silently never loads in a new
    # Terminal (verified on 10.13: NVM_DIR came back empty). The source is
    # guarded so it is added once, and skipped when the user already does
    # it themselves.
    if [[ "${RC_FILES[0]}" == */.bashrc ]]; then
        _prof="${RC_FILES[1]}"
        if [[ -f "$_prof" ]] && ! grep -qF '.bashrc' "$_prof"; then
            printf '\n# blnq: login shells also load ~/.bashrc (nvm, aliases, PATH)\nif [ -n "$BASH_VERSION" ]; then [ -r "$HOME/.bashrc" ] && . "$HOME/.bashrc"; fi\n' >> "$_prof" 2>/dev/null || true
        fi
    fi
fi

if [[ -n "$PATH_RC" && "$PATH_STATE" == "NOT on PATH" ]]; then
    PATH_STATE="saved in $PATH_RC"
fi
printf '  %spaths   %s %s\n' "$BLD" "$RST" "$PATH_STATE"
if [[ -n "$PATH_RC" ]]; then
    printf '    %snew terminals get it automatically — for this shell: source %s%s\n' "$DIM" "$PATH_RC" "$RST"
elif [[ "$NEEDS_PATH" -eq 1 ]]; then
    printf '    %sadd it for this shell:\n' "$DIM"
    printf '      %sexport PATH="%s:$PATH"%s\n' "$CYN" "$BIN_DIR" "$RST"
    printf '    %s\n' "$RST"
fi

# ── post-install verification ──────────────────────────────────────────
printf '\n'
printf '  %s━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━%s\n' "$BLNQ" "$RST"
printf '  %s  ⚡ VERIFICATION — making sure everything is connected ⚡%s\n' "$BLD" "$RST"
printf '  %s━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━%s\n' "$BLNQ" "$RST"

HUB_OK=0
if need curl; then
    if curl -fsSL --connect-timeout 5 --max-time 10 "$HUB/api/health" > /dev/null 2>&1; then
        HUB_OK=1
    fi
elif need wget; then
    if wget -q --timeout=10 -O - "$HUB/api/health" > /dev/null 2>&1; then
        HUB_OK=1
    fi
fi

# ── verify the CLI is actually runnable ────────────────────────────────
# The old verification probed only the HUB over the network, then declared
# "blnq is live on your machine!" — without ever checking the command was on
# PATH. It wasn't, which is how a fresh install ends in "blnq: command not found".
CLI_OK=0; CLI_WHY=""
if command -v blnq >/dev/null 2>&1; then
    CLI_OK=1
elif [[ -x "$WRAPPER" ]]; then
    CLI_WHY="$WRAPPER exists but its directory is not on PATH"
elif [[ -x "$BIN_DIR/blnq" ]]; then
    CLI_WHY="$BIN_DIR exists but is not on PATH"
else
    CLI_WHY="wrapper missing at $WRAPPER"
fi

if [[ "$CLI_OK" -eq 1 ]]; then
    printf '  %s✓%s blnq is on your PATH — run it in a moment\n' "$GRN" "$RST"
else
    printf '  %s✗%s blnq is NOT runnable yet — %s\n' "$YLW" "$RST" "$CLI_WHY"
    printf '  %sto fix it right now, run one of these:%s\n' "$BLD" "$RST"
    if [[ -n "$PATH_RC" && -f "$PATH_RC" ]]; then
        printf '      %ssource %s%s          # then: blnq --help\n' "$CYN" "$PATH_RC" "$RST"
    fi
    printf '      %sexport PATH="%s:$PATH"%s\n' "$CYN" "$BIN_DIR" "$RST"
    printf '      %s# …or simply open a new terminal\n' "$DIM"
fi

if [[ "$HUB_OK" -eq 1 ]]; then
    printf '  %s✓%s %s is reachable — the network is alive!\n' "$GRN" "$RST" "$HUB"
    if [[ "$SYSTEM_WIDE" -eq 1 ]]; then
        printf '  %s✓%s system-wide install — ALL users on this machine get %s\n' "$GRN" "$RST" "$APP"
        if [[ "$SERVICE_INSTALLED" -eq 1 ]]; then
            printf '  %s✓%s background service is running — blnq works even while you sleep\n' "$GRN" "$RST"
        else
            printf '  %sto start the background service: %sblnq keepalive on%s\n' "$DIM" "$CYN" "$RST"
        fi
        printf '\n'
        printf '  %s⚡ WOW! system-wide install — your computer is now part of the distributed compute network!%s\n' "$BLNQ$BLD" "$RST"
        printf '  %severyone on this machine benefits · your CPU is contributing to solving real problems!%s\n\n' "$ACCENT" "$RST"
    else
        printf '  %s✓%s you are now connected — ready to help on this machine\n' "$GRN" "$RST"
        printf '\n'
        printf '  %s⚡ you'\''re connected — blnq is live on your machine! ⚡%s\n' "$BLNQ$BLD" "$RST"
        printf '  %sready for everyone on this computer? upgrade to system-wide:%s\n' "$DIM" "$RST"
        printf '    %sblnq install system%s   ·   %ssudo curl -sSL %s/install.sh | bash%s\n\n' "$CYN" "$RST" "$CYN" "$HUB" "$RST"
    fi
    printf '  %s🌐 see your node on the network:%s\n' "$BLD" "$RST"
    printf '    %shttps://blnq.org%s\n\n' "$CYN" "$RST"
else
    printf '  %s!%s %s not reachable — %s is installed and will connect automatically when online\n' "$YLW" "$RST" "$HUB" "$APP"
    printf '  %s→ try:%s\n' "$BLD" "$RST"
    printf '      %sblnq doctor%s            full health report (pasteable)\n' "$CYN" "$RST"
    printf '      %scurl -sI %s/api/health%s   is the hub up from here?\n' "$CYN" "$HUB" "$RST"
    printf '      %sblnq start%s            start the local agent once you are online\n\n' "$CYN" "$RST"
fi

# ── footer ────────────────────────────────────────────────────────────
printf '\n'
printf '  %s⚡%s  github.com/htmlfarmer/blnq  ·  %s  ·  support@%s%s\n' \
    "$ACCENT" "$RST" "${APP}.org" "${APP}.org" "$RST"
printf '\n'
