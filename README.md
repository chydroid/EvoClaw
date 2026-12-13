[English](README.md) | [中文](README.zh-CN.md)

---

<p align="center">
  <img src="https://github.com/chydroid/EvoClaw/raw/main/assets/images/evoclaw-400-100.png" alt="EvoClaw" width="420">
</p>

<h1 align="center">🧬 EvoClaw</h1>

<p align="center">
  <strong>A self-hosted, self-evolving agent platform that finishes the job — and checks the receipts.</strong><br>
  <sub>One TypeScript monorepo: agent loop, tools, memory, skills, channels, Web UI, CLI and an evolution engine. Prompt-cache aware by design; completion verified by contract, not by the model's word.</sub>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat-square" alt="Node.js" />
  <img src="https://img.shields.io/badge/pnpm-10.33.2-blue?style=flat-square" alt="pnpm" />
  <img src="https://img.shields.io/badge/typescript-5.x-3178c6?style=flat-square" alt="TypeScript" />
  <img src="https://img.shields.io/badge/version-0.93.1-orange?style=flat-square" alt="Version" />
  <img src="https://img.shields.io/badge/tests-9171%2B-brightgreen?style=flat-square" alt="Tests" />
  <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="License" />
</p>

---

## Why EvoClaw?

EvoClaw is a **young** project. It does not have the community or plugin catalog of
[OpenClaw](https://github.com/openclaw/openclaw) or [Hermes Agent](https://github.com/NousResearch/hermes-agent),
and we would rather say so than pretend otherwise. What it offers is a specific set of
engineering choices, useful if they match how you work:

| Dimension | EvoClaw | Mature assistants (OpenClaw / Hermes) | Typical agent SDK |
|---|---|---|---|
| **Delivery contract** | Required artifacts in the task text (byte counts, assertion counts, frozen fixtures) are checked deterministically before a turn is called done; receipts are reconciled against actual tool results | Verification gates exist in mature agents too, but are usually expressed as generic stop/verify hooks | You build the verifier yourself |
| **Prompt-cache discipline** | Append-only history; nudges and reminders are transient; stable cache breakpoints, tail/frozen prelude and tool-chain stickiness; tools payload kept small through action-multiplexed tools | Also valued by mature agents, with their own strategies | Usually left to the integrator |
| **Computer use** | One `computer_use` tool with a cross-platform capability matrix, doctor diagnostics, deterministic guardrails and a screenshot-verification ladder — native Windows/macOS/Linux backends, optional robotjs/nut.js | Desktop control exists but is often platform-specific and thinly diagnosed | Rarely included |
| **Self-evolution** | Built-in evolution engine, learning journal, skill ledger with rollback — the assistant can improve its own skills | Mostly configured through profiles, skills and external tooling | Out of scope |
| **Access surface** | Web UI (installable PWA), line-based streaming CLI TUI, MCP bridge, REST/WebSocket, 11 chat channels | Broad channel and plugin ecosystems; desktop/terminal clients vary | Usually one API |
| **Deployment** | Single self-hosted Node.js service, local state under `data/`, no hosted control plane; same launcher on Windows/macOS/Linux | Often larger stacks or cloud-connected services | Library you embed |
| **Community** | Early-stage, small, easy to influence | Large communities, abundant docs and plugins | Varies |

**Pick something else** when you need a production multi-tenant SaaS, commercial support,
the largest plugin marketplace, or a Python-first ecosystem. EvoClaw is for people who want
to read and change the whole agent, run it locally, and care about what "done" actually means.

Two deliberate non-goals: no Electron desktop app (the Web UI is installable as a PWA), and
no full-screen terminal UI (the CLI TUI is line-based, dependency-free and coexists with the
existing REPL). Less infrastructure, more inspectable behavior.

## What it is

EvoClaw runs an agent loop against any OpenAI-compatible LLM, gives it a toolbelt
(file, shell, browser, web, documents, media, memory, scheduler), and connects it to
chat channels, a REST/WebSocket gateway, an MCP bridge and a React Web UI.

Two design decisions shape the rest of the codebase:

- **Prompt cache is sacred.** Conversation history is append-only. Nudges, warnings
  and reminders are injected as *transient* messages that never enter history, so the
  cached prefix survives turn boundaries.
- **Completion is verified, not asserted.** Required artifacts named in the task text
  (including `≥300 bytes`, `at least 8 assertions`, `frozen fixture — do not modify`)
  are checked deterministically at the end of the turn. A model saying "done" is not
  evidence. Long work checkpoints and continues in the background instead of hanging
  the HTTP request.

## Quick start (safe local setup)

### Prerequisites

- **Node.js** >= 20 — CI runs Node 22 and 24; Node 24 is recommended
- **pnpm or npm** — either one is enough. `setup.sh` / `setup.ps1` detect pnpm
  (direct → `corepack pnpm` → `npm install -g pnpm@10`) and bootstrap it if needed.
  The repo uses pnpm's `workspace:*` protocol, so npm alone cannot install the
  workspace; the scripts handle that for you.

### 1. Install (one command)

macOS / Linux / WSL / Git Bash:

```bash
git clone https://github.com/chydroid/EvoClaw.git
cd EvoClaw
./setup.sh                # deps + .env (random token/secret) + build
```

Windows PowerShell:

```powershell
git clone https://github.com/chydroid/EvoClaw.git
cd EvoClaw
.\setup.ps1               # same steps, PowerShell edition
```

Both scripts are idempotent and **never overwrite an existing `.env`**. They
generate two independent random values and write a safe first-run `.env`:

```dotenv
EvoClaw_HOST=127.0.0.1          # loopback only — safest for a first run
EvoClaw_PORT=27788              # note the mixed case; EVOCLAW_PORT is NOT read
WEB_UI_TOKEN=<random-value>     # generated by setup
JWT_SECRET=<random-value>       # generated by setup
```

> Leave `WEB_UI_TOKEN` empty only on a trusted machine: most `/api/*` routes then
> require no token. `JWT_SECRET` must be >= 16 chars; keep `.env` out of git.
> Want to do it manually? See `.env.example`, or run `./setup.sh --check` for an
> environment check without changing anything.

### 2. Start and log in

```bash
./evoclaw.sh start        # macOS / Linux / WSL / Git Bash — background + health check
```

```powershell
.\evoclaw.ps1 start       # Windows — same behaviour
```

Open **http://127.0.0.1:27788** (or the `EvoClaw_PORT` from your `.env`), paste the
`WEB_UI_TOKEN` value from `.env` into the login box and press Enter. The UI stores
it in a cookie (`web_ui_token`, 24 h). For API calls, send the same value as
`Cookie: web_ui_token=<token>`; the CLI reads `WEB_UI_TOKEN` from the environment
or `.env` automatically.

Everyday operations (both platforms, identical verbs):

| Action | Bash | PowerShell |
|---|---|---|
| Start | `./evoclaw.sh start` | `.\evoclaw.ps1 start` |
| Stop | `./evoclaw.sh stop` | `.\evoclaw.ps1 stop` |
| Restart | `./evoclaw.sh restart` | `.\evoclaw.ps1 restart` |
| Status / health | `./evoclaw.sh status` | `.\evoclaw.ps1 status` |
| Terminal TUI | `./evoclaw.sh tui` | `.\evoclaw.ps1 tui` |
| CLI command | `./evoclaw.sh cli --help` | `.\evoclaw.ps1 cli --help` |
| Follow logs | `./evoclaw.sh logs` | `.\evoclaw.ps1 logs` |
| Update (pull + rebuild) | `./evoclaw.sh update` | `.\evoclaw.ps1 update` |
| Remove (stop + clean data/deps) | `./evoclaw.sh remove` | `.\evoclaw.ps1 remove` |

`remove` stops the server and deletes `node_modules`, `dist/` and `data/` but keeps
your source and `.env` — delete the whole directory yourself for a full uninstall.

> Under the hood `start`/`cli` go through `scripts/launch.mjs`, so `pnpm start` /
> `pnpm cli tui` still work too. The scripts just add discovery, background
> process management and a port-based health check.

### 4. Configure a model

In the Web UI → **LLM** tab: enable a provider, paste its **API key**, pick a **model**,
click **Save All**. Any OpenAI-compatible endpoint works — set **Base URL** and model
name. For a local model, run [Ollama](https://ollama.com) and use
`http://localhost:11434/v1`.

### 5. Try a task with an explicit contract

Send the chat:

```text
Create data/workspace/summary.md with three sections (Overview / Findings / Next steps).
It must be at least 300 bytes. Do not modify any other file. If you cannot do it, say so.
```

The finalizer checks the named artifact and its threshold before reporting completion.
If a step fails, the reply says what changed, what was verified and what is left — not
just "done".

### Verify the install

```bash
pnpm build       # must run first — packages reference each other's built output
pnpm typecheck   # tsc --noEmit across all packages
pnpm test        # vitest via scripts/vitest-runner.mjs
```

## Authentication and safe use

### How authentication works

Beyond `/health`, `/api/health`, `/api/status`, `/api/bootstrap`, the public skill
catalog, login endpoints and static UI assets, gateway routes require authentication.
Two mechanisms are accepted:

| Mechanism | How to use it |
|---|---|
| Web UI token | Set `WEB_UI_TOKEN` in `.env`, paste it into the Web UI login box, or call `http://127.0.0.1:27788/?token=<token>` once (the server sets an httpOnly cookie). API clients send `Cookie: web_ui_token=<token>` or `Authorization: Bearer <JWT>`. |
| JWT | `POST /api/auth/login {username,password}` returns a 24 h JWT; send it as `Authorization: Bearer <token>`. |

**Current limitation — read before exposing the service:** `/api/auth/login` and
`/api/auth/register` only validate the *shape* of the credentials; they do not verify a
password against a stored account. Treat the JWT route as a development convenience,
**not** as a production identity boundary. For real deployments set `WEB_UI_TOKEN` and
put the service behind an authenticating TLS reverse proxy; do not publish it directly
to the internet.

### Safe-first checklist

| # | Practice | Why |
|---|---|---|
| 1 | Bind `EvoClaw_HOST=127.0.0.1` for local use; use a reverse proxy for remote access | The agent can run shell commands and write files; it must not be an open endpoint |
| 2 | Generate fresh `JWT_SECRET` and `WEB_UI_TOKEN`; never reuse the `.env.example` values | Placeholder secrets and default `admin`/`admin` credentials are public knowledge |
| 3 | Set `NODE_ENV=production` **only with HTTPS** | It makes cookies `Secure` and hides error details; over plain HTTP, Secure cookies are not sent |
| 4 | Keep API keys in `.env` or the UI key store; never paste them into a chat | Chat text enters model context and session history |
| 5 | Use the Web UI security settings to require approval for shell / destructive tools | `general` security blocks multi-line shell commands (`newline_injection`) by design; write a script with `file_write`, then execute it |
| 6 | Install skills from sources you trust; marketplace scanning reduces risk but is not a guarantee | Skill install scripts are executable code |
| 7 | Over the MCP bridge, `shell_exec`, `execute_code`, `file_write`, `file_delete` and `video` are blocked on purpose | Use the Web UI or CLI agent path when you need them |
| 8 | Leave `EVOCLAW_AUTO_COMMIT` unset | Auto-commit is off by default; enabling it is unsafe in shared repositories |
| 9 | In Docker, publish to loopback: `-p 127.0.0.1:27788:27788`, and mount a private `data/` volume | `-p 27788:27788` binds all interfaces |
| 10 | Report vulnerabilities privately per [SECURITY.md](SECURITY.md) | Do not file public issues for exploitable bugs |

## Core capabilities

| Area | What you get |
|---|---|
| Conversation | Multi-provider, streaming, context compaction, MoA (mixture-of-agents) committee, model failover with credential-pool rotation |
| Task execution | Durable background tasks that survive restarts, checkpoints, budget-aware wrap-up, loop/duplicate-call detection, delegation to sub-agents |
| Delivery verification | Required-artifact contract from the task text, byte-size and assertion-count thresholds, frozen-input snapshot → archive → restore, receipt↔claim reconciliation, honest end-of-turn footer |
| Completion reports | Every multi-step turn ends with what changed / what's verified / what's left, built from the real execution record — a bare "task completed" label is never enough |
| Computer use | Native backends for Windows / macOS / Linux, plus optional robotjs and nut.js; unified key whitelist/blacklist, X11 keysym mapping, SendKeys escaping, display-kind detection (X11/Wayland), screenshot-verification ladder and REST/tool parity |
| Skills | 11 bundled + 26 optional skills, marketplace install/search, security scanning, SkillCurator lifecycle with content-addressed ledger and rollback |
| Tools | 60 core tools, most action-multiplexed; optional Playwright/browser, Office docs, media (TTS/STT/image/video), computer use, tool search |
| Channels | WeChat, Weibo, Feishu, DingTalk, QQ, Telegram, WhatsApp, Discord, Slack, Matrix, plus REST, WebSocket, MCP, A2A and ACP/IDE |
| Memory | L0–L3 layered memory, short/long-term stores, FTS5 full-text (CJK-aware), vector/semantic retrieval, RAG pipeline, user modeling |
| Evolution | Experience distillation, reinforcement feedback, genetic search, A/B testing, skill auto-generation with sandboxed evaluation |
| Security | Command approval and allowlists, path/SSRF protection, secret redaction, audit trail, startup security audit, MCP tool-poisoning scanner, OSV supply-chain check |
| Operations | Process supervisor, shutdown forensics, queue drain control, rotating log appender, Prometheus `/metrics`, OTLP tracing export |

## Architecture

```
Browser / CLI / Channels / IDE (MCP) / A2A
                 │
        Gateway layer  (Express + WS + MCP + channel adapters)
                 │
             EventBus  (decoupled pub/sub)
                 │
   ┌─────────────┼──────────────┬─────────────┐
 Agent          Memory        Evolution     Security
 (orchestrator, (L0–L3, RAG,  (distill,      (governor,
  executor,      FTS5, vector)  genetic,      audit, RBAC,
  DAG, MoA)                     A/B)          policy)
   └─────────────┴──────────────┴─────────────┘
                 │
        Infrastructure (queue, process mgr, FS, logger, browser)
```

Key patterns: `ServiceRegistry` for IoC/DI, an actor system for concurrency,
DAG-based task decomposition, and a deterministic verification layer that sits
between the model's last message and the user.

### Packages

| Package | Responsibility |
|---|---|
| `packages/core` | Types, `ServiceRegistry`, `EventBus`, `ConfigManager`, plugin manager, feature flags |
| `packages/agent` | Task orchestration, agent/model executor, sessions, context engine, compaction, delegate engine, DAG/MoA |
| `packages/gateway` | Gateway server, channel manager and adapters, protocol handling, MCP, auth, streaming |
| `packages/skills` | Skill manager, marketplace registry, curator, dispatcher, index |
| `packages/memory` | Memory hub, semantic/vector store, FTS5, RAG, memory providers |
| `packages/security` | Security governor, audit center, RBAC, tenant isolation, tool policy, scanners |
| `packages/evolution` | Evolution engine, experience distillation, genetic engine, A/B tests |
| `packages/infrastructure` | Message queue, process manager, filesystem, logger, browser controller, observability |
| `packages/scheduler` | Cron scheduler and schedule manager |
| `packages/reporting` | Report generation |
| `packages/intelligence` | Task classification and skill orchestration |
| `packages/plugin-sdk` | Plugin/tool development SDK |
| `packages/email` | Email client |
| `packages/web-ui` | React 19 + Vite frontend (59 pages, installable PWA) |
| `packages/claude-code-tools` | Claude Code tool integration |

Apps: `apps/server` (entrypoint, port 27788), `apps/cli` (the `evoclaw`/`openclaw` CLI),
`apps/mcp-server` (stdio MCP bridge so IDEs can use EvoClaw's tools).

## Tools

60 tools are registered at startup (the live MCP `tools/list` returns the same count).
Most are **action-multiplexed** — one tool, several behaviours — which keeps the tool
payload small enough to stay cache-friendly:

```text
file_write(action=create|modify|edit)   shell_exec      execute_code
browser_*(navigate|act|screenshot|…)    web_search(action=search|research|browser)
web_fetch   document(action=docx|xlsx|pptx)   memory   todo_list   scheduler
skill_manage|skill_list|skill_view      delegate_task  kanban   verify_project
text_to_speech  audio_to_text  image_generate  video  vision_analyze
```

`computer_use` only appears when a desktop backend (native / nut.js / robotjs) is
available — it is gated by `checkFn`, so a headless server never advertises it.
Native backends stay dependency-free: PowerShell/.NET + `user32` on Windows,
`screencapture` + `cliclick` on macOS, `xdotool` + `scrot` + `wmctrl` on Linux.
The shared core layer enforces one key whitelist/blocklist and caps coordinate
and resource bounds; screenshot verification uses a diagnostic ladder that
distinguishes "no visual change" from "screenshot unavailable". REST endpoints
and the agent tool path share the same validation rules.
Over the MCP bridge, `shell_exec`, `execute_code`, `file_write`, `file_delete` and
`video` are additionally blocked; use the Web UI or CLI agent path for those.

Optional capabilities are gated by their dependency: browser tools need Playwright,
local embeddings need `@huggingface/transformers`, FTS5 needs `better-sqlite3`.
Missing dependencies disable the tool instead of failing the request.

## CLI

53 commands. The examples below are the verified surface (`pnpm cli <command>`):

```bash
# Setup & diagnostics
pnpm cli setup                       # create base config and workspace dirs
pnpm cli onboard                     # guided onboarding
pnpm cli health [--json]             # gateway health
pnpm cli status [--all]              # service and system status
pnpm cli doctor [--fix] [--deep]     # diagnostics and auto-repair

# Agent
pnpm cli agent -m "summarize ./README.md"
pnpm cli chat                        # interactive REPL
pnpm cli sessions                    # list chat sessions

# Models & config
pnpm cli models list [provider]
pnpm cli models set openai/gpt-4o
pnpm cli config list
pnpm cli config get llm
pnpm cli config set llm.defaultProvider openai

# Skills
pnpm cli skills search <query>
pnpm cli skills install <slug>
pnpm cli skills list
pnpm cli skills list-optional        # 26 optional skills
pnpm cli skills install-optional <name>

# MCP (as a client and as a server)
pnpm cli mcp list
pnpm cli mcp external list           # external MCP servers EvoClaw consumes
pnpm cli mcp external add firecrawl '{"type":"stdio","command":"npx","args":["-y","firecrawl-mcp"]}'
pnpm cli mcp oauth login <server>    # OAuth (PKCE / device code)
pnpm cli mcp serve                   # expose EvoClaw tools over stdio to an IDE

# Channels & security
pnpm cli channels list
pnpm cli channels capabilities
pnpm cli security audit
pnpm cli secrets list                # values are always masked
```

Run `pnpm cli --help` for the full list. `--json`, `--profile <name>`, `--dev` and
`--log-level` are global flags.

#### Streaming TUI (`pnpm cli tui`)

`pnpm cli tui` (alias `terminal`) is a line-based streaming chat client: token deltas
appear as they arrive, with a per-turn summary (duration / tokens / context / tools run).
Hermes-aligned conveniences: Tab completion for slash commands, model ids and `@path`
files; persistent input history (credentials excluded); `\` and Ctrl+O line continuation;
Ctrl+S prompt stash/pop; Ctrl+G external `$EDITOR`; Ctrl+L clear screen; Ctrl+K send next
queued message; Shift+Tab shows the auto-execution policy; double-Esc discard; `!cmd`
local shell (sensitive env filtered); queued messages while a turn is in flight; completion
bell. Each turn renders a progress area (status / tool events) and, once the answer begins,
a separate answer block, so status lines never splice into the reply. Reasoning text is
hidden by default; toggle it with `/reasoning on|off`, and `/usage` shows the current round
context. Commands: `/sessions`, `/switch`, `/history [N]`, `/new`, `/cancel`, `/status`,
`/model` (live list/current/switch), `/queue` (list/clear/rm/add), `/stash [clear]`,
`/approvals [list|approve ID|deny ID]`, `/reasoning`, `/usage`, `/tools [query]`, `/agents`,
`/compactions`, `/retry`, `/delete <id>`, `/copy`, `/paste`, `/edit`, `/bell`, `/yolo`
(policy note, configured in the Web UI). Query/control slash commands dispatch immediately
while a turn is busy; only commands that start new reasoning are queued. Ctrl+C cycles
through clear draft → interrupt turn → force exit (second press within 2s). It reuses the
WebUI token (`WEB_UI_TOKEN`) and stops the server-side task first, so an interrupted turn
does not continue in the background.

## REST API

~360 `/api/*` routes. A representative slice:

| Endpoint | Method | Purpose |
|---|---|---|
| `/health`, `/api/health` | GET | Liveness/readiness with per-subsystem detail |
| `/api/auth/login` | POST | Exchange credentials for a JWT (see the limitation above) |
| `/api/chat` | POST | Send a message (soft timeout hands long work to a durable task; auth required) |
| `/api/chat/resume` | POST | Resume a session |
| `/api/durable-tasks`, `/api/durable-tasks/:id` | GET | Background task status |
| `/api/workspace` | GET/POST | Read or switch the runtime workspace |
| `/api/system/services` | GET | Service registry status |
| `/api/config/llm`, `/api/config/channels` | GET/PUT | Provider and channel config |
| `/api/skills` | GET | Installed skills (public list; mutations require auth) |
| `/api/marketplace/search` | GET | Skill marketplace (public, read-only) |
| `/api/memory/search?q=` | GET | Semantic memory search |
| `/api/evolution/dashboard` | GET | Evolution metrics |
| `/api/feature-flags` | GET | Feature flag state |
| `/api/kanban/*` | GET/POST | Multi-agent work queue |
| `/metrics` | GET | Prometheus metrics (auth required) |

## Configuration

Key variables in `.env` (full list with comments in `.env.example`):

| Variable | Default | Purpose |
|---|---|---|
| `EvoClaw_PORT` | `27788` | HTTP port (note the mixed case — all-caps `EVOCLAW_PORT` is **not** read) |
| `EvoClaw_HOST` | `0.0.0.0` | Bind address; use `127.0.0.1` for loopback-only |
| `JWT_SECRET` | — | JWT signing key, **change it**; ≥16 chars or a warning is printed |
| `WEB_UI_TOKEN` | — | Web UI/API token; empty disables most API token auth — local use only |
| `EVOCLAW_ADMIN_USER` / `EVOCLAW_ADMIN_PASSWORD` | `admin`/`admin` outside production | Credential fields accepted by `/api/auth/login`; see the limitation above |
| `NODE_ENV` | — | `production` sets Secure cookies and hides error details; pair with HTTPS |
| `ALLOW_NO_AUTH` | — | `true` relaxes the Web UI shell check when `WEB_UI_TOKEN` is empty |
| `CHAT_TIMEOUT_MS` | `360000` | Soft timeout: checkpoint + continue in background, return a `⏳` reply; `0` disables |
| `EvoClaw_EVOLUTION_ENABLED` | `true` | Evolution engine |
| `EvoClaw_MCP_ENABLED` | `true` | MCP protocol |
| `EvoClaw_REST_ENABLED` | `true` | REST API |
| `CORS_ORIGINS` | — | Allowed origins |
| `RATE_LIMIT_MAX` | `100` | Requests per window |
| `EVOCLAW_OTLP_ENDPOINT` | — | OTLP/HTTP trace export |
| `EVOCLAW_MARKETPLACE_REGISTRY_URL` | mirror | Skill marketplace registry |
| `EVOCLAW_AUTO_COMMIT` | unset | Set to `1` only to opt into auto-commit after tasks (off by default) |

## Project structure

```
EvoClaw/
├── apps/
│   ├── server/          # main entrypoint (EvoClawServer, port 27788)
│   ├── cli/             # evoclaw / openclaw CLI (53 commands)
│   └── mcp-server/      # stdio MCP bridge for IDEs
├── packages/            # 15 workspace packages (see table above)
├── scripts/             # launch.mjs, vitest runner, release/osv tooling
├── docs/                # plugin guide + Hermes/OpenSpace alignment notes
└── data/                # runtime state: workspace, skills, sessions, checkpoints
```

## Development

```bash
pnpm build        # required before typecheck/test
pnpm typecheck
pnpm test         # 9171+ tests
pnpm test:watch
pnpm lint         # eslint flat config (repo has pre-existing warnings)
```

`pnpm dev` runs `tsc --watch` in every package and Vite for the Web UI. The Vite dev
server proxies `/api` to `EvoClaw_PORT` (read from the environment or root `.env`).

Conventions: TypeScript strict ESM (NodeNext), Vitest, no `any`, atomic writes for
persistent state (`atomicWriteFileSync`), cross-process locks for cron/session state,
Chinese comments and docs, and append-only prompt history.

## Docker

```bash
docker build -t evoclaw .
docker run -p 127.0.0.1:27788:27788 --env-file .env -v evoclaw-data:/app/data evoclaw
```

Or with Compose (pulls `ghcr.io/chydroid/evoclaw:latest` by default):

```bash
docker compose up -d
```

The image is `node:24-alpine`, exposes `27788`, and health-checks `/health`. If your
`.env` changes `EvoClaw_PORT`, change the published port mapping to match.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `pnpm: command not found` | `npm install -g pnpm@10` (or `corepack enable`) |
| `pnpm start` fails with `chcp: not found` | You are on an old checkout — `scripts/launch.mjs` is the cross-platform launcher |
| Port already in use | Change `EvoClaw_PORT`, or `lsof -i :27788` / `netstat -ano \| findstr :27788` then kill |
| Web UI shows 401 / blank | Put the `WEB_UI_TOKEN` value into the login box (or use `?token=`); check the browser console |
| `pnpm dev` UI calls fail | Ensure the backend is running on `EvoClaw_PORT`; the proxy target comes from env/`.env` |
| Build fails after pulling | `pnpm clean && pnpm install && pnpm build` |
| Browser tools unavailable | `pnpm add playwright -F @evoclaw/infrastructure && pnpm exec playwright install chromium` |
| Multi-line shell command blocked | Expected under `general` security: write a script with `file_write` then execute it, or raise the policy in Web UI |
| Tests fail with ENOENT storms | Do not delete temp dirs recursively in test cleanup; see `docs/` notes |

## Contributing

Issues and PRs are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).
Run `pnpm build && pnpm typecheck && pnpm test` before opening a PR.

## Security

Report vulnerabilities per [SECURITY.md](SECURITY.md). Never commit `.env`.
See **Authentication and safe use** above for the current JWT-route limitation.

## License

[MIT](LICENSE)

---

Detailed history lives in [CHANGELOG.md](CHANGELOG.md).
