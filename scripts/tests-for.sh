#!/usr/bin/env bash
# tests-for.sh — "I edited X, which tests do I run?"
#
# Single source of truth for the file → test map. Both AI and humans should
# call this instead of re-deriving coverage from scratch (that re-derivation
# is how v0.6.6 shipped an unescaped % in a help string: nothing said
# "blnq-cli.py was edited → run the parser contract test").
#
#   scripts/tests-for.sh api/routes/triples.js      # tests covering a file
#   scripts/tests-for.sh --changed                  # tests for git working tree
#   scripts/tests-for.sh --check                    # is the map itself sound?
#   scripts/tests-for.sh --index                    # (re)generate tests/INDEX.md
#   scripts/tests-for.sh --all                      # full inventory by tier
#
# Self-verifying by construction (--check fails if the map rots):
#   * every test named in the map exists on disk
#   * every test on disk is in the map (helpers declared, none forgotten)
#   * every source pattern still matches a real file (renames are caught)
#
# Exit codes: 0 ok / 1 problems found / 2 usage error.
set -euo pipefail

cd "$(dirname "$0")/.."

# ── THE MAP ──────────────────────────────────────────────────────────────
# test-file | tier | run-command | source globs it covers (space-separated)
#
# ⚠ `|` is the FIELD DELIMITER: a run-command must not contain a literal `|`
#   (no shell pipes, no `a|b` alternation). Need a pipe? put the logic in the
#   test/script itself and keep the command a plain invocation — that also
#   keeps credential literals out of this file, which the secret-guard blocks
#   (correctly) at commit time.
#
# tiers: fast-local  standalone, no services (run these first, always)
#        needs-hub   API on :3099 must be up
#        needs-db    postgres must be up (usually also needs-hub)
#        needs-browser  playwright + chromium
#        needs-network  real internet
#        needs-docker   docker daemon + may pull images
#        helper      not run directly; invoked by another test
# A pattern matching no file on disk = stale entry = --check failure.
MANIFEST=$(cat <<'EOF'
test_cli_parser.py|fast-local|python3 tests/test_cli_parser.py|blnq-cli.py
test_authz.py|fast-local|python3 tests/test_authz.py|blnq-cli.py
test_bwrap_jail.py|fast-local|python3 tests/test_bwrap_jail.py|blnq-cli.py
test_hub_portal.py|fast-local|python3 tests/test_hub_portal.py|blnq-cli.py
test_job_runner.py|fast-local|python3 tests/test_job_runner.py|blnq-cli.py
test_llm_tiers.py|fast-local|python3 tests/test_llm_tiers.py|blnq-cli.py
test_preflight_signals.py|fast-local|python3 tests/test_preflight_signals.py|blnq-cli.py
test_rejection_card.py|fast-local|python3 tests/test_rejection_card.py|blnq-cli.py
test_cli_run_args.py|fast-local|python3 tests/test_cli_run_args.py|blnq-cli.py
test_cli_stream.py|fast-local|python3 tests/test_cli_stream.py|blnq-cli.py
test_sharing.py|fast-local|python3 tests/test_sharing.py|blnq-cli.py
test_uninstall.py|fast-local|python3 tests/test_uninstall.py|blnq-cli.py
test_update_rollback.py|fast-local|python3 tests/test_update_rollback.py|blnq-cli.py
test_install_python.sh|fast-local|bash tests/test_install_python.sh|install.sh blnq
test_path_repair.py|fast-local|python3 tests/test_path_repair.py|blnq-cli.py
test_transport_labels.py|fast-local|python3 tests/test_transport_labels.py|blnq-cli.py
test_metrics_macos.py|fast-local|python3 tests/test_metrics_macos.py|blnq-cli.py
test_macos_runtime.py|fast-local|python3 tests/test_macos_runtime.py|blnq-cli.py
test_printf_args.py|fast-local|python3 tests/test_printf_args.py|install.sh blnq install-blnq.sh
test_autostart.py|fast-local|python3 tests/test_autostart.py|blnq-cli.py
test_p2p_cross.py|fast-local|python3 tests/test_p2p_cross.py|blnq-cli.py api/lib/p2pCrypto.js
test_trust_cross.py|fast-local|python3 tests/test_trust_cross.py|blnq-cli.py api/lib/attest.js
test_adversarial.js|fast-local|node tests/test_adversarial.js|api/services/safetyCheck.js api/lib/piiScan.js tests/fixtures/unsafe/*
test_ai_concurrency.js|fast-local|node tests/test_ai_concurrency.js|api/services/aiSafetyReview.js
test_attestation_contract.js|fast-local|node tests/test_attestation_contract.js|api/lib/attestation-contract.json
test_attest_parity.js|fast-local|node tests/test_attest_parity.js|api/lib/attest.js
test_catalog.js|fast-local|node tests/test_catalog.js|api/lib/catalog.js
test_keepalive_preflight.js|fast-local|node tests/test_keepalive_preflight.js|api/lib/keepalive.js
test_egress.js|fast-local|node tests/test_egress.js|api/lib/egressPolicy.js
test_egress_proxy.js|fast-local|node tests/test_egress_proxy.js|api/services/egressProxy.js
test_pages_js.js|fast-local|node tests/test_pages_js.js|*.html
test_run_ordering.js|fast-local|node tests/test_run_ordering.js|api/routes/run.js api/routes/jobs.js
test_task_queue.js|fast-local|node tests/test_task_queue.js|api/services/taskQueue.js api/migrations/003_tasks.sql
test_run_stream.js|fast-local|node tests/test_run_stream.js|api/lib/runStream.js api/routes/run.js
test_safety_check.js|fast-local|node tests/test_safety_check.js|api/services/safetyCheck.js
test_scan_secrets.py|fast-local|python3 tests/test_scan_secrets.py|scripts/scan_secrets.py
test_wire.js|fast-local|node tests/test_wire.js|api/lib/wire.js
test_security_matrix.js|needs-db|node tests/test_security_matrix.js|api/server.js api/lib/trust.js
test_reaper.py|needs-hub+needs-db|python3 tests/test_reaper.py|api/server.js
test_human_vote.js|needs-hub+needs-db|BLNQ_HUB=http://127.0.0.1:3099 node tests/test_human_vote.js|api/routes/attest.js api/lib/trust.js api/routes/inspect.js
e2e_signed_worker.py|needs-hub+needs-db|python3 tests/e2e_signed_worker.py|api/routes/workers.js
e2e_tasks.py|needs-hub+needs-db|python3 tests/e2e_tasks.py|api/routes/tasks.js api/services/taskQueue.js api/lib/reaper.js tasks.html
e2e_love.py|needs-hub+needs-db|python3 tests/e2e_love.py|api/routes/*.js
e2e_collective_v2.py|needs-hub+needs-db|python3 tests/e2e_collective_v2.py|blnq-cli.py api/routes/*.js
e2e_terminal.py|needs-hub+needs-db|python3 tests/e2e_terminal.py|blnq-cli.py api/routes/*.js
e2e_run_stream.py|needs-hub+needs-db|python3 tests/e2e_run_stream.py|blnq-cli.py api/routes/run.js api/lib/runStream.js api/services/containerPool.js
cli_smoke.sh|needs-hub+needs-db|bash tests/cli_smoke.sh|blnq-cli.py api/routes/*.js
test_p2p_relay.py|needs-hub+needs-db|python3 tests/test_p2p_relay.py|api/routes/p2p.js blnq-cli.py
test_p2p_direct.py|needs-hub+needs-db|python3 tests/test_p2p_direct.py|api/routes/p2p.js blnq-cli.py
e2e_site.js|needs-browser+needs-hub|node tests/e2e_site.js|*.html js/*.js css/*.css
e2e_leaderboard_gui.js|needs-browser+needs-hub|node tests/e2e_leaderboard_gui.js|leaderboard.html
e2e_trust_gui.js|needs-browser+needs-hub|node tests/e2e_trust_gui.js <64-hex-subject>|trust.html
test_egress_network.js|needs-network|node tests/test_egress_network.js|api/lib/egressPolicy.js api/services/egressProxy.js
test_egress_stack.js|needs-docker|node tests/test_egress_stack.js|api/services/egressNet.js
p2p_node_helper.js|helper|-|api/lib/p2pCrypto.js
trust_node_helper.js|helper|-|api/lib/attest.js
static_server.js|helper|-|*.html
EOF
)

# Source areas with NO automated test today. Listed so `--check` can tell an
# honest "nothing covers this" from a map that simply forgot to grow.
UNCOVERED=$(cat <<'EOF'
install-blnq.sh
install-blnq.ps1
blnq.cmd
scripts/*
css/*
api/migrations/001_create_scripts.sql
api/migrations/002_collective_v2.sql
EOF
)

usage() { sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

# ── helpers ──────────────────────────────────────────────────────────────
manifest_tests() { printf '%s\n' "$MANIFEST" | cut -d'|' -f1; }
manifest_tier()  { printf '%s\n' "$MANIFEST" | awk -F'|' -v t="$1" '$1==t{print $2}'; }
manifest_cmd()   { printf '%s\n' "$MANIFEST" | awk -F'|' -v t="$1" '$1==t{print $3}'; }

# glob-match a manifest pattern against a repo-relative path (bash case globs)
matches() { # $1=path $2=pattern
    case "$1" in $2) return 0 ;; esac
    # also allow a pattern to match a parent dir prefix (api/routes/*.js vs
    # api/routes/sub/file.js is NOT intended — keep it strict, but let a bare
    # directory pattern like scripts/* work as written)
    return 1
}

# ── --check: verify the map itself ───────────────────────────────────────
do_check() {
    local problems=0 t pat f

    # 1. every test named in the map exists on disk
    while IFS= read -r t; do
        if [[ ! -f "tests/$t" ]]; then
            echo "✗ map names a test that does not exist: tests/$t"
            problems=1
        fi
    done < <(manifest_tests)

    # 2. every test on disk is in the map (helpers declared, none forgotten)
    while IFS= read -r f; do
        f=$(basename "$f")
        if ! printf '%s\n' "$MANIFEST" | cut -d'|' -f1 | grep -qxF "$f"; then
            echo "✗ tests/$f is on disk but NOT in the map — add it (or declare tier=helper)"
            problems=1
        fi
    done < <(ls tests/*.py tests/*.js tests/*.sh 2>/dev/null)

    # 3. every source pattern still matches a real file (catches renames).
    #    read -ra splits on IFS but does NOT glob — `for p in $pats` would
    #    expand `*.html` against the cwd and silently test the wrong thing.
    while IFS='|' read -r _t _tier _cmd pats; do
        read -ra pat_arr <<< "$pats"
        for pat in "${pat_arr[@]}"; do
            if ! compgen -G "$pat" > /dev/null; then
                echo "✗ stale pattern in map: '$pat' (matches nothing on disk)"
                problems=1
            fi
        done
    done <<< "$MANIFEST"

    if [[ $problems -eq 0 ]]; then
        echo "✓ map is sound: $(printf '%s\n' "$MANIFEST" | wc -l) tests mapped,"
        echo "  every mapped test exists, every test on disk is mapped,"
        echo "  every source pattern resolves."
        return 0
    fi
    echo
    echo "map has problems — fix them before trusting any output of this script."
    return 1
}

# ── --index: generate tests/INDEX.md from the map ────────────────────────
do_index() {
    local out=tests/INDEX.md
    {
        echo "# Test index — what to run after editing X"
        echo
        echo "> **Generated by \`scripts/tests-for.sh --index\` from the map in that script.**"
        echo "> Do not hand-edit: \`scripts/tests-for.sh --check\` verifies the map, and"
        echo "> \`--index\` re-derives this file from it."
        echo
        echo '## Quick answer'
        echo
        echo '```bash'
        echo 'scripts/tests-for.sh <path> [more paths...]   # tests covering those files'
        echo 'scripts/tests-for.sh --changed                # tests for uncommitted work'
        echo 'scripts/tests-for.sh --check                  # is the map still honest?'
        echo '```'
        echo
        echo 'Run **fast-local** tests first — they need no services and catch most'
        echo 'regressions in seconds. Tests marked \`needs-*\` require a running hub,'
        echo 'database, browser, network or docker; run them before you ship changes'
        echo 'to the area they cover.'
        echo
        echo '## Coverage by source area'
        echo
        echo '| Edited this | Run these (fast-local first) |'
        echo '|---|---|'
        # invert the map: pattern → tests
        printf '%s\n' "$MANIFEST" | awk -F'|' '{n=split($4,p," ");for(i=1;i<=n;i++)print p[i]"\t"$1}' \
        | sort | awk -F'\t' '
            { if ($1 != prev) { if (prev != "") print "| `" prev "` | " acc " |"; prev=$1; acc="" }
              acc = acc (acc=="" ? "" : ", ") "`" $2 "`" }
            END { if (prev != "") print "| `" prev "` | " acc " |" }'
        echo
        echo '## Full inventory'
        echo
        echo '| Test | Tier | Command | Covers |'
        echo '|---|---|---|---|'
        printf '%s\n' "$MANIFEST" | awk -F'|' '{printf "| `%s` | %s | `%s` | %s |\n", $1, $2, $3, $4}'
        echo
        echo '## Not covered by any test today'
        echo
        printf '%s\n' "$UNCOVERED" | sed 's/^/* `/; s/$/`/'
        echo
        echo '## Tiers'
        echo
        echo '| Tier | Means |'
        echo '|---|---|'
        echo '| `fast-local` | standalone, no services — run always |'
        echo '| `needs-hub` | API on :3099 must be up |'
        echo '| `needs-db` | postgres must be up |'
        echo '| `needs-browser` | playwright + chromium |'
        echo '| `needs-network` | real internet |'
        echo '| `needs-docker` | docker daemon; may pull images |'
        echo '| `helper` | not run directly — invoked by another test |'
        echo
        echo 'Every test is a standalone script with its own pass/fail counter and'
        echo 'a nonzero exit code on failure. **pytest collects nothing here** — do'
        echo 'not use it as the runner.'
    } > "$out"
    echo "wrote $out ($(printf '%s\n' "$MANIFEST" | wc -l | tr -d ' ') tests)"
}

# ── --all: full inventory grouped by tier ────────────────────────────────
do_all() {
    for tier in fast-local needs-db needs-hub needs-hub+needs-db \
                needs-browser+needs-hub needs-network needs-docker helper; do
        local rows
        rows=$(printf '%s\n' "$MANIFEST" | awk -F'|' -v t="$tier" '$2==t')
        [[ -z $rows ]] && continue
        echo "── $tier"
        printf '%s\n' "$rows" | awk -F'|' '{printf "   %-28s %s\n", $1, $3}'
        echo
    done
}

# ── default: map files → tests ───────────────────────────────────────────
run_map() {
    local -a inputs=("$@")
    local -a fast=() slow=() gaps=() content=()
    local f t tier cmd pat ok found known gap_pat

    # Content/config files never have tests: docs, images, styles, data.
    # Warning about them would bury the signal in noise.
    is_content() {
        case "$1" in
            *.md|*.txt|*.png|*.jpg|*.jpeg|*.gif|*.svg|*.webp|*.ico|*.lock|*.css) return 0 ;;
            *.json|*.yaml|*.yml|*.xml|*.toml|*.ini|*.example|*.service|*.env) return 0 ;;
            *.retired-*|*.tar.gz|LICENSE*|.gitignore|.secret-guard-ignore) return 0 ;;
            docs/*|logo/*|samples/*|.github/*|__pycache__/*|*.pyc) return 0 ;;
        esac
        return 1
    }

    for f in "${inputs[@]}"; do
        f=${f#./}
        # a test file itself: editing it means RUN it, not map it
        if [[ $f == tests/* ]]; then
            local base=${f#tests/} cmd_here tier_here
            cmd_here=$(printf '%s\n' "$MANIFEST" | awk -F'|' -v b="$base" '$1==b{print $3"|" $2;exit}')
            if [[ -n $cmd_here ]]; then
                tier_here=${cmd_here#*|}; cmd_here=${cmd_here%%|*}
                if [[ $cmd_here == "-" ]]; then
                    fast+=("(helper — run the test that invokes it: grep -l ${base} tests/*)")
                    continue
                fi
                fast+=("$cmd_here   # ← you edited this test")
                continue
            fi
            # not a mapped test (INDEX.md, fixtures/…) — fall through to
            # normal mapping so fixtures still reach their covering test
        fi
        found=0
        while IFS='|' read -r t tier cmd pats; do
            [[ $tier == helper ]] && continue
            read -ra pat_arr <<< "$pats"
            ok=0
            for pat in "${pat_arr[@]}"; do
                if matches "$f" "$pat"; then ok=1; break; fi
            done
            [[ $ok -eq 0 ]] && continue
            found=1
            if [[ $tier == fast-local ]]; then
                fast+=("$cmd")
            else
                slow+=("[$tier] $cmd")
            fi
        done <<< "$MANIFEST"
        if [[ $found -eq 0 ]]; then
            if is_content "$f"; then
                content+=("$f")
                continue
            fi
            known=0
            while IFS= read -r pat; do
                [[ -z $pat ]] && continue
                if matches "$f" "$pat"; then known=1; gap_pat="$pat"; break; fi
            done <<< "$UNCOVERED"
            if [[ $known -eq 1 ]]; then
                gaps+=("KNOWN:$gap_pat|$f")
            else
                gaps+=("UNMAPPED|$f")
            fi
        fi
    done

    if [[ ${#fast[@]} -gt 0 ]]; then
        echo "── fast-local (run first — no services, seconds)"
        printf '%s\n' "${fast[@]}" | sort -u | sed 's/^/   /'
        echo
    fi
    if [[ ${#slow[@]} -gt 0 ]]; then
        echo "── needs services (run before shipping this change)"
        printf '%s\n' "${slow[@]}" | sort -u | sed 's/^/   /'
        echo
    fi
    if [[ ${#gaps[@]} -gt 0 ]]; then
        echo "── no test coverage"
        # collapse known-gap files under their shared pattern: 14 files in
        # scripts/* is one sentence, not fourteen.
        local -a unmapped=()
        local -A gap_groups=()
        local g tag val
        for g in "${gaps[@]}"; do
            tag=${g%%|*}          # KNOWN:<pattern>  or  UNMAPPED
            val=${g#*|}
            if [[ $tag == KNOWN:* ]]; then
                gap_groups["${tag#KNOWN:}"]+="${val} "
            else
                unmapped+=("$val")
            fi
        done
        local -a files_arr
        for g in "${!gap_groups[@]}"; do
            read -ra files_arr <<< "${gap_groups[$g]}"
            if [[ ${#files_arr[@]} -le 1 ]]; then
                echo "   $g — known gap: no automated test"
            else
                echo "   $g — known gap: no automated test (${#files_arr[@]} files: ${files_arr[*]})"
            fi
        done
        if [[ ${#unmapped[@]} -gt 0 ]]; then
            printf '%s\n' "${unmapped[@]}" | sort -u | sed 's/^/   /;s/$/ — UNMAPPED: add an entry to scripts\/tests-for.sh/'
        fi
        echo
    fi
    if [[ ${#content[@]} -gt 0 ]]; then
        echo "── content/config (${#content[@]} file(s) — no test expected, not listed)"
    fi
    if [[ ${#fast[@]} -eq 0 && ${#slow[@]} -eq 0 && ${#gaps[@]} -eq 0 ]]; then
        if [[ ${#inputs[@]} -eq 0 ]]; then
            echo "no inputs — nothing to map"
        elif [[ ${#content[@]} -gt 0 ]]; then
            echo "nothing to run — every input is content/config (no test expected)"
        else
            echo "nothing to run"
        fi
    fi
}

# ── --run: EXECUTE the fast-local tests covering files ──────────────────
# Used by .githooks/pre-commit. Deliberately fast-local only: a commit gate
# that takes a minute gets bypassed, and a bypassed gate is worse than none.
# needs-hub/needs-db/needs-browser tests are not up at commit time — run
# `scripts/tests-for.sh --changed` before you push for those.
do_run() {
    local scope="${1:---staged}"   # --staged | --changed
    local -a inputs=()
    if [[ $scope == --staged ]]; then
        mapfile -t inputs < <(git diff --cached --name-only --diff-filter=ACM 2>/dev/null)
    else
        mapfile -t inputs < <({
            git diff --name-only HEAD 2>/dev/null || true
            git ls-files --others --exclude-standard 2>/dev/null || true
        } | sort -u)
    fi
    if [[ ${#inputs[@]} -eq 0 ]]; then
        echo "gate: nothing staged — no tests to run"
        return 0
    fi
    # collect the fast-local commands covering those files (deduped, ordered)
    local -a cmds=()
    local f t tier cmd pats found ok
    for f in "${inputs[@]}"; do
        f=${f#./}
        found=0
        while IFS='|' read -r t tier cmd pats; do
            [[ $tier == fast-local ]] || continue
            read -ra pat_arr <<< "$pats"
            ok=0
            for pat in "${pat_arr[@]}"; do
                if matches "$f" "$pat"; then ok=1; break; fi
            done
            [[ $ok -eq 0 ]] && continue
            found=1
            cmds+=("$cmd")
        done <<< "$MANIFEST"
        # a test file itself → run it directly
        if [[ $f == tests/* ]]; then
            local base=${f#tests/} c
            c=$(printf '%s\n' "$MANIFEST" | awk -F'|' -v b="$base" '$1==b{print $3;exit}')
            if [[ -n $c && $c != "-" ]]; then found=1; cmds+=("$c"); fi
        fi
        if [[ $found -eq 0 ]]; then
            echo "gate: no fast-local test covers $f (see scripts/tests-for.sh $f)"
        fi
    done
    if [[ ${#cmds[@]} -eq 0 ]]; then
        echo "gate: no fast-local tests apply — OK"
        return 0
    fi
    mapfile -t cmds < <(printf '%s\n' "${cmds[@]}" | sort -u)
    echo "gate: ${#cmds[@]} fast-local test(s) for ${#inputs[@]} staged file(s)"
    local c rc=0
    for c in "${cmds[@]}"; do
        printf '  · %s … ' "$c"
        local out
        if out=$(timeout 180 bash -c "$c" 2>&1); then
            echo "✓"
        else
            echo "✗"
            printf '%s\n' "$out" | tail -15 | sed 's/^/      /'
            rc=1
        fi
    done
    if [[ $rc -ne 0 ]]; then
        echo "gate: FAILED — fix the test, or bypass ONCE → git commit --no-verify" >&2
    else
        echo "gate: all passed ✓"
    fi
    return $rc
}

# ── dispatch ─────────────────────────────────────────────────────────────
[[ $# -eq 0 ]] && usage

case "$1" in
    --check)   do_check ;;
    --index)   do_index ;;
    --all)     do_all ;;
    --run)     shift; do_run "${1:---staged}" ;;
    --changed)
        # uncommitted work: tracked modifications + untracked new files
        mapfile -t _files < <({
            git diff --name-only HEAD 2>/dev/null || true
            git ls-files --others --exclude-standard 2>/dev/null || true
        } | sort -u | grep -v '^$' || true)
        if [[ ${#_files[@]} -eq 0 ]]; then
            echo "clean working tree — nothing changed"
            exit 0
        fi
        run_map "${_files[@]}"
        ;;
    -h|--help) usage ;;
    *)         run_map "$@" ;;
esac
