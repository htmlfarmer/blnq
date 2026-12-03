# bLNQ.ORG

**"Why pay for that?"** — The rebellious, joyful answer to "everything costs money."

bLNQ is a curated portal of genuinely free tools, services, and resources. Built by rebels, for rebels. No gimmicks, no "free trials," just actually free stuff.

[![GitHub stars](https://img.shields.io/github/stars/blnq-org/blnq.org)](https://github.com/blnq-org/blnq.org/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

---

## THE GRAND VISION 🌟

bLNQ is evolving into a **distributed compute collective** where:

1. **Your Scripts Library** — Store, share, and discover useful Python scripts
2. **AI Safety Review** — Every script is audited by AI before it can run
3. **Distributed Workers** — hivv.org, xyzo.org, and other machines can run approved scripts
4. **Total Transparency** — All scripts are public and auditable by humans and AIs

```
┌─────────────────────────────────────────────────────────────────┐
│                    THE bLNQ COLLECTIVE                          │
│                                                                 │
│   ┌──────────┐   ┌──────────┐   ┌──────────┐                  │
│   │  blnq    │   │  hivv    │   │  xyzo    │   ← Your nodes  │
│   │  (hub)   │◄──│ (worker) │◄──│ (worker) │                  │
│   └────┬─────┘   └──────────┘   └──────────┘                  │
│        │                                                      │
│   ┌────▼─────┐                                               │
│   │ Scripts  │ ← Public library of AI-reviewed Python scripts │
│   │ Database │                                               │
│   └──────────┘                                               │
│                                                                 │
│   Anyone can submit scripts. AI reviews for safety.            │
│   Approved scripts can run on any connected node.              │
└─────────────────────────────────────────────────────────────────┘
```

---

## 🚀 Quick Start

### Frontend (Static Files)

```bash
# Open index.html directly, or serve with Python:
python3 -m http.server 8080
# Then open http://localhost:8080
```

### API Server

```bash
cd api
npm install
cp .env.example .env  # Add OAuth credentials (optional)
PORT=3099 npm start   # Runs on port 3099
```

### Database Setup

```bash
# Run migrations
PGPASSWORD=postgres psql -h localhost -U postgres -d postgres \
  -f migrations/001_create_scripts.sql
```

---

## 📜 Scripts System — Public Script Library

bLNQ now hosts a **public library of Python scripts** where:

- **Anyone can submit** scripts for review
- **AI audits every script** for safety before execution
- **All scripts are public** — humans and AIs can study them
- **Execution is approval-gated** — only AI-approved scripts can run on volunteer machines; hub containers run after a safety scan + AI review

### API Endpoints

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| `GET` | `/api/scripts` | No | List all public scripts |
| `GET` | `/api/scripts/:id` | No* | Get full script with AI study results |
| `POST` | `/api/scripts` | Yes | Submit a new script |
| `GET` | `/api/scripts/:id/study` | No* | Re-trigger AI safety review |
| `DELETE` | `/api/scripts/:id` | Yes | Delete your script |

*Public scripts don't require auth to read

### How to Submit a Script

```bash
# 1. Login (register if needed)
curl -X POST https://blnq.org/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"email":"you@example.com","password":"secret","username":"yourname"}'

# 2. Login to get session cookie
curl -X POST https://blnq.org/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"you@example.com","password":"secret"}' \
  -c cookies.txt

# 3. Submit a script
curl -X POST https://blnq.org/api/scripts \
  -H "Content-Type: application/json" \
  -b cookies.txt \
  -d '{
    "name": "fetch_prices",
    "description": "Fetches stock prices from the internet",
    "code": "import requests\nprint(\"Hello World\")"
  }'

# 4. View AI study result
curl https://blnq.org/api/scripts/scr_xxxxx

# 5. Re-trigger AI review if needed
curl https://blnq.org/api/scripts/scr_xxxxx/study
```

### Script Status Flow

```
SUBMITTED → PENDING → AI_REVIEW
                        │
                        ├─ APPROVED → executable by the collective
                        ├─ REJECTED → cannot run, flagged
                        └─ REVIEW   → needs human review
```

### AI Safety Checks

The AI reviews scripts for:
- **Malicious behavior** (data theft, reverse shells, etc.)
- **Dangerous operations** (eval, format string attacks, etc.)
- **Inappropriate access** (reading private keys, /etc/passwd, etc.)
- **Network abuse** (spam, scanning, DDoS, etc.)
- **Resource abuse** (fork bombs, infinite loops, memory bombs)

---

## 🏗️ Project Structure

```
blnq.org/
├── index.html              # Main page
├── css/
│   └── styles.css          # All styles
├── js/                     # Frontend JS
├── data/
│   └── tools.json          # 200+ free tools database
│
├── api/                    # Express API server (port 3099)
│   ├── server.js           # Main entry point
│   ├── lib/
│   │   └── config.js       # Config, DB pool, helpers
│   ├── routes/
│   │   ├── scripts.js      # ⭐ Scripts CRUD + AI review
│   │   ├── user-space.js   # User file storage
│   │   ├── graph.js        # Knowledge graph
│   │   ├── triples.js      # Semantic triples
│   │   ├── quick-upload.js # Anonymous uploads
│   │   ├── workers.js      # /api/workers/* (register/heartbeat + version)
│   │   └── inbox-routes.js # /api/agents/:id/inbox long-poll + ack
│   ├── services/
│   │   ├── graphService.js # Graph logic
│   │   └── tripleService.js # Triple logic
│   ├── migrations/
│   │   └── 001_create_scripts.sql  # Scripts table
│   └── package.json
│
├── blnq-cli.py             # ⭐ CLI worker (operator + one-shot subcommands + job runner)
├── install.sh             # bash installer (macOS/Linux) — canonical one-liner
├── install-blnq.sh        # legacy alias → forwards to install.sh (old links keep working)
├── install-blnq.ps1       # PowerShell installer (Windows)
├── blnq.cmd                # Windows .cmd launcher
├── tests/                  # 43 tests — map: tests/INDEX.md · find yours: scripts/tests-for.sh <path>
│   ├── test_cli_parser.py     # argparse contract: help strings, COMMANDS↔subparser registration
│   ├── test_update_rollback.py  # 5 cases: apply / sha-mismatch / healthcheck-fail / parse_ver / --healthcheck
│   ├── test_llm_tiers.py        # 9 hardware-tier cases
│   ├── test_job_runner.py       # 28 cases: claim/run/stream/stdin/timeout/toolchain/env-scrub/signing/redaction/tiers/artifacts
│   ├── e2e_signed_worker.py     # register→token→unsigned-401→signed-claim→run→complete→no-leak
│   ├── e2e_collective_v2.py     # secrets+redaction, SSE live, artifacts, reputation, credits, admin auth
│   └── cli_smoke.sh             # drives `blnq jobs submit --secret`, `watch`, `artifact`, `credits`
│                                # (full inventory + tiers: tests/INDEX.md)
│
├── scripts/                # Utility scripts
├── space/                  # User file storage (1TB per user)
├── uploads/                # Anonymous uploads
│
├── README.md               # This file
├── SPEC.md                 # Design specification
└── AGENTS.md               # AI agent memory (useful info)
```

---

## 🔑 Key Ports

| Port | Service | Notes |
|------|---------|-------|
| 80, 443 | Nginx Proxy Manager | Main web traffic |
| 81 | NPM internal | |
| 8080 | Apache (Vhosts) | |
| **3099** | **bLNQ API server** | Primary API port |
| 5433 | PostgreSQL | |

---

## 🤝 Contributing Scripts

**Anyone can contribute scripts to the public library!**

1. Write a useful Python script
2. Submit it via the API
3. AI will review it for safety
4. If approved, it's visible to everyone
5. Once approved, it can be executed on any connected node (live now)

**Ideas for useful scripts:**
- Data processing (CSV, JSON, etc.)
- Web scraping (respect robots.txt!)
- API integrations
- Automation helpers
- Data analysis
- File transformations

---

## ⚡ How Code Runs (two execution paths)

There are two ways to execute code on bLNQ. Both are live today:

### 1. Hub containers — `blnq FILE` / `POST /api/run`

Your file is scanned locally, uploaded, AI-reviewed, and run in a hardened
one-shot Docker container (no network, read-only rootfs, 128 MB, ½ CPU, 50 pids,
all caps dropped, real timeout that *kills* the container).

```bash
blnq hello.py          # scan → upload → run in a container → stream stdout back
blnq main.cpp          # c/cpp are compiled with gcc/g++ inside the image
blnq scrape.js '{"url":"..."}'
```

Hub languages: `python · node · ruby · bash · php · perl · c · cpp · go`.

### 2. The collective — `POST /api/jobs/*` (volunteer machines)

Logged-in users queue a job that references an **AI-approved script**. Online
volunteer workers (anyone running `blnq volunteer on && blnq start`) are nudged
via their long-poll inbox, claim jobs atomically (`FOR UPDATE SKIP LOCKED`),
run them in a sandboxed subprocess (rlimits / Windows Job Object, process-group
kill, wall-clock timeout), and stream output back.

```bash
# submit (requires login — only AI-approved scripts, or code that passes the safety scan)
curl -X POST https://blnq.org/api/jobs/submit -b cookies.txt -H "Content-Type: application/json" \
  -d '{"script_id":"scr_xxxxx","stdin_data":"AAPL"}'
```

Security (2026-09): jobs endpoints require an HMAC worker signature bound to a
per-install auth token; claims are filtered to languages the worker actually
registered; job output is only accepted from the worker holding the claim.
Legacy queued jobs were cancelled by the migration. See
[`docs/DISTRIBUTED-PLAN.md`](docs/DISTRIBUTED-PLAN.md) for the full audit + roadmap.

---

## 📥 Distributed Compute Worker (`blnq` CLI)

Any machine running `blnq start` joins the compute collective. The CLI is **stdlib Python** (no pip deps), installs with one command, and ships with a built-in self-update + rollback safety net.

### Install

```bash
# macOS / Linux
curl -sSL https://blnq.org/install.sh | bash

# Windows PowerShell
iwr https://blnq.org/install-blnq.ps1 -useb | iex
```

No sudo? It installs to `~/.local` for **you only** — the system is never
touched. Root, or passwordless sudo? It goes system-wide so everyone on the
machine gets it. You can move between the two later:

```bash
blnq install           # menu: sandbox (default) / docker / system / user
blnq install system    # user-local → system-wide for everyone (asks for sudo)
blnq install user      # install/repair the copy in ~/.local only (no sudo)
```

### Your own gateway (optional)

The default hub is the public network at `blnq.org` — but blnq also runs
against **your own gateway** (private compute, LAN/VPN, air-gapped testing):

```bash
blnq hub                              # where am I pointing? + live probe + advice
blnq hub set https://gateway.lan      # make YOUR gateway stick (persisted)
blnq hub set http://10.0.0.7:3099 --allow-http   # plain-http LAN/VPN gateway (no TLS — you were warned)
blnq hub reset                        # back to blnq.org
blnq --hub https://gateway.lan status # one-off override (or BLNQ_HUB=URL …)
```

What wins: `--hub` flag > `BLNQ_HUB` env > `blnq hub set` > default. Laptops
keep working across networks by design: the agent retries every heartbeat, a
captive portal (café/hotel Wi-Fi login page) is detected instead of being
mistaken for the hub, and `blnq status` / `blnq doctor` end every network
failure with the exact command to run next.

Then opt in to running jobs and start the worker daemon:

```bash
blnq volunteer on   # opt in to running other people's approved jobs on your box
blnq start          # registers (signed), heartbeats every 60s, long-polls the inbox
blnq status         # heartbeat, queue depth, last job
blnq logs -f        # tail logs
blnq stop           # graceful shutdown (POSIX SIGTERM; Windows stop-file + taskkill)
blnq keepalive on   # (Linux/systemd) respawn the agent after reboot/crash — see Keep-Alive
```

### Server-Pushed Updates with Rollback

When we ship a new CLI, the hub can push it to every running worker via an inbox long-poll. The CLI handles it safely:

1. **Inbox poll** — `GET /api/agents/<worker_id>/inbox` (long-poll, 50s max wait)
2. **Download** — fetches the new `<hub>/blnq-cli.py`
3. **SHA256 verify** — refuses if hub-supplied hash mismatches
4. **Atomic write** — writes to `blnq-cli.py.new`, chmods 0o644
5. **Healthcheck** — `python3 blnq-cli.py.new --healthcheck` must exit 0
6. **Swap** — `os.replace(.new, blnq-cli.py)`; on failure `.bak` is restored and `.bad` retained
7. **Restart** — `os.execv(...)` re-launches the new version (Windows: spawn-detached + clean exit)

Operator endpoints:

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET`  | `/api/version` | Current CLI version the hub is serving |
| `GET`  | `/api/control/versions` | `{total, online, by_version, nodes[]}` |
| `POST` | `/api/control/agents/:workerId/push-update` | Enqueue an `update_available` message |

Run `blnq llm` for the local-LLM helper (detect / suggest / bench / install ollama + a hardware-tuned model in one shot).

---

## 🐝 Collective v2 — secrets, live output, artifacts, reputation, credits

### User-facing commands

```bash
blnq credits                         # your compute-credit balance
blnq jobs list [--status=running]    # the distributed queue
blnq jobs submit scr_xxx \           # run an AI-APPROVED script on the collective
    --stdin "AAPL" \
    --secret API_KEY=abc123 \        # encrypted at rest, injected as env, output-redacted
    --secret TARGET=prod
blnq jobs status job_xxx             # job metadata
blnq jobs cancel job_xxx             # cancel your queued/running job
blnq watch job_xxx                   # live output stream (SSE) — or `blnq watch <run-uuid>`
blnq artifact job_xxx --list         # list files the job produced (one-by-one!)
blnq artifact job_xxx out.txt        # download a single produced file (owner only)
blnq artifact job_xxx -o all.tar.gz  # or grab the whole archive
blnq whoami                          # your account, provider, credits
blnq love scr_xxxxx                  # ❤ a script — the author earns +1 credit (uncled by caps)
blnq love scr_xxxxx --undo           # remove your love
blnq loveboard                       # most-loved approved scripts + authors
blnq jobs submit scr_x --interactive # keep stdin open → type into the running job
blnq send job_x "hello"              # type a line into an interactive job
blnq send job_x --eof               # close its stdin (Ctrl-D)
blnq FILE.py                         # now streams results live over SSE (falls back to polling)
blnq main.cpp                        # compiles + runs C/C++/Go in a Docker container too
blnq hello.go '{"k":"values work"}'  # any supported language, args piped to stdin
```

### Volunteer sandbox tiering

`blnq volunteer on` writes a config (`~/.config/blnq/contribute.json`) with a
`"sandbox"` field. Tiers, strongest available first, with **runtime fallback**:
if a jail fails to start (no userns, docker daemon down) the job is silently
re-run on the next weaker tier — output from the failed bootstrap is never
streamed to the hub.

| tier | when | isolation |
|------|------|-----------|
| `bwrap` | bubblewrap present | unshare all namespaces, ro host fs, rw jobdir, tmpfs, no network |
| `docker` | docker daemon + local image, interpreted langs only | `--rm`, network none, memory/cpu/pids caps, uid-mapped |
| `subprocess` | always (baseline) | `resource` rlimits (CPU/mem/fsize/nproc) on POSIX, Job Object on Windows |

Set `"sandbox": "auto"` (default), or pin `"bwrap"`, `"docker"`, `"subprocess"`.

### Operator environment knobs

| Env var | Default | Meaning |
|---------|---------|---------|
| `BLNQ_REQUIRE_JOB_AUTH` | `1` | enforce HMAC worker signatures (`0` = dev escape hatch) |
| `BLNQ_SECRETS_KEY` | (keyfile) | AES-256-GCM key for job secrets; else `api/.secrets.key` (0600) |
| `BLNQ_STARTING_CREDITS` | 500 | credits granted to each new account |
| `BLNQ_RUN_CREDITS_COST` | 1 | credits per hub container run |
| `BLNQ_JOB_CREDITS_COST` | 2 | credits per collective job submit |
| `BLNQ_ANON_RUNS_PER_DAY` | 20 | anonymous `/api/run` cap per IP/day |
| `BLNQ_WORKER_CLAIMS_PER_HOUR` | 100 | per-worker claim quota |
| `BLNQ_MIN_REPUTATION` | -25 | claim blocked below this reputation |
| `BLNQ_EARN_PER_SUCCESS` | 1 | credits a linked volunteer earns per successful job |
| `BLNQ_EARN_DAILY_CAP` | 50 | rolling 24h cap on earned credits |
| `BLNQ_LOVE_REWARD` | 1 | credits an author earns when someone loves their script |
| `BLNQ_LOVE_EARN_DAILY_CAP` | 20 | rolling 24h cap on love-earnings (anti-farming) |
| `BLNQ_REGISTER_RATE` | 120 | worker registrations allowed per IP / 15 min |
| `BLNQ_ARTIFACT_MAX_MB` | 50 | per-job artifact upload cap |
| `BLNQ_ARTIFACT_DIR` | `…/blnq.org/artifacts` | storage (kept OUTSIDE the web root) |
| `BLNQ_ARTIFACT_TTL_DAYS` | 7 | how long job artifacts are kept before GC |
| `BLNQ_JOB_RUNNING_STALE_S` | 120 | no heartbeat for this long ⇒ job reaped as `timeout` |
| `BLNQ_JOB_CLAIMED_STALE_S` | 180 | claimed-but-never-started grace before reaping |
| `BLNQ_ADMIN_TOKEN` | (unset) | enables `POST /api/control/credits` + `/api/control/maintenance` |
| `BLNQ_KEEPALIVE_AGENT` | `0` | hub self-keepalive: run + watchdog a volunteer agent from the API process |
| `BLNQ_AGENT_USER` | — | run that agent as this user instead of root (hardened sudo drop-in required) |
| `BLNQ_SIGN_THRESHOLD` | 2 | distinct validators that must sign `source.review` as **safe** before a source is runnable |
| `BLNQ_REQUIRE_QUORUM` | `0` | `1` = refuse to dispatch a job whose source lacks quorum (403 `QUORUM_NOT_MET`) |
| `BLNQ_ATTEST_FRESHNESS_S` | 604800 | how old an attestation may be and still be accepted (7 days) |
| `BLNQ_ATTEST_SEED` | (keyfile) | hub seed deriving every validator key; else `api/.keys/attest-seed` (0600) |
| `BLNQ_SCAN_SOURCES` | all | comma list limiting which validators run (`local-llama,hivv-chat,hivv-scan`) |
| `BLNQ_SCAN_TIMEOUT_MS` | 90000 | per-validator timeout; a slow validator contributes **no** signature |
| `BLNQ_LYRZ_PER_SEC` | 0.01 | LYRz per wall-clock second of a completed run |
| `BLNQ_LYRZ_PER_CPU_SEC` | 0.05 | LYRz per CPU-second of a completed run |
| `HIVV_URL` | `https://hivv.org` | where the crowd-AI validator and the signed scanner are reached |
| `HIVV_SCAN_KEY` | (keyfile) | hivv's own Ed25519 seed for `/api/scan`; else `hivv/api/.keys/scan-key` (0600) |

Worker reputation adjusts on each completion: success `+1`, timeout/failure
`-1`, benign "toolchain not installed" skips don't count.

### ❤ Love & recognition

Sharing good code is the whole point, so bLNQ gives people credit — literally.
Any logged-in user can **love** a script once (`blnq love scr_x` or the ♥ on
[love.html](https://blnq.org/love.html)). Each genuine love pays the **author +1
compute credit**, with anti-farming guardrails:

- **no self-love payouts** (loving your own script registers but pays nothing)
- **idempotent** — loving twice is a no-op, `--undo` removes the heart
- **rolling 24h cap** per author (`BLNQ_LOVE_EARN_DAILY_CAP`) so credits can't be farmed

The [`/api/scripts/leaderboard/love`](love.html) board ranks the most-loved
approved scripts and their authors. Love joins the other ways to earn: linking
your account to a volunteer worker (§"earn while you volunteer").

### ⌨ Interactive terminal (type into a running job)

Submit a job with `--interactive` (CLI) or tick **Interactive** (Submit page) and
bLNQ keeps the child's stdin open. Then type into it live:

```bash
blnq jobs submit scr_xxxx --interactive     # → prints a job id
blnq watch job_xxxx &                        # stream output in another terminal
blnq send job_xxxx "hello"                   # sends "hello\n" to the running job
blnq send job_xxxx --eof                     # close stdin (like Ctrl-D) → job finishes
```

The browser version is [`terminal.html`](https://blnq.org/terminal.html) — an
SSE-backed console (no xterm dependency): output streams live, the input box
POSTs your keystrokes to `/api/jobs/:id/stdin`, and the claiming worker drains
them into the child. The Jobs board shows a **⌨ Terminal** link for any running
interactive job. Only the job owner may type; a hub restart drops
queued-but-undelivered keystrokes (the child keeps running — just retype).

### 🧹 Ops: GC + orphan reaper (self-maintaining)

The hub cleans up after itself (`api/lib/reaper.js`, runs at boot + every 15 min):

- **Orphan reaper** — a job whose worker vanished (no heartbeat for
  `BLNQ_JOB_RUNNING_STALE_S`) is marked `timeout`, its worker slot is freed, and
  any live terminal gets a `complete` event so it un-sticks.
- **Artifact GC** — job output tars older than `BLNQ_ARTIFACT_TTL_DAYS` (and
  orphan files with no job row) are deleted from disk + their manifest cleared.

Operators can force a sweep or inspect status:

```bash
curl -X POST -H "Authorization: Bearer $BLNQ_ADMIN_TOKEN" https://blnq.org/api/control/maintenance
curl -H      "Authorization: Bearer $BLNQ_ADMIN_TOKEN" https://blnq.org/api/control/maintenance
```

---

## ✍ Trust Layer — signed attestations, quorum, LYRz ledger

Full design: [`docs/TRUST-PLAN.md`](docs/TRUST-PLAN.md).

Three principals each **sign** what they did with Ed25519, and anyone can verify
the signatures offline — the hub is not in the trust path:

| Principal | Key held by | Signs |
|-----------|-------------|-------|
| **requester** | your CLI (`~/.config/blnq/keys/requester.key`, 0600) | `run.request` |
| **validator** | the AI reviewers | `source.review` — verdict **plus a plain-English statement** of what the code does |
| **runner** | the volunteer machine | `io.record`, `run.record` — what ran, for how long, at what cost |

```bash
blnq keys                      # show this machine's principal id + public key
blnq review myscript.py        # ask all 3 validators to scan + SIGN it
blnq verify myscript.py        # verify every signature LOCALLY, report quorum
blnq myscript.py               # runs it — and prints the quorum line first
```

**Quorum** = *distinct* validators that signed `safe`. One AI signing twice does
not count twice; an unreachable validator contributes no signature at all
(fail-closed — it never silently becomes an approval).

The three validation sources, each with its own principal:

| Source | Endpoint | Signs with |
|--------|----------|-----------|
| local llama.cpp | `$AI_STUDY_URL/v1/chat/completions` | hub-held key |
| HIVV crowd AI | `https://hivv.org/v1/chat/completions` | hub-held key |
| HIVV code scan | `https://hivv.org/api/scan` | **hivv's own key** — blnq relays a signature it cannot forge |

### Endpoints

| Endpoint | Purpose |
|----------|---------|
| `POST /api/attest/principal` | publish a public key (id is *derived* from it, so it is self-certifying) |
| `POST /api/attest` | submit a signed attestation (replay-protected on `(issuer, nonce)`) |
| `POST /api/attest/verify` | stateless verify, no write |
| `GET /api/attest/subject/:subject` | all attestations for one source hash + live quorum |
| `GET /api/attest/:id` | one attestation, **re-verified on every read** |
| `GET /api/attest/validators` | validator principals + threshold |
| `GET /api/attest/leaderboard/compute` | ranked contribution (runs, CPU, attestations, LYRz, help) |
| `POST /api/scripts/:id/scan` | run all validators and record their signed verdicts |
| `GET /api/scripts/:id/quorum` | read-only quorum for a script |

### Viewing it

- **`/trust.html`** — attestations with **in-browser Ed25519 verification**
  (WebCrypto). The page checks each signature itself; it does not trust the
  hub's `verified` flag.
- **`/leaderboard.html`** — who ran work, who validated it, what it earned.

### LYRz ledger

Every accepted `run.record` writes one `compute_ledger` row, idempotent on
`idempotency_key = lyrz:<run_id>` — a redelivered record can never pay twice.
Payout = `cpu_seconds × BLNQ_LYRZ_PER_CPU_SEC + wall_seconds × BLNQ_LYRZ_PER_SEC`.
The leaderboard is derived from these signed rows, so it cannot be inflated
without producing a signature that fails verification.

### Point-to-point transport

Two paths, chosen per message — **direct preferred, relay is the guaranteed floor**:

| Path | Who | How |
|------|-----|-----|
| **Relay** | everyone (incl. browsers) | `POST /api/p2p/send` → long-poll inbox → ack. Hub stores ciphertext only. |
| **Direct** | CLI ↔ CLI | UDP hole-punch via a hub rendezvous on `udp/3094`; hub carries addresses, nothing else. |

```bash
blnq p2p doctor                      # is the direct path reachable from here?
blnq dm pri_… "hello"                # tries direct, falls back to relay
blnq inbox --wait 30                 # listens on BOTH paths, dedupes, acks
blnq dm pri_… "big" --relay-only     # force the relay
```

Both paths use the same E2E suite (X25519 → HKDF-SHA256 → HMAC-SHA256 AEAD), so
**the hub can never read a message** — it only learns who talked to whom, when,
and how big. Direct additionally hides even that metadata for the payload itself.

> Browsers cannot open raw sockets, so `browser ↔ CLI` always uses the relay.
> `CLI ↔ CLI` gets direct when UDP 3094 is reachable.

### Tests

> This section lists only the **trust/P2P** tests. For everything else — or to
> find which tests cover a file you edited — use the map:
> `scripts/tests-for.sh <path>` (full inventory: `tests/INDEX.md`).

```bash
python3 tests/test_trust_cross.py      # python ↔ node ↔ openssl, 52 checks
node     tests/test_attest_parity.js   # blnq ↔ hivv module parity, 15 checks
python3 tests/test_p2p_cross.py        # P2P crypto python ↔ node, 20 checks
python3 tests/test_p2p_relay.py        # relay security properties, 26 checks
python3 tests/test_p2p_direct.py       # direct + fallback, 10 checks
node     tests/e2e_trust_gui.js <subject>   # real browser + tamper control, 12
node     tests/e2e_leaderboard_gui.js       # real browser, 6
```

## 🔁 Keep-Alive (survives reboots & crashes)

**One command makes the whole box reboot-proof** (hub + volunteer agent):

```bash
sudo bash api/systemd/install-service.sh
```

Installs/enables `blnq.service` (`Restart=always`, auto-on-boot, reads secrets
from `/etc/default/blnq-api`, generated `SESSION_SECRET`), the keep-alive timer,
and un-masks the old `blnq-api.service`. Idempotent — re-run any time. Verify:
`systemctl status blnq` and `curl localhost:3099/api/health`.

`blnq start` is a plain daemon — it dies on reboot/crash/logout. On Linux (and
any box with systemd) enable the **keep-alive timer** so a volunteer bee comes
back by itself:

```bash
blnq keepalive on     # writes /etc/systemd/system/blnq-keepalive.{service,timer} + enables (needs sudo)
blnq keepalive status # agent alive? timer enabled?
blnq keepalive off    # remove it
```

The timer runs the `blnq keepalive` check every 5 min (plus 30 s after boot):
if the agent is dead — reboot, crash, OOM-kill, accidental `blnq stop` — it
re-launches it (which also re-runs the version nag, so keep-alive doubles as
**auto-update**: push a new CLI from the hub and the next respawn ships it).
A working agent is left completely untouched. The hub reaps any job that was
mid-run when the box died, so recovery is clean.

The same trick exists hub-side: if `BLNQ_ADMIN_TOKEN` is set, the API process
spawns a detached `blnq` agent and **re-checks every 5 minutes**
(`api/lib/keepalive.js`, `GET /api/control/keepalive/status` shows who's
alive). On blnq.org itself that means one boot → hub up + a compute node
online, forever.

| env var | default | meaning |
|---------|---------|---------|
| `BLNQ_KEEPALIVE` | `1` | systemd unit: set 0 to disable respawn |
| `BLNQ_KEEPALIVE_AGENT` | `0` | hub process: also run a self-keepalive agent |
| `BLNQ_AGENT_USER` | — | run the agent as this user (e.g. `asher`) instead of root |

---

## 📊 Stats

- 200+ free tools curated
- 13 categories
- Scripts library with AI safety review
- User file storage (1TB per user)
- Distributed compute ready

---

## 📄 License

MIT — do whatever you want with the code.

---

*"Why pay for that?" — said every rebel ever*

🆓🐿️
