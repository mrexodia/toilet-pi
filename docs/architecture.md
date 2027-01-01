# Toilet-Pi Architecture

This document describes how Toilet-Pi is implemented across the hub server, shared runner engine, host supervisor, orchestration CLI, third-party agent bridges (Claude Code, OpenCode, and ACP agents), and `optchat`.

For installation and day-to-day usage, see [README.md](../README.md).

---

## 1. System Topology

Toilet-Pi is an **outbound-only WebSocket control plane and in-memory session broker**. Every agent host opens outbound connections to `/ws`; no inbound ports are opened on agent machines, and session transcripts and provider credentials never leave their host machines.

```mermaid
flowchart TB
    subgraph Control["Control & Consumer Plane (role: web)"]
        PWA["Web PWA Client\nserver/public/app.js"]
        CLI["Orchestrator CLI\ncli/main.js + cli/client.js"]
    end

    subgraph Hub["Central Broker / Hub (server/src/shared)"]
        Auth["HS256 JWT Auth\nauth.ts + orchestrator-auth.ts"]
        Core["ServerCore (In-Memory State)\nserver-core.ts"]
        Router["ControlRouter (v1 Orchestration)\ncontrol-router.ts"]
        Proto["Protocol Validator\nprotocol.ts"]
        subgraph Runtimes["Deployable Runtime Wrappers"]
            NodeRT["Node.js HTTP + ws\nserver/src/node/*"]
            CFRT["Cloudflare Worker + Durable Object\nserver/src/cloudflare/*"]
        end
        NodeRT --- Core
        CFRT --- Core
        Auth --- Core
        Proto --- Core
        Core --- Router
    end

    subgraph Host["Agent Host Machines (Outbound WS via runner-socket.js)"]
        Sup["Host Supervisor (role: host-supervisor)\nsupervisor.js + session-scanner.js"]
        PiExt["Pi / OMP Extension (interactive | background)\ntoilet-pi.ts + background-launcher.js"]
        Worker["Detached Stdin-Keeper\nbackground-worker.js"]
        Claude["Claude Code Plugin (interactive)\n.claude-plugin/start.js + bridge.js + hook.js"]
        OC["OpenCode Multi-Surface Plugin (interactive)\nopencode/server/adapter.js + tui.ts + gui.cjs"]
        Opt["optchat Durable Agent (interactive + orchestrator)\noptchat/src/runner.ts + orchestrate.ts"]
    end

    PWA -- "Cookie + Same-Origin WS (/ws)" --> Hub
    CLI -- "Cookie or Scoped Bearer WS (/ws)" --> Hub
    Opt -- "Orchestrator WS (cli/client.js)" --> Hub

    Sup -- "Machine JWT (?token=)" --> Hub
    PiExt -- "Machine JWT (?token=)" --> Hub
    Claude -- "Machine JWT (?token=)" --> Hub
    OC -- "Machine JWT (?token=)" --> Hub
    Opt -- "Machine JWT (?token=)" --> Hub

    Sup -. "spawns --mode rpc (new / resume)" .-> PiExt
    PiExt -. "detached launch_new_v1" .-> Worker
    Opt -. "detached launch_new_v1" .-> Worker
    Worker -. "holds stdin open for rpc child" .-> PiExt
```

### Repository Layout

| Area | Path | Responsibility |
| --- | --- | --- |
| **Central hub & web UI** | `server/` | Transport-independent broker (`src/shared/`), Node.js (`src/node/`) and Cloudflare Workers + Durable Object (`src/cloudflare/`) wrappers, and the mobile-first PWA (`public/`, `src/client/`). |
| **Pi / OMP extension & shared runner toolkit** | Root (`*.ts`, `*.js`) | In-process Pi/OMP extension (`toilet-pi.ts`), host supervisor (`supervisor.js`), detached launcher/worker (`background-launcher.js`, `background-worker.js`), and shared modules (`runner-socket.js`, `toilet-pi-config.js`, `history-page.js`, `model-control.js`, `input-tracker.js`, `runtime-process.js`, `runner-runtime.js`, `session-scanner.js`, `settlement-version.js`). |
| **Orchestration CLI** | `cli/` | Plain-text CLI (`main.js`, `toilet-pi.js`), WebSocket client (`client.js`), and server-bound credential store (`auth.js`). |
| **Claude Code plugin** | `.claude-plugin/` | MCP stdio channel server (`start.js`, `mcp.js`, `bridge.js`), hook CLI (`hook.js`), authenticated local IPC (`ipc.js`), and JSONL transcript tailer (`transcript.js`). |
| **OpenCode plugin** | `opencode/` | Server plugin & per-session bridges (`server/index.ts`, `server/adapter.js`, `server/history.js`), RPC contract (`contract.ts`, `rpc.ts`), and TUI/GUI tab-lease reporters (`tui.ts`, `gui.js`, `gui.cjs`, `tabs.js`). |
| **ACP agents** | `acp/` | Agent process and conversation (`session.js`, `rpc.js`), tool mapping (`tools.js`, `diff.js`), hub runner (`hub.js`), launching (`launch.js`), terminal chat (`tui.js`, `tui-parts.js`), and ACP front for editors (`stdio.js`). |
| **Durable tree-memory agent** | `optchat/` | Standalone `pi-durable` SQLite agent (`src/host.ts`, `src/optchat/*`), hub runner (`src/runner.ts`), multi-agent hub orchestrator (`src/orchestrate.ts`), request recorder (`src/requests.ts`), and read-only visualizer (`src/viz/*`). |
| **Utility scripts** | `scripts/` | Scheduled Pi OAuth refresher (`pi-refresh-auth.py`). |

---

## 2. Authentication & Trust Boundaries

The raw server secret (`TOILET_PI_SERVER_TOKEN`) is **never accepted directly on WebSocket upgrades**. It is used only by `POST /auth/login` (constant-time comparison) and as the HMAC-SHA256 signing key for three distinct JWT tiers ([`server/src/shared/auth.ts`](../server/src/shared/auth.ts), [`server/src/shared/orchestrator-auth.ts`](../server/src/shared/orchestrator-auth.ts)):

```mermaid
flowchart LR
    Secret["TOILET_PI_SERVER_TOKEN\n(Constant-time check)"]

    Secret -- "POST /auth/login" --> AdminJWT["admin-session JWT\nHttpOnly SameSite=Strict Cookie\n(1 yr TTL)"]
    AdminJWT -- "POST /auth/machine-token\n(Same-Origin)" --> MachineJWT["machine JWT\nPer-machine UUID\n(No expiry)"]
    AdminJWT -- "POST /auth/orchestrator-token\n(Same-Origin + Grant)" --> OrchJWT["orchestrator JWT\nScopes + hostIds/sessionIds\n(1s..24h TTL)"]

    AdminJWT -- "Cookie + Strict Origin" --> WebRole["WS role: web\n(Full Admin UI / CLI)"]
    OrchJWT -- "Authorization: Bearer ONLY\n(Rejected in ?token=)" --> OrchRole["WS role: web\n(Scoped, Audited, Filtered)"]
    MachineJWT -- "?token= Query Param ONLY" --> MachRole["WS roles:\nhost-supervisor | interactive | background"]
```

### HTTP Endpoints & Security Headers

All responses set strict security headers (`Content-Security-Policy`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`). Auth endpoints add `Cache-Control: no-store` and cap request bodies at 16 KiB.

| Endpoint | Method | Auth / Checks | Behavior |
| --- | --- | --- | --- |
| `/auth/login` | `POST` | Constant-time match of body `token` against `serverToken` | Mints 1-year HS256 `admin-session` JWT; sets `toilet-pi-admin` cookie (`HttpOnly; SameSite=Strict`, plus `Secure` over HTTPS). |
| `/auth/logout` | `POST` | Strict same-origin `Origin` | Clears `toilet-pi-admin` cookie (`Max-Age=0`). |
| `/auth/status` | `GET` | Verifies `toilet-pi-admin` cookie | Returns `{ authenticated: boolean }`. |
| `/auth/machine-token` | `POST` | Same-origin `Origin` + valid admin cookie | Mints HS256 `machine` JWT with a fresh UUID `machineId`. |
| `/auth/orchestrator-token` | `POST` | Same-origin `Origin` + valid admin cookie + grant schema | Mints scoped HS256 `orchestrator` JWT (1s..24h TTL; required `read` scope; optional `hostIds`/`sessionIds` allowlists). |
| `/ws` (or `TOILET_PI_WS_PATH`) | `GET` (WS upgrade) | Precedence: (1) `Authorization: Bearer` (`orchestrator` only), (2) `?token=` (`machine` only), (3) `Origin` + `toilet-pi-admin` cookie (`admin` only) | Binds `ConnectionAuth` to `connId`; `ServerCore` enforces role-to-credential binding on `hello`. |

### Enforcement Invariants

- **Role isolation:** `web` requires `admin` or `orchestrator`; `host-supervisor`, `interactive`, and `background` require `machine`. Runners cannot claim a `sessionGuid` owned by another `hostId`.
- **Orchestrator confinement:** Orchestrator tokens are restricted to `attach`, `session_request`, and `control_request` (legacy web mutations are denied), re-checked for expiry on both inbound messages and outbound sends, filtered on `overview` and session broadcasts, and logged as structured JSON (`audit: 'orchestrator'`) without prompt text or tokens ([`server/src/shared/server-core.ts`](../server/src/shared/server-core.ts)).
- **Browser bootstrap:** Opening `/#token=...` immediately strips the hash via `history.replaceState` before posting to `/auth/login` ([`server/public/app.js`](../server/public/app.js)).
- **CLI credential hygiene:** Saved logins store the server URL and session cookie—never the admin secret—in `~/.pi/agent/toilet-pi-auth.json` (`0600`, `O_NOFOLLOW`, atomic `wx` + `fsync` + `rename`) and refuse to send a saved cookie to a different canonical server URL ([`cli/auth.js`](../cli/auth.js), [`cli/client.js`](../cli/client.js)).

---

## 3. Central Hub & Dual-Runtime Server (`server/`)

### Shared Core (`server/src/shared/`)

[`createServerCore(transport, timers, config)`](../server/src/shared/server-core.ts) is purely in-memory and transport-independent, exposing only `onConnect(connId, remoteAddr, auth)`, `onMessage(connId, data)`, and `onClose(connId)` ([`types.ts`](../server/src/shared/types.ts)):

- **State registries:** `hosts` (connected supervisors), `hostCatalogs` (discovered inactive sessions, capped at 1,000/host), `sessions` (active and cached inactive session state), `webClients` (attached `sessionGuid` per client), `clients` (role/identity), `authContexts`, `runnerCapabilities`, `pendingSessionSnapshotLoads` (10s deduped fetches), `pendingInteractiveHellos` (handoff staging), and `pendingRequests` (model control brokerage, 15s timeout, 32/client, 256 global).
- **Protocol validation:** Every incoming frame is validated by `parseClientMessage()` in [`protocol.ts`](../server/src/shared/protocol.ts) (8 MiB max payload, bounded IDs <= 256 chars, `control_request.send.text` <= 50 KiB, `HistoryPage` <= 900 KiB, strict allowlists of message keys).
- **History byte-budgeting & eviction:** Per-session histories are bounded on UTF-8 codepoint boundaries (`DEFAULT_MAX_SESSION_HISTORY_BYTES = 4 MiB`), and histories for sessions with neither an active runner nor an attached web client are LRU-evicted (`updatedAt` ascending) under `DEFAULT_MAX_TOTAL_INACTIVE_HISTORY_BYTES = 32 MiB`.
- **Model brokerage (`session_request` / `session_response`):** Routes `get_models`, `get_config`, and `configure` to active owners advertising `model_control_v1`. Blocks `configure` while busy, queued, pending input, or `ControlRouter.isDispatching()` is true, and projects replies strictly onto `{ configuration, models }`.

### Node.js vs. Cloudflare Workers + Durable Object

Both runtimes share [`server/src/shared/http.ts`](../server/src/shared/http.ts) for security/CSP headers, all five `/auth/*` endpoints, WebSocket upgrade credential precedence, and per-`connId` promise-chain message serialization (`createMessageQueue`), so async SHA-256 operations in `ControlRouter` never reorder frames.

| Aspect | Node.js ([`src/node/`](../server/src/node/server.ts)) | Cloudflare Workers + DO ([`src/cloudflare/`](../server/src/cloudflare/entry.ts)) |
| --- | --- | --- |
| **Lifecycle** | Long-lived HTTP + `ws` process (`entry.ts`). Persists generated `TOILET_PI_SERVER_TOKEN` in `~/.pi/agent/toilet-pi-server.json` (`0600`). | Worker `fetch` routes `/ws` upgrades to a singleton Durable Object (`env.TOILET_PI_HUB.idFromName('hub')`, `wrangler.toml`) using `new WebSocketPair()` + `server.accept()`. |
| **Static assets** | Direct file serving from `server/public/` with path-traversal and NUL guards. | Wrangler `[assets]` binding (`env.ASSETS.fetch`) wrapped with security headers. |
| **Routing & origin** | Exact pathname matching; supports `TOILET_PI_PUBLIC_URL` and `TOILET_PI_TRUST_PROXY=1`. | Suffix matching (`/auth/login`, `/ws`) for subpath deployments; infers public origin dynamically from request URL. |
| **History budgets** | 4 MiB / session (env `TOILET_PI_SERVER_HISTORY_BYTES`), 32 MiB inactive total. | 768 KiB / session (capped at 900 KiB for CF WS message limits), 16 MiB inactive total. |

### Web PWA Client (`server/public/`, `server/src/client/`)

- **Build:** [`server/scripts/build-client.js`](../server/scripts/build-client.js) bundles [`src/client/markdown.js`](../server/src/client/markdown.js) (`marked` + strict `DOMPurify` allowlist forcing `target="_blank" rel="noopener noreferrer"` and `^https?://` URIs) into `public/markdown.js` via `esbuild`.
- **OMP questions ([`ask-form.js`](../server/public/ask-form.js)):** While OMP's `ask` tool runs, its HTML form is shown in `#messages-ask`, sanitized and apart from the live view so that events do not reset it. Extensions cannot submit OMP's own form, but a steering message closes it and reaches the agent, so the answers are sent as a normal message. Runners need no support for this.
- **Split DOM rendering ([`app.js`](../server/public/app.js)):** Separates `#messages-history` (re-rendered only when session/history/chunk/toggle keys change, paginated in 200-message chunks, `WeakMap`-cached sanitized HTML) from `#messages-live` (50ms + `requestAnimationFrame` coalesced streaming text, collapsible `<details>` thinking blocks, active tool cards, and queued inputs). Optional collapsed turn mode ([`history-grouping.js`](../server/public/history-grouping.js)) folds intermediate tool results and `toolUse` assistant turns into summary bubbles.
- **Controls:** Model/thinking picker ([`model-picker.js`](../server/public/model-picker.js)) uses `session_request` with a 20s timeout; **New Session**, **Abort**, and **Close Session** use correlated v1 `control_request` (`new`, `abort`, `terminate`, with `launcherSessionGuid` on `new` so child runners inherit the selected parent's runtime). Chat prompts use `input` to preserve Pi slash commands, prompt templates, and inactive-session auto-resume.
- **Message delivery ([`input-receipts.ts`](../server/src/shared/input-receipts.ts), [`app.js`](../server/public/app.js)):** A successful socket write proves nothing on a frozen connection. The browser gives each input an `inputId` and keeps it in `localStorage` until an `input_receipt` says `delivered`, which the server derives from runner events (`remoteInputId`, `input_status`, slash-command queue removal) or from the transcript after a reconnect. After reconnecting, `input_check` separates inputs the server never received (retry reuses the ID, so it cannot run twice) from unconfirmed ones, which only the user may resend. Nothing is resent automatically.
- **Frozen connections:** The browser sends `ping` every 10s while visible and reconnects without a reply. The Node server pings every 10s and drops silent agents after 2 missed intervals (browsers after 6). Workers cannot send pings, so on Cloudflare a frozen agent is noticed when its own heartbeat reconnects it.
- **PWA offline shell ([`sw.js`](../server/public/sw.js), [`manifest.webmanifest`](../server/public/manifest.webmanifest)):** Precaches the shell and Latin fonts (`toilet-pi-v13`), uses network-first with offline fallback, and explicitly bypasses `/ws` and `/auth/*`.

---

## 4. Core Protocol Flows

### 4.1 Session Launch & Interactive ↔ Background Ownership Handoff

Every session has at most one active owner (`interactive` or `background`), and **interactive runners always preempt background runners**:

```mermaid
sequenceDiagram
    participant User as Web PWA / CLI
    participant Hub as ServerCore + ControlRouter
    participant Launcher as Supervisor or launch_new_v1 Runner
    participant BG as Background Runner (role: background)
    participant Int as Interactive Terminal (role: interactive)

    Note over User,BG: 1. Launching a new session (createNew: true)
    User->>Hub: control_request (new, hostId, cwd, launcherSessionGuid?)
    Hub-->>User: control_progress (starting)
    Hub->>Launcher: start_background_session (requestId, createNew: true)
    Launcher->>BG: Spawn detached background-worker.js -> pi/omp --mode rpc
    BG->>Hub: hello (role: background, launchRequestId, sessionGuid, history)
    Hub-->>User: control_response (sessionGuid, status: running)

    Note over Hub,Int: 2. Local user opens same session interactively
    Int->>Hub: hello (role: interactive, sessionGuid)
    Hub->>Hub: Stage Int in pendingInteractiveConn
    Hub->>BG: abort_and_release
    BG->>BG: ctx.abort() + waitUntilIdle (<=5s)
    BG->>Hub: released (then shuts down)
    Hub->>Hub: Promote Int to owner + ownerChanged()
    Hub-->>User: session_snapshot + overview (owner: interactive)
```

**Launcher selection ([`server-core.ts`](../server/src/shared/server-core.ts)):**
- Inactive catalog, persisted history, and **resume** strictly require a connected `host-supervisor`.
- **New sessions (`createNew: true`)** select in priority order: (1) explicit `launcherSessionGuid` if it is an open `launch_new_v1` owner on the requested `hostId`, (2) connected `host-supervisor` for that `hostId`, or (3) any open `launch_new_v1` owner on that `hostId`.

### 4.2 Orchestration v1 & Idempotent Tracked Input Lifecycle

[`ControlRouter`](../server/src/shared/control-router.ts) coordinates correlated `control_request` / `control_command` / `control_response` / `control_progress` operations (`send`, `abort`, `terminate`, `resume`, `new`, `get_input`, `history`; 15s default timeout, 60s launch timeout; 32 pending/client, 256 global):

- **Prompt-free idempotency ledger:** `send` computes `SHA-256([sessionGuid, mode, text])` and stores only the hash + `InputStatus` for 1 hour (capped at 256/session, 4,096 global). Reusing an `inputId` with the same hash returns its current status; reusing it with different content returns `id_conflict`.
- **Settlement gating:** Runners only advertise `agent_settled_v1` when settlement is verified (for Pi, `supportsSettlementVersion` in [`settlement-version.js`](../settlement-version.js) requires `>=0.85.1` on `0.x` or `>=1.1.0` on `1.x`, rejecting prereleases of those exact boundaries). `send --wait` sets `requireSettled: true` and fails before dispatch if the runner lacks `agent_settled_v1`.
- **No automatic replay:** The CLI prints `Input ID: <uuid>` before transmitting ([`cli/main.js`](../cli/main.js)). Any disconnect, owner change, or missing settlement transitions in-flight inputs to `unknown`.

```mermaid
stateDiagram-v2
    [*] --> accepted: control_request(send)
    accepted --> submitted: runner dispatches input
    accepted --> running: runner starts message directly
    accepted --> failed: rejected (busy / configuring)
    accepted --> unknown: transport send fails / disconnect

    submitted --> running: correlation matched in runtime
    submitted --> failed: dispatch error / 30s channel timeout
    submitted --> unknown: settled without consumption / ownerChanged

    running --> settled: agent settled (normal stopReason)
    running --> failed: stopReason == error
    running --> aborted: stopReason == aborted
    running --> unknown: disconnect / ownerChanged / no settlement

    settled --> [*]
    failed --> [*]
    aborted --> [*]
    unknown --> [*]
```

---

## 5. Runner & Adapter Implementations

All five host-side integrations speak the same hub WebSocket protocol while adapting to very different runtime models:

| Dimension | Pi / OMP ([`toilet-pi.ts`](../toilet-pi.ts)) | Host Supervisor ([`supervisor.js`](../supervisor.js)) | Claude Code ([`.claude-plugin/`](../.claude-plugin/bridge.js)) | OpenCode ([`opencode/`](../opencode/server/adapter.js)) | `optchat` ([`optchat/src/runner.ts`](../optchat/src/runner.ts)) |
| --- | --- | --- | --- | --- | --- |
| **WS Role** | `interactive` or `background` | `host-supervisor` | `interactive` | `interactive` | `interactive` (+ short-lived `web` orchestrator) |
| **Integration Surface** | In-process extension (`pi.extensions` / `omp.extensions`) | Standalone Node daemon | MCP stdio channel (`start.js` + `bridge.js`) + 8 hook CLIs (`hook.js`) over local IPC | Server plugin (`adapter.js`) + TUI (`tui.ts`) & GUI (`gui.cjs`) RPC tab reporters | Full `pi-durable` SQLite agent runtime (`serve`) |
| **WS Cardinality** | 1 WS per process/session | 1 WS per host machine | 1 WS per Claude Code process | **N** WSs per directory (1 per viewed tab or remote launch) | 1 persistent WS for its never-ending chat |
| **Data & Streaming** | Direct in-process events; 120ms-throttled text + thinking deltas | Incremental disk scanner (`session-scanner.js`) every 15s | Passive JSONL tailer (`fs.watch` + 1s poll); **no token streaming** | `context.event.subscribe()`; 120ms-throttled text + reasoning deltas | `pi-durable` event stream via `StreamedMessage`; 120ms-throttled deltas |
| **Tracked Input Correlation** | Visible `[toilet-pi input <id>]` prefix via `pi.sendUserMessage` (`input-tracker.js`) | N/A | MCP `<channel input_id="...">` notification unwrapped from `UserPromptSubmit` / transcript | Native OpenCode message ID (`msg_toilet_pi_<id>`) + `metadata.toiletPiInputId` | Hub `inputId` passed as durable `Submission` `requestId` |
| **Permission Relay** | N/A | N/A | MCP `permission_request` → `yes/no [id]` verdict (3s TOCTOU guard) | `permission.asked` → `yes/always/no [id]` verdict (3s cooldown) | N/A |
| **Advertised Capabilities** | `model_control_v1`, `input_tracking_v1`, `history_v1`, `history_before_v1`, conditional `agent_settled_v1`, `launch_new_v1` | `history_v1` | `input_tracking_v1`, `history_v1`, `history_before_v1`, `agent_settled_v1` | `model_control_v1`, `input_tracking_v1`, `history_v1`, `history_before_v1`, `agent_settled_v1`, `launch_new_v1` | `model_control_v1`, `input_tracking_v1`, `history_v1`, `history_before_v1`, `agent_settled_v1`, `launch_new_v1` |
| **Abort / Terminate** | `ctx.abort()`; `ctx.shutdown()` after idle wait | Signals process group (`SIGTERM` → `SIGKILL` after 3s) | Fast-path hook `{ continue: false }`; verified `SIGTERM` (POSIX only) | Rejects permissions + `session.interrupt()`; terminate archives session | Aborts active turn; process stays alive |
| **Shared Root Modules** | All 8 root runtime modules | `runner-socket`, `toilet-pi-config`, `session-scanner`, `supervisor-runtime`, `runtime-process` | `runner-socket`, `toilet-pi-config`, `history-page` | `runner-socket`, `toilet-pi-config`, `history-page` (`historyPageBudget`) | `runner-socket`, `toilet-pi-config`, `history-page`, `model-control`, `background-launcher`, `cli/{client,auth}` |

---

## 6. Shared Runner Toolkit & Host Machinery

### Resilient Connection Recovery (`runner-socket.js`)
Shared by `toilet-pi.ts`, `supervisor.js`, `.claude-plugin/bridge.js`, `opencode/server/adapter.js`, and `optchat/src/runner.ts` via `createRunnerSocketFactory` and `createRunnerConnection`:
- **DNS fallback:** Always tries system DNS first. On `EAI_AGAIN` only, falls back to the last verified `(protocol, port, hostname, address, family)` captured on `upgrade` and refreshed on `open`/`pong`, for up to 5 minutes (`PEER_MAX_AGE_MS`). Clears cache on `ENOTFOUND`, never borrows across host/port/protocol, and keeps TLS SNI, `Host` header, and certificate verification intact.
- **Lifecycle, timeouts & heartbeats:** `createRunnerConnection` centralizes generation-guarded async `connect()`, 15s absolute handshake deadline (`CONNECT_TIMEOUT_MS`), 25s ping / 10s pong heartbeats, jittered exponential reconnect backoff (up to 30s, resetting after 30s uptime), and safe JSON `send()`, delegating runner-specific close policies (e.g., stopping on `replaced`, `released`, or policy close `1008`) to callbacks.
- **TUI safety:** In [`toilet-pi.ts`](../toilet-pi.ts), when `ctx.hasUI` is true, stdout/stderr are never written to; errors appear in the `toilet-pi:status-bar` widget below the editor (which auto-hides 4s after reaching a healthy state). Headless runners log redacted diagnostics to stdout.

### Pi / OMP Dual-Runtime Isolation & Detached Launching
- **Runtime detection ([`runner-runtime.js`](../runner-runtime.js)):** Identifies `pi` (`@earendil-works/pi-coding-agent`, `@mariozechner/pi-coding-agent`) vs `omp` (`@oh-my-pi/pi-coding-agent`) from the running executable and ancestor `package.json` chain, falling back to `TOILET_PI_RUNNER_RUNTIME` (never `TOILET_PI_DEFAULT_RUNTIME`).
- **Environment isolation ([`runner-runtime.js`](../runner-runtime.js), [`supervisor-runtime.js`](../supervisor-runtime.js)):** Because OMP also uses `PI_CODING_AGENT_DIR`, `launcherEnvironment()` and `buildRunnerInvocation()` separate Pi and OMP config/session directories (`OMP_CODING_AGENT_DIR` alias, plus `XDG_DATA_HOME/omp/sessions` on Linux/macOS when active). Under Bun-bundled OMP binaries, `backgroundWorkerCommand()` falls back to `"node"` so `background-worker.js` runs under Node.
- **Session lifecycle differences ([`toilet-pi.ts`](../toilet-pi.ts)):** OMP preserves extension instances across `/new`, `/resume`, `/fork`, and branch switches, so `toilet-pi.ts` handles `session_switch` and `session_branch` and reconnects whenever `sessionGuid` changes; Pi's shutdown/start replacement lifecycle is handled via `session_shutdown`/`session_start`. Same-identity reloads, tree navigation, and compaction refresh the existing connection.
- **Safe Windows spawning ([`runtime-process.js`](../runtime-process.js)):** Always spawns with `shell: false`. On Windows, searches `PATH` + `PATHEXT` while skipping `.` (blocking CWD hijacking), unwraps npm v2/v3 and simple Node `.cmd`/`.bat` shims directly to `node`, and invokes non-Node batch shims via `%SystemRoot%\System32\cmd.exe /d /v:off /s /c` passing arguments solely through `_TOILET_PI_ARG_N` environment variables.
- **Detached RPC worker ([`background-launcher.js`](../background-launcher.js), [`background-worker.js`](../background-worker.js)):** Active `launch_new_v1` runners spawn a detached `background-worker.js` over Node IPC (max 8 concurrent, 256-entry idempotency ledger that fails closed when full). The worker spawns `pi`/`omp --mode rpc -e toilet-pi.ts`, passes credentials via environment only, and keeps `child.stdin` open so the headless child outlives its launching session, `/reload`, or SSH terminal.

### Incremental Session Scanning & Paginated History
- **[`session-scanner.js`](../session-scanner.js):** Recursively scans Pi and OMP `.jsonl` session trees with an in-memory cache keyed by resolved path, `(size, mtimeMs, ctimeMs, dev, ino)`, 128-byte header prefix, and `nextOffset` for append-only incremental reads (full parse <=256 KiB, fast substring filter <=4 MiB, 512 KiB head+tail >4 MiB). `supervisor.js` verifies every requested file via `realpath` containment inside configured session directories and caps concurrent history reads at 4 (and file reads at 64 MiB / 200,000 entries).
- **[`history-page.js`](../history-page.js):** Reconstructs the active branch by walking `id`/`parentId` from the last persisted leaf (v2+ trees), renders `compaction`/`branch_summary` as labeled assistant rows without re-expanding `retainedTail`, truncates texts at 50 KiB on valid UTF-8 boundaries, and enforces the 900 KiB `MAX_HISTORY_PAGE_BYTES` serialized page budget with cursor (`since`) or tail (`last` 1..1000) pagination.
- **[`model-control.js`](../model-control.js):** Serializes `get_config`, `get_models`, and `configure` behind a `configuring` mutex, lazily loads `getSupportedThinkingLevels` from `@earendil-works/pi-ai`, validates model + thinking pairs before mutation, and projects only `{ provider, id, name, thinkingLevels }` (stripping model auth headers).

---

## 7. Third-Party Agent Bridges

### Claude Code Plugin (`.claude-plugin/`)
- **Zero-dependency MCP bootstrap ([`start.js`](../.claude-plugin/start.js), [`mcp.js`](../.claude-plugin/mcp.js)):** Starts `StdioMcp` immediately (advertising `experimental: { "claude/channel": {}, "claude/channel/permission": {} }` and queuing up to 256 early notifications) so Claude's MCP handshake never blocks. If `ws` is absent from `node_modules`, installs the pinned version from root `package.json` into `${CLAUDE_PLUGIN_DATA}` under a cross-session directory lock and hooks Node's ESM resolver via `module.registerHooks`.
- **Authenticated local IPC ([`ipc.js`](../.claude-plugin/ipc.js), [`hook.js`](../.claude-plugin/hook.js), [`bridge.js`](../.claude-plugin/bridge.js)):** `Bridge` binds per-PID (walking past Node/Scoop/Volta shims to locate the real Claude process) and per-session Unix sockets (`0600` in a `0700` dir) or HMAC-tagged Windows named pipes (`\\.\pipe\toilet-pi-claude-<tag>-...`). Every request and reply carries a 32-byte per-user `ipc.secret` verified with `timingSafeEqual`. `hook.js` probes candidate endpoints and always exits `0` (fail-open) so hook issues never block Claude Code.
- **Fast-path abort & transcript tailing ([`transcript.js`](../.claude-plugin/transcript.js), [`bridge.js`](../.claude-plugin/bridge.js)):** `PreToolUse`/`PostToolUse`/`PostToolUseFailure` check `#abortRequested` before any disk I/O to immediately return `{ continue: false }` (and `permissionDecision: "deny"` on `PreToolUse`). A byte-offset `Tail` (`O_NOFOLLOW`, 2 MiB chunks, 16 MiB line guard, inode/size rotation detection) mirrors validated `~/.claude/projects/*/*.jsonl` transcripts, unwraps `<channel input_id="...">` entries, and enforces a 30s idle delivery timeout to surface missing `--dangerously-load-development-channels`.

### OpenCode Multi-Surface Plugin (`opencode/`)
- **Three exported surfaces ([`package.json`](../package.json)):** Server plugin (`.` → [`opencode/server/index.ts`](../opencode/server/index.ts)), portable JSON-Schema RPC contract (`./rpc` → [`opencode/contract.ts`](../opencode/contract.ts)), TUI plugin (`./tui` → [`opencode/tui.ts`](../opencode/tui.ts)), and esbuild-bundled browser GUI plugin (`./gui-experimental` → [`opencode/gui.cjs`](../opencode/gui.cjs)).
- **Tab-lease mirroring ([`tabs.js`](../opencode/tabs.js), [`adapter.js`](../opencode/server/adapter.js)):** Because an OpenCode server holds many sessions in a directory, `tui.ts` and `gui.js` run `startTabReporter`, polling open tabs every 1s and renewing `openTabs` RPC leases every 15s (120s server TTL). `OpenCodeToiletPiAdapter` maintains one `SessionBridge` WebSocket per viewed tab plus any remotely launched session (`metadata.toiletPiLaunchRequestId`), tearing down bridges when the last tab closes or its lease expires.
- **History projection ([`history.js`](../opencode/server/history.js)):** Projects OpenCode user, assistant, reasoning, tool, shell, synthetic background-shell, and compaction rows with cycle-safe structured-data budgets (depth 6, 50 keys/items, 4 KiB/string, 16 KiB total), reuses `historyPageBudget` (900 KiB), and always reports `complete: false` because active OpenCode context may be compacted.

### ACP Agents (`acp/`)
- **One owner, several views ([`session.js`](../acp/session.js)):** Two processes on one ACP session fork its history without noticing, so `AcpSession` owns the only agent process. The terminal chat, an editor, and the web submit prompts and answer permissions through it and follow its events. The first permission answer wins; the other views close theirs.
- **Own prompt queue:** ACP leaves a second `session/prompt` during a turn undefined, so prompts wait for the turn to end. Antigravity is the exception: it takes them into the running turn, answers the earlier request immediately, and finishes under the last one, so a turn ends with its last open request.
- **Hub runner ([`hub.js`](../acp/hub.js)):** Speaks the existing runner protocol, so servers need no update. Tool calls are mapped to Pi's `bash`, `read`, `write`, and `edit` shapes, permission prompts travel as chat messages, and the hub session is `acp-<ACP session ID>`. A runner connection belongs to one session, so opening another conversation reconnects.
- **Questions ([`form.js`](../acp/form.js)):** The terminal chat and headless sessions advertise `elicitation.form`, so agents ask with `elicitation/create` and wait for the answer. Forms with anything but flat string, number, boolean, or multiple-choice fields, and URL requests, are refused with `-32602`, after which the agent asks in its own way. The web gets questions as messages and answers in text, so servers need to know nothing about them.
- **Earlier messages:** The hello carries the newest messages: 300 for ACP, Claude Code and Optchat, about 4 MB for Pi, OMP and OpenCode. The server keeps about 4 MB per session, and the web fetches what is missing from the running session with `history` and `before` (`history_before_v1`). Those pages stay in the browser. Pi and OMP store a message only after its event, so live messages carry a `live:` ID that the extension finds again in the branch. Claude Code keeps the last 5000 messages, and OpenCode only offers what follows the last compaction.
- **Launching ([`launch.js`](../acp/launch.js)):** A session advertises `launch_new_v1` and starts its own agent command again as a detached `--headless` process in the requested directory. The child's hello carries the launch ID and completes the request. Requests that name a `runtime` are refused.
- **Editor front ([`stdio.js`](../acp/stdio.js)):** Passes requests and updates through unchanged. Reading pauses after each response ([`rpc.js`](../acp/rpc.js)), so updates about a new session cannot overtake the response that names it. Web messages are announced with `user_message_chunk` and `_qwencode/start_turn`/`end_turn`, which Tern shows as a turn; since Tern ignores user messages during a turn, web messages wait for the next one.
- **Untrusted output ([`tools.js`](../acp/tools.js)):** Agent text is stripped of escape sequences and control characters before it reaches the terminal. Keys typed while a permission prompt appears go to the input, not the prompt.

---

## 8. `optchat` — Durable Tree-Memory Agent & Visualizer (`optchat/`)

`optchat` ([`main.ts`](../optchat/main.ts), [`src/host.ts`](../optchat/src/host.ts)) is a custom agent runtime built on `@earendil-works/pi-durable` (`<home>/.optchat/agent.sqlite`) that operates both as an interactive Toilet-Pi runner (`serve`) and as a multi-agent hub orchestrator.

```mermaid
flowchart LR
    subgraph Ingress["Interfaces"]
        CLIREPL["Standalone CLI / REPL\noptchat/main.ts"]
        TPServe["Toilet-Pi Runner\nsrc/runner.ts (serve)"]
    end

    subgraph Runtime["pi-durable Harness (src/host.ts + agent.sqlite)"]
        Home["Home Self-Ext\n.env + skills/ + extensions/"]
        Tree["Binary-Tree Memory Engine\noptchat/{tree,memory,compactor,extension}.ts\n512B Nodes | 128KB view | 32KB seen"]
        Orch["Multi-Agent Orchestrator\nsrc/orchestrate.ts\n6 Hub Tools + Durable Reporter"]
        Tools["CodingTools + zoom/date + reload"]
    end

    subgraph Wire["Model Wire Pipeline"]
        ReqLog["RequestLog Proxy\nsrc/requests.ts\n(requests.sqlite + SHA-256 blobs)"]
        Cache["Prompt Cache + CacheFlights\noptchat/{cache,cache-flight}.ts\n4-Line <chat> Blocks"]
        Models["ModelRuntime\nAnthropic / OpenAI Responses"]
    end

    subgraph Inspect["Read-Only Observability (No Lock)"]
        VizSrv["Viz HTTP Server\nsrc/viz/{store,segments,server}.ts"]
        VizUI["Canvas Tree & Timeline SPA\nsrc/viz/ui/app.js"]
    end

    CLIREPL --> Tree
    TPServe --> Tree
    Home --> Runtime
    Tools --> Runtime
    Orch -- "ToiletPiClient (cli/client.js)" --> HubOut["Toilet-Pi Hub\n(Other Agent Sessions)"]
    Runtime --> ReqLog --> Cache --> Models

    Runtime -. "agent.sqlite (readOnly)" .-> VizSrv
    ReqLog -. "requests.sqlite (readOnly)" .-> VizSrv
    VizSrv --> VizUI
```

- **Exclusive host lock & self-extension ([`host.ts`](../optchat/src/host.ts), [`home.ts`](../optchat/src/home.ts)):** Acquires a heartbeat-refreshed `<home>/.optchat/lock` (15s heartbeat, 60s stale threshold + PID liveness). Loads `<home>/.env` (blocking dangerous loader/control keys like `NODE_OPTIONS`, `PATH`, `TOILET_PI_*`, `PI_*`, `OPTCHAT_*`), `skills/<name>/SKILL.md`, `instructions.md` (re-read before every turn), and `extensions/*.{ts,js,mjs}` (cache-busted ESM imports receiving a zero-import `ExtensionKit`; loaded on start and explicit `reload`, never auto-executed on file watch).
- **Dual sawtooth binary-tree memory ([`docs.ts`](../optchat/src/optchat/docs.ts), [`tree.ts`](../optchat/src/optchat/tree.ts), [`memory.ts`](../optchat/src/optchat/memory.ts), [`compactor.ts`](../optchat/src/optchat/compactor.ts), [`extension.ts`](../optchat/src/optchat/extension.ts)):**
  - Every indexed message enters level 0 (`MessageDoc`, excluding assistant `thinking`, paginating texts >30k chars). Up to 8 concurrent durable `optchat.build` tasks summarize leaves and merge sibling pairs into immutable `<=512`-byte `NodeDoc`s (zero LLM calls when raw source is <=512 bytes; text-only calls with no callable tools; up to 5 attempts keeping the shortest line).
  - Maintains two independent sawtooth views—`view` (128 KB → 64 KB for turns) and `seen` (32 KB → 16 KB for compactions)—merging by max-heap due-ness `(T + 1) / 2^l - i` so turn-view merges do not invalidate the compactor's cached prefix.
  - On each turn, `Optchat.turn()` waits for level-0 leaves to settle, freezes `chat.turn` across all tool rounds, calls `root.reset()`, and injects `<chat>...</chat>` in `beforeRequest` while exposing `zoom(id)` and `date(id)` for raw drill-down.
- **Wire-level prompt caching & flight coordination ([`cache.ts`](../optchat/src/optchat/cache.ts), [`cache-flight.ts`](../optchat/src/optchat/cache-flight.ts)):** Splits `<chat>` into exact 4-line blocks (`BLOCK = 4`), placing breakpoints at the last full 4-line boundary for Anthropic Messages (4-breakpoint budget) and explicit-cache-capable API-key OpenAI Responses (ChatGPT OAuth receives ordinary stable text blocks). `CacheFlights` hashes the exact wire prefix + scope and lets one leading background compaction prefill a cold prefix (releasing followers on `message_start` / `response.output_item.added`, 10s cap; normal turns never wait).
- **Content-addressed request log ([`requests.ts`](../optchat/src/requests.ts)):** Wraps `Models` outside `withMemoryCache` to record post-cache wire payloads, context, settings, and responses in `<home>/.optchat/requests.sqlite`, deduplicating strings >=1,024 chars by SHA-256 and pruning past `requestLogMB` (default 256 MB). Recording errors fail open.
- **Async multi-agent orchestration ([`orchestrate.ts`](../optchat/src/orchestrate.ts)):** Registers `agents`, `agent_send`, `agent_history`, `agent_abort`, `agent_resume`, and `agent_new` over short-lived `ToiletPiClient` connections. `agent_send` spawns a durable `agents.reporter` task that waits on `client.waitInput()`, fetches recent history, and steers `<agent_report>...</agent_report>` back into `optchat` without blocking the calling turn.
- **Zero-lock read-only visualizer ([`src/viz/`](../optchat/src/viz/server.ts)):** `DurableReader` opens `agent.sqlite` read-only via `node:sqlite`, replays `@earendil-works/chord/delta` revisions into timeline frames, pairs them with `requests.sqlite`, and serves a loopback-only (DNS-rebinding checked) interactive Canvas tree, byte-proportional context breakdown, and wire-payload inspector.

---

## 9. Cross-Cutting Engineering Invariants

1. **Strict schema projection & bounded memory:** Every boundary projects onto explicit public schemas (`ControlRouter` history, `ServerCore` models, `model-control.js` stripping auth headers, `opencode/server/history.js` structured-data budgets) and enforces hard caps (8 MiB WS payload, 50 KiB message text, 900 KiB history page, 1,000 sessions/host, 32 pending requests/client, 4,096 tracked inputs, inactive history LRU eviction).
2. **Fail-closed control vs. fail-open instrumentation:** Control, auth, and filesystem paths fail closed (`unknown` instead of silent replay; `realpath` + `O_NOFOLLOW` containment; HTTPS required outside loopback; `.env` key blocklist). Instrumentation paths fail open (Claude Code hooks exit `0`; `RequestLog` catches all DB errors).
3. **Zero-server-state self-healing:** Because the central hub stores no persistent database, a Node restart or Cloudflare Durable Object reset rebuilds state automatically as supervisors, runners, and web clients reconnect and re-send `hello`.
