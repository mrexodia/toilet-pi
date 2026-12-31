# Toilet-Pi

![Toilet-Pi on a desktop: the session list next to a live transcript with a diff and test results](docs/images/desktop.png)

Control your [pi](https://github.com/earendil-works/pi), OMP, OpenCode, Claude Code, Antigravity (`agy`), and Optchat sessions across all your machines from one mobile-friendly web UI or CLI.

Watch active work live, send prompts, answer permission prompts, switch models and thinking levels, abort runs, resume inactive sessions in the background, or start new sessions in existing project folders, without moving session files or model credentials off your computers.

![Toilet-Pi on a phone: the session list, a report, and the model picker](docs/images/phone.png)

## How it works

```mermaid
flowchart LR
    UI["Web UI (PWA) & CLI"] <--> Hub["Central Toilet-Pi Server\n(Node.js or Cloudflare Workers)"]
    Hub <--> Runners["Agent Integrations\npi / OMP / OpenCode / Claude Code / ACP agents / Optchat"]
    Hub <--> Sup["Optional Host Supervisor\n(inactive pi/OMP discovery & resume)"]
```

Each machine connects **outbound** to the central Toilet-Pi server, no inbound ports are needed on your dev machines, interactive sessions keep working even if the server is offline, and session files stay local. For protocol details, authentication tiers, connection recovery, and internals, see [Architecture](docs/architecture.md).

## What you get

- **One view across machines:** sessions sorted by recent activity or grouped by machine and project folder
- **Pi & OMP:** live interactive sessions, seamless takeover between background and local TUI, model/thinking selection, new background sessions from the browser or CLI, and optional supervisor discovery/resume for inactive sessions
- **OpenCode V2:** native mirroring of open TUI/Desktop tabs, persisted remote prompts (`steer`/`follow-up`), permission replies, model variants, history, abort, archive, and launching new sessions
- **Claude Code:** live mirroring, remote prompts, tool permission replies, abort, and close via the bundled plugin ([.claude-plugin/README.md](.claude-plugin/README.md))
- **ACP agents:** a terminal chat for Antigravity (`agy`) and other agents that speak the [Agent Client Protocol](https://agentclientprotocol.com), mirrored to the web with prompts, permission replies, and model selection ([docs/acp.md](docs/acp.md))
- **Optchat:** a long-running, never-ending-memory agent with a binary-tree summary view, visualizer, and built-in tools to orchestrate your other Toilet-Pi sessions ([optchat/README.md](optchat/README.md))
- **Orchestration CLI:** plain-text CLI with saved login, scoped orchestrator tokens, tracked dispatch, settlement waits, model/thinking control, and branch-aware history ([docs/cli.md](docs/cli.md))

## Requirements

- Node.js 22.19 or newer
- Git
- At least one supported coding agent: [`pi`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), OMP, OpenCode V2, Claude Code, or an ACP agent such as `agy`

## Quick start

### 1. Clone and install

```bash
git clone https://github.com/mrexodia/toilet-pi.git
cd toilet-pi
npm run setup
```

### 2. Start the server

```bash
npm start
```

By default the server listens on `http://localhost:3457`, stores its generated admin token in `~/.pi/agent/toilet-pi-server.json`, and prints an **Admin login URL** when run locally in a terminal (set `TOILET_PI_PRINT_ADMIN_URL=1` to print it in non-interactive environments). Open that URL in your browser.

To host on Cloudflare Workers instead, see [Cloudflare Workers deployment](#cloudflare-workers-deployment).

### 3. Generate a machine connect URL

In the web UI:

1. Open **Machine setup**.
2. Generate a machine connect URL (`ws://...` or `wss://...`).
3. Copy it.

Use the generated machine connect URL for connecting agents, never the browser Admin login URL. Generate a separate machine URL for each computer.

### 4. Install and connect your agent(s)

#### Pi / OMP

```bash
# pi
pi install git:https://github.com/mrexodia/toilet-pi

# OMP
omp plugin install github:mrexodia/toilet-pi
```

Both agents load the same `toilet-pi.ts` extension. Start `pi` or `omp` and connect the machine:

```text
/toilet-pi setup wss://your-server/ws?token=...
```

To try without installing permanently: `pi -e https://github.com/mrexodia/toilet-pi`.
To update later: `pi update --extensions` (Pi) or `omp plugin upgrade toilet-pi` (OMP), then restart or `/reload`.

#### OpenCode

Add `"toilet-pi"` to the `plugins` array in your global or project `opencode.json(c)` (use global config for Desktop tab tracking):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["toilet-pi"]
}
```

OpenCode loads the server, TUI, GUI, and RPC exports directly from the package. When developing from a local checkout, run `npm install` and point `plugins` to the checkout's absolute path.

Then run `/toilet-pi setup wss://your-server/ws?token=...` in the OpenCode TUI. The connect URL is saved in `~/.pi/agent/toilet-pi.json` (not in `opencode.json`).

#### Claude Code

Install the plugin from a marketplace (e.g., [mrexodia/claude-marketplace](https://github.com/mrexodia/claude-marketplace)):

```bash
claude plugin marketplace add mrexodia/claude-marketplace
claude plugin install toilet-pi@mrexodia
```

It automatically reuses the connect URL saved by `/toilet-pi setup` (or configure `connect_url` via `/plugin` → toilet-pi → configure). Every Claude Code session is mirrored live; to also send prompts, answer permissions, and abort remotely, start Claude with:

```bash
claude --dangerously-load-development-channels plugin:toilet-pi@mrexodia
```

See [.claude-plugin/README.md](.claude-plugin/README.md) for full setup and options.

#### Antigravity (`agy`) and other ACP agents

```bash
npx toilet-pi acp agy
```

This opens a chat with the agent in your terminal and shows the same conversation on your Toilet-Pi server, using the connect URL saved by `/toilet-pi setup` or `TOILET_PI_SERVER_URL`. Add `--headless` to use it from the web only. See [docs/acp.md](docs/acp.md).

#### Optchat (long-running orchestrator agent)

Optchat is a standalone durable agent included in this repo that maintains a never-ending chat compressed into a binary tree of summaries, runs as a session on your Toilet-Pi hub, and can delegate work to your other connected agents:

```bash
npm run optchat:setup
npm run optchat -- --home ~/optchat setup
npm run optchat -- --home ~/optchat serve
```

See [optchat/README.md](optchat/README.md) for details, including the local memory & request visualizer (`viz`).

### 5. Choose live sessions only or supervisor discovery (Pi / OMP)

- **Live sessions only (no disk scan):** Keep at least one connected Pi or OMP running on the machine (for example over SSH in tmux/screen/herdr). From the web UI, CLI (`new`), or Optchat (`agent_new`), choose **New Session** and enter an existing absolute folder path on that machine. Pi parents launch Pi children; OMP parents launch OMP children. Launched sessions survive their launching session exiting.
- **Supervisor discovery (optional):** To list inactive local Pi/OMP sessions, read inactive history, and resume inactive sessions from the browser or CLI, run:

  ```bash
  npm run supervisor
  ```

  Supervisor-managed background sessions stop when the supervisor exits; interactive sessions take over automatically if you resume the same session in a local terminal.

## Using the web UI & extension

In the web UI you can:

- Switch between **Sessions** (recent activity across machines) and **Projects** (grouped by machine and folder)
- Watch live streaming output, thinking blocks, tool calls/diffs, token usage, and cost
- Send prompts, queue messages while busy, abort runs, or close/archive sessions
- Expand **Session model / thinking** to inspect and change the active session's model and thinking level
- Reply to OpenCode (`yes|always|no <id>`), Claude Code (`yes|no [id]`), and ACP agent (`yes|no|always [id]`) permission prompts directly in chat
- Install the UI as a mobile or desktop PWA (instructions inside **Machine setup**)

Inside Pi, OMP, or OpenCode TUI:

```text
/toilet-pi                         # show subcommands
/toilet-pi setup [connect-url]     # configure or replace this machine's connect URL
/toilet-pi status                  # show current connection status
```

## CLI

Toilet-Pi includes a plain-text CLI for discovery, model/thinking control, tracked prompt dispatch, settlement waits, and history:

```bash
npx toilet-pi login --server https://toilet.example.com
npx toilet-pi hosts
npx toilet-pi sessions
npx toilet-pi history SESSION --last 6
npx toilet-pi send SESSION "Run the tests" --wait
npx toilet-pi logout
```

`login` prompts for the admin token without echoing it and saves a server-bound session cookie (not the admin secret) to `~/.pi/agent/toilet-pi-auth.json`. Environment variables also support short-lived, host/session-scoped orchestrator tokens (`TOILET_PI_ORCHESTRATOR_TOKEN`).

See [docs/cli.md](docs/cli.md) for all commands, exit codes, scoped token issuance, and protocol guarantees.

## Adding another computer

1. Clone the repo and run `npm run setup` (only needed if you plan to run `npm run supervisor` or `optchat` locally; Pi/OMP/OpenCode/Claude Code extensions can be installed directly).
2. Install your agent's extension/plugin as shown in step 4.
3. Open **Machine setup** in the web UI and generate a fresh machine connect URL for this computer.
4. Run `/toilet-pi setup <machine-url>` (or configure the Claude Code plugin).
5. Keep a connected agent running, or start `npm run supervisor` for inactive Pi/OMP session discovery and resume.

## Cloudflare Workers deployment

Generate a strong server token:

```bash
node --input-type=module -e "import { randomBytes } from 'node:crypto'; console.log(randomBytes(32).toString('base64url'))"
```

Store it as a Wrangler secret and deploy:

```bash
cd server
npx wrangler login
npx wrangler secret put TOILET_PI_SERVER_TOKEN
cd ..
npm run deploy
```

Open `https://your-worker.workers.dev/#token=YOUR_SERVER_TOKEN` in your browser, then use **Machine setup** in the web UI to generate machine connect URLs for your computers.

## Configuration

Common environment variables:

| Variable | Purpose |
| --- | --- |
| `PORT` | Local Node server port (default: `3457`) |
| `HOST` | Local Node server bind address |
| `TOILET_PI_PUBLIC_URL` | Public URL override for the Node server |
| `TOILET_PI_TRUST_PROXY` | Set to `1` behind a reverse proxy for `X-Forwarded-Proto` |
| `TOILET_PI_SERVER_TOKEN` | Fixed admin token instead of the generated local token |
| `TOILET_PI_PRINT_ADMIN_URL` | Set to `1` to print the Admin login URL on non-TTY/non-localhost starts |
| `TOILET_PI_HOST_ID` | Custom machine identifier (default: OS hostname) |
| `TOILET_PI_SERVER_URL` | Machine connect URL override (overrides `toilet-pi.json`) |
| `TOILET_PI_SESSION_DIR` | Custom Pi session directory |
| `TOILET_PI_OMP_SESSION_DIR` | Custom OMP session directory |
| `TOILET_PI_PI_COMMAND` | Executable path or name used to launch Pi |
| `TOILET_PI_OMP_COMMAND` | Executable path or name used to launch OMP |
| `TOILET_PI_DEFAULT_RUNTIME` | Supervisor default for brand-new sessions (`pi` or `omp`; default `pi`) |
| `TOILET_PI_DISABLE_LAUNCH` | Set to `1` to disable launching child sessions from a connected runner |
| `PI_CODING_AGENT_DIR` | Override Pi's agent directory (default: `~/.pi/agent`) |
| `OMP_CODING_AGENT_DIR` | Supervisor override for OMP's agent directory (default: `~/.omp/agent`) |

## Troubleshooting

- **Machine not visible:** Keep at least one connected agent running on that machine, or run `npm run supervisor`.
- **New session won't start:** Confirm the server and launcher are up to date, the target folder is an existing absolute path, and the `pi`/`omp` binary (or `TOILET_PI_*_COMMAND`) is available to the launcher. For OpenCode, select a launcher already in the target directory.
- **Interactive session not visible:** Check `pi list` / `omp plugin list` (or `opencode.json`), then restart or `/reload`.
- **Inactive session won't resume:** `npm run supervisor` must be connected on that machine.
- **Wrong server configured:** Re-run `/toilet-pi setup` with a fresh URL from **Machine setup**.
- **Remote access fails:** Use HTTPS/WSS outside your local network.
- **Keeping Pi OAuth tokens fresh on headless machines:** See [scripts/pi-refresh-auth.md](scripts/pi-refresh-auth.md).

## Security and persistence

Treat the Admin login URL, server token, machine connect URLs, `~/.pi/agent/toilet-pi-auth.json`, and orchestrator tokens as secrets. Use HTTPS/WSS for remote deployments, and prefer short-lived, host/session-scoped orchestrator tokens for automation ([docs/cli.md#scoped-orchestrator-tokens](docs/cli.md#scoped-orchestrator-tokens)). Scopes restrict hub API operations, they are not an agent/tool sandbox.

Server state is held in memory and rebuilt automatically as machines and sessions reconnect. Session transcripts stay on their original computers.

## Documentation

- [Architecture & implementation](docs/architecture.md)
- [CLI & orchestration protocol](docs/cli.md)
- [Claude Code plugin](.claude-plugin/README.md)
- [ACP agents](docs/acp.md)
- [Optchat durable agent](optchat/README.md)
- [Scheduled Pi OAuth refresh](scripts/pi-refresh-auth.md)

## License

MPL-2.0
