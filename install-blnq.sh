#!/usr/bin/env bash
# install-blnq.sh — LEGACY NAME, kept so every old one-liner keeps working:
#     curl -sSL https://blnq.org/install-blnq.sh | bash
# The installer now lives at https://blnq.org/install.sh — this shim just
# forwards to it, passing along whatever flags you gave it:
#     curl -sSL https://blnq.org/install.sh | bash
set -euo pipefail

HUB="https://blnq.org"

# 1) Local clone (./install-blnq.sh): run the real installer sitting next to us.
#    Only when we were executed AS A FILE — BASH_SOURCE is empty when this shim
#    is piped in via `curl | bash`, and we must not grab a random ./install.sh.
_src="${BASH_SOURCE[0]-}"
if [[ -n "$_src" ]]; then
    _dir="$(cd "$(dirname "$_src")" 2>/dev/null && pwd || true)"
    if [[ -n "$_dir" && -f "$_dir/install.sh" ]]; then
        exec bash "$_dir/install.sh" "$@"
    fi
fi

# 2) Piped from the network: fetch the real installer and run it with our args.
if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$HUB/install.sh" | bash -s -- "$@"
elif command -v wget >/dev/null 2>&1; then
    wget -qO- "$HUB/install.sh" | bash -s -- "$@"
else
    printf '  ✗ need curl or wget to download %s/install.sh\n' "$HUB" >&2
    printf '  → try:\n' >&2
    printf '      sudo apt install curl        # debian/ubuntu\n' >&2
    printf '      sudo dnf install curl        # fedora\n' >&2
    printf '      …then: curl -sSL %s/install.sh | bash\n' "$HUB" >&2
    exit 1
fi
