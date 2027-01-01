# Toilet-Pi agent

A long-running agent with a memory that never ends, built on
[`@earendil-works/pi-durable`](https://github.com/earendil-works/pi/tree/main/packages/durable), and driven through
Toilet-Pi like any other session: it shows up in the web UI and the CLI, takes prompts, steers other agents on the hub,
and gets their answers back as messages.

Its memory is the design of Victor Taelin's [optchat.md](https://gist.github.com/VictorTaelin/91837951a5ce5b38f341ec1ba1df6449): one chat that is logged forever,
compressed in the background into a binary tree of 512-byte summaries, and shown to the model as a 64-128 KB **view**
that covers the whole chat, recent lines fine and old ones coarse. The model zooms into a line when it needs more.
Nothing is ever compacted by hand and nothing is lost.

## Setup

```bash
cd toilet-pi
npm run optchat:setup        # installs pi-durable, pi-ai and pi-coding-agent under optchat/
```

Models and logins are pi's own: run `pi`, then `/login` for a Codex or Claude subscription, or add a provider to
`~/.pi/agent/models.json`. The agent uses pi's default model unless told otherwise.

Give the agent a directory of its own, and run the wizard there:

```bash
npm run optchat -- --home ~/optchat setup
```

It asks for the session's name on the hub (or none, so the hub shows the first message, as for any session), the turns' model and thinking level, the compactions' model and thinking
level (a fast, cheap model is right for the summaries), the machine connect URL if pi has none saved, and whether
to log in for the agent's own hub tools. The answers go to `optchat.json` in the home, and a starter
`instructions.md` is written there: it follows the system prompt in every call, so say who you are, how your files
are organized and how you want work done. The memory lives in `.optchat/` under the home, and the shell, read,
write and edit tools run there.

The model and thinking level can also be changed from Toilet-Pi while the agent runs (the web UI's picker, or
`toilet-pi model optchat provider/id --thinking high`), and the change is saved to `optchat.json`. The compactions'
model is only set in `optchat.json`, by the wizard or by hand. Changing pi's default provider does not replace
these saved choices: update both `model` and `compactor` when switching providers, or remove `compactor` to use
the turns' model for summaries. Startup checks both models' providers before resuming background work.
Failed summaries stay queued, but retry only after new transcript entries, a model/thinking change, or restart/reconfiguration—not on their own failure notifications.
If those failures block the tree and no calls can make progress, waiting for a turn or `compact` fails with a recovery
message instead of hanging. Fix the provider/credentials and restart or reconfigure; the transcript is kept intact.

The home can carry more, loaded once at start and never from pi's global directories:

- `.env`: `KEY=VALUE` lines put into the environment, for the shell, skills and extensions. Secrets stay out of
  `optchat.json` and out of the transcript, as long as commands name the variable rather than its value.
- `skills/<name>/SKILL.md`: pi-format skills (a `name` and a `description` in the frontmatter). The prompt lists
  them; the model reads one with its `read` tool when a task matches. A web search through Jina is a skill with
  one `curl` line and no code.
- `extensions/*.ts`: pi-durable extensions, for real tools, hooks and background tasks. A file exports either an
  extension object or a function that receives a kit (`defineExtension`, `defineTool`, `Type`, `defineTask`,
  `section`, `hook`, ..., plus `home` and `env`) and returns one, so it needs no imports of its own.

`.env` and `skills/` reload in place when files change; `extensions/` load at startup and when explicitly reloaded via
the agent's `reload` tool or `/reload` (so newly created extension files are not auto-executed on watch). The prompt
tells the agent how to write a skill or an extension for itself, so "add yourself a tool for X" works: it writes the
file, reloads, sees any error, and has the tool from its next step. A reload rewrites the cached prompt once.

## Run

```bash
npm run optchat -- --home ~/optchat                      # a local chat: each line you type is a turn
npm run optchat -- --home ~/optchat say "..."            # one turn
npm run optchat -- --home ~/optchat serve               # a session on the Toilet-Pi hub, until stopped
npm run optchat -- --home ~/optchat openai              # an OpenAI-compatible endpoint, for Open WebUI
npm run optchat -- --home ~/optchat status | view | zoom ID [N [AT]] | page [FILE] | compact | note "..."
npm run optchat -- --home ~/optchat viz                 # watch the memory being built, and see each request
```

`serve` connects with the machine connect URL that `/toilet-pi setup` saved in pi (or `TOILET_PI_SERVER_URL`), as an
interactive session, named by `optchat.json` or `--name` if you gave it a name. Then:

```bash
toilet-pi sessions
toilet-pi send optchat 'look into the flaky build' --wait
toilet-pi history optchat --last 6
```

Follow-up messages sent while Optchat is busy join the active turn as steering, rather than waiting for the
turn to finish. They reach the model after the current tool round (not in the middle of a model response).
When idle, a follow-up starts a normal turn.

For the agent's own tools that drive other sessions (`agents`, `agent_send`, `agent_history`, `agent_abort`,
`agent_resume`, `agent_new`), give it the CLI's saved login (`toilet-pi login`) or a scoped token in
`TOILET_PI_ORCHESTRATOR_TOKEN` with `TOILET_PI_CLI_SERVER`. A task sent with `agent_send` returns at once; a durable
reporter task waits for the other session to settle and posts its answer into the chat as a message starting
`[name] report`, which starts a turn. Temporary connection failures/timeouts are retried. If the hub has lost or expired
an input's tracking record (`unknown_input`), the reporter posts one outcome-unknown report and stops polling; it never
resends the original task. Check the target session's history before deciding whether to send new work. Restart Optchat
to load reporter fixes; existing waiting reporters resume from their saved checkpoints without a database migration.

`agent_new` can start a normal headless Pi or OMP in an existing absolute folder on any host with a connected launch-capable
Pi/OMP/Optchat runner; no supervisor or inactive-project scan is required. Bootstrap the first remote Pi over SSH inside
herdr/tmux/screen, then delegate through the hub. Children survive their launching session exiting and can launch more
children. The selected runtime and its provider credentials must exist on that host. A connected Optchat runner also advertises this
capability unless `TOILET_PI_DISABLE_LAUNCH=1`; children use their runtime's normal configuration, not Optchat's selected model.

The default child runtime is **Pi**, including for existing homes. Change it in the setup wizard or add
`"childRuntime": "omp"` to the home's `optchat.json` (merge this key into your existing settings). Override it for one
run with `--child-runtime omp` or `OPTCHAT_CHILD_RUNTIME=omp`; precedence is flag > environment > home > Pi.
The setting controls both children started by this connected runner and `agent_new` on remote hosts. `agent_new`
also accepts an optional `runtime: "pi" | "omp"` for a per-call override. Restart Optchat after editing the home setting;
its memory and other settings are preserved.
Inactive discovery/history/resume still require the optional supervisor. Scoped delegation needs `read`, `start`, and
`input`; `agent_new` cannot use a token restricted to pre-existing session IDs. See [supervisor-free launch](../docs/cli.md#new-sessions-without-a-supervisor).

Run `serve` as a service (systemd, launchd, Task Scheduler) so it is always up. One process owns a home directory at a
time; `status`, `view`, `zoom` and `page` only read the store and can run beside it.

### Open WebUI (or any OpenAI client)

```bash
OPTCHAT_OPENAI_KEY=... npm run optchat -- --home ~/helper openai [--port 8080] [--host 0.0.0.0]
```

serves `GET /v1/models` and `POST /v1/chat/completions`, streamed or not, instead of joining the hub. Every chat
in the client is the same agent with the same memory: only the newest user message of a request becomes a turn,
and the history the client resends is ignored (editing or regenerating an old message does not rewind anything).
A message sent while a turn runs steers it, and that request answers at once with a short note. Closing the
stream (Open WebUI's Stop button) aborts the turn.

While a turn runs, the stream carries:

- the answer as `delta.content`;
- thinking, and one line per tool call and its result, as `delta.reasoning_content`, which Open WebUI shows as a
  collapsible "Thought" block;
- a status line ("Running bash: wrangler deploy", "Organizing my memory…") as a top-level
  `event: {type: "status"}`, which Open WebUI shows under the message; other clients ignore it;
- `: ping` comments every 15 seconds, so long tool calls do not look idle.

Tool calls are never sent as `tool_calls`, because Open WebUI would try to run them itself.

Pictures in a message (`image_url` parts with `data:` URLs) are saved under `inbox/<date>/` in the home, and the
message tells the agent each file's path, so it can use the picture like any other file. If the turns' model takes
pictures, they are also attached to the turn, so the model sees them, and `read` on a saved picture shows it again
in a later turn (shrunk to fit, with Photon in a worker thread). Picture links (`https://...`) are passed
on as links. For documents, Open WebUI's own handling applies: it extracts the text and adds the relevant parts to
the message.

- The default host is `127.0.0.1`. Any other host needs `OPTCHAT_OPENAI_KEY` as a bearer key. The key is read
  from the process environment only, never from the home's `.env`, which the agent's own shell can read.
- The hub tools (`agents`, `agent_send`, ...) are off for this command unless `optchat.json` has
  `"hubTools": true`. The listed model id is `optchat`, or `"openaiModel"` in `optchat.json`.
- Open WebUI sends its background prompts (titles, tags, follow-ups) to the chat's model unless a **Task Model**
  is set (Admin → Settings → Interface, or `TASK_MODEL_EXTERNAL`). Set one to a cheap direct model. As a safety
  net, prompts starting `### Task:` are answered by the compactions' model, without memory or tools, and never
  become turns.
- In Open WebUI, add the endpoint under Admin → Connections → OpenAI (`http://<host>:8080/v1` and the key).
  Optionally wrap it under Workspace → Models with a friendly name and hide the raw entry.

`deploy/` sets this up in a container of its own, such as a Proxmox LXC running Debian or Ubuntu. Run
`bash deploy/install.sh` there as root. It installs Node 22, git, jq and wrangler, and clones the repository to
`/opt/toilet-pi`, with optchat's own `pi` linked as `/usr/local/bin/pi`. It creates the home `/root/helper`
from `examples/helper-home/` and writes `/etc/optchat/openai.env` with a random `OPTCHAT_OPENAI_KEY`. It then
installs the `optchat-openai` systemd service, which listens on port 8080. The agent's models are pi's: log in
with `pi` and `/login` (DeepSeek, Z.ai, ...). For a browser login on a headless container, open the link elsewhere
and paste the final redirect URL back into pi. Then run `setup` to pick the models. Run the
script again to update. The agent runs
as root on purpose: the container is its machine, and it installs what it needs. Because of that, it can read the
env file, so the container is the security boundary, not the key. The key is only removed from the agent's
process environment so that it does not show up in the shell by accident.

`examples/helper-home/` is a starting home for a personal assistant to someone who is not technical. It talks
without jargon, makes technical choices itself, and saves keys the user pastes into `.env`. It also adds its own
skills and tools as new needs come up. It starts with two skills: `websites` (live sites on Cloudflare Workers
with wrangler) and `openrouter` (AI features in those sites). Nothing in it needs filling in.

### Connection recovery

`serve` reconnects automatically with jittered exponential backoff and sends a fresh session hello, without replaying
submitted work. Each connection attempt has a 15-second deadline, including DNS, TCP, TLS and the WebSocket upgrade.
The live connection sends a ping every 25 seconds and reconnects if no pong arrives within 10 seconds.

Normal system DNS is always tried first. On a temporary `EAI_AGAIN` failure only, the runner can retry the address of
its last successfully opened connection to the same hostname, provided that connection opened or received a pong
within the last five minutes. This in-memory fallback expires while offline, does not help a cold start, and never
changes the URL hostname, TLS certificate verification, or system DNS settings. Permanent DNS errors are not masked.
Logs include fallback use, reconnect delay, connection lifetime, last-pong age and locally initiated terminations.

These measures improve recovery; they cannot prevent network outages or Cloudflare Durable Object resets. If DNS
failures continue, investigate the host's resolver, VPN and network. For fewer platform-driven resets, the existing
Node server on a stable always-on host is an alternative to the Cloudflare Worker (see [README](../README.md#quick-start));
WebSocket clients still need reconnect support in either deployment.

## See the memory

```bash
npm run optchat -- --home ~/optchat viz [--port 4777] [--host 127.0.0.1] [--no-open]
```

opens a local page over the home. It only reads (no lock, no writes), so it runs beside `serve` and follows it live.

- **Memory tree**: every node as it was built, one row per level, your messages colored by kind along the bottom.
  Lines in the view are bright, the compactor's view is underlined, running compactions pulse, failed ones are red.
  Hover a node for its summary and the real messages under it; click to pin it, zoom into its halves, and read them.
- **Timeline**: every commit to the memory, replayed exactly from the store (messages indexed, nodes built, views
  merged, turns frozen, failures folded into bursts). Play, step or scrub it; turns are purple, requests are dots.
- **What goes into the model**: colored blocks sized by bytes: the system prompt, tools, each view line, your message,
  and the run so far (thinking, tool calls and results). *Memory view* is the view at the playhead; *Rebuilt request*
  rebuilds a turn's first request from the store; *Recorded request* is a real call, exactly as it was sent.
- **Requests**: every turn and compaction call with tokens, cache hits and cost. *Full request…* opens the wire payload
  (after the cache layout), the provider-neutral context, a readable transcript, and the response, to copy or download.

The agent records each model request in `.optchat/requests.sqlite`, long strings stored once, oldest requests dropped
past `requestLogMB` (256 by default). It holds your messages and tool output like the transcript does; delete the file
any time, or set `"recordRequests": false` in `optchat.json`. Recording starts when the agent runs this version;
earlier history still plays from the store, without recorded requests. The page refuses non-local host names; with
`--host` it is reachable by anyone on that network.

Options and environment variables, each overriding `optchat.json` for one run:

| Option | Variable | Meaning |
|---|---|---|
| `--home DIR` | `OPTCHAT_HOME` | the agent's directory (default `~/.optchat-agent`) |
| `--model provider/id` | `OPTCHAT_MODEL` | the turns' model (default: pi's default) |
| `--compactor provider/id` | `OPTCHAT_COMPACTOR` | the compactions' model (default: the turns' model; a cheap one is fine) |
| `--thinking LEVEL` | `OPTCHAT_THINKING` | the turns' thinking level |
| `--compactor-thinking LEVEL` | | the compactions' thinking level |
| `--name NAME` | `OPTCHAT_NAME` | the session's name on the hub |
| `--child-runtime pi\|omp` | `OPTCHAT_CHILD_RUNTIME` | default runtime for new child sessions; Pi when absent |

## How it is built

For how Optchat fits into the broader Toilet-Pi hub and runner architecture, see [docs/architecture.md](../docs/architecture.md).

- `src/optchat/tree.ts`: the tree, the view and its merge order (the rollback push of optchat.md 3.1), as pure code.
- `src/optchat/docs.ts`: the memory's durable state as pi-durable documents: the chat state, one small document per
  message, one per built node.
- `src/optchat/compactor.ts`: the indexer that numbers transcript entries as messages, the pump that starts what is
  ready, and the `Build` task that makes one node with a model call, with retries and the "Too long" cut.
- `src/optchat/extension.ts`: the system prompt, the `zoom` and `date` tools, the hook that gives each request
  `[tools] [system] [view] [message]` with the view frozen for the run, and the hook that clips tool output.
- `src/optchat/cache.ts`: stable four-line view blocks for Anthropic Messages and explicitly capable OpenAI Responses
  models. API-key OpenAI calls get view breakpoints; ChatGPT-login calls get ordinary text blocks, without explicit
  cache fields that their auth path rejects. The compaction task is not explicitly marked. Each view merges on its own ceiling.
- `src/optchat/cache-flight.ts`: bounded coordination of background calls sharing a cold prefix. Followers wait only
  until the writer's provider response indicates prefill has finished (at most 10 seconds); each still makes its own
  request. Normal turns never wait on this coordinator. Failures/cancellation release waiters; only bounded, process-local
  hashes and short-lived scheduling hints are kept.
- `src/runner.ts`: the Toilet-Pi runner protocol, with the hub's input ids as durable request ids.
- `src/orchestrate.ts`: the hub tools and the reporter task.
- `src/openai.ts`: the OpenAI-compatible endpoint: the request parsing, the event-to-chunk mapping, the server.
- `src/host.ts`: pi's model runtime and settings, the Harness over SQLite, the coding tools.
- `src/requests.ts`: the request log: each call's context, wire payload and response, deduplicated and bounded.
- `src/viz/`: the visualizer: `store.ts` replays the chat document's revisions into frames, read-only, beside the
  agent; `segments.ts` splits a request into its parts; `server.ts` serves `ui/` on localhost.

What differs from the document, knowingly:

- Thoughts are never summarized and never shown, but they stay in the durable transcript, because providers need
  them back during a run's tool calls. The document never logs them at all.
- Explicit view caching targets Anthropic Messages and `openai-responses` models declaring
  `compat.supportsExplicitPromptCacheMode`. Direct OpenAI also requires known API-key auth: ChatGPT login (or unknown
  auth) uses ordinary stable text blocks and automatic caching instead. Codex, Azure, Completions and other protocols
  are unchanged. `cacheRetention: "none"` bypasses the adapter and coordinator.
- The compactions' model does not have to be the turns' model, so a compaction may not share the turns' cache entry.
- Pictures arrive only through the `openai` endpoint. They are saved as files under `inbox/`, and the model sees
  them during the turn they were sent in, if it takes pictures. The memory keeps only their paths: `zoom` shows no
  images, but `read` on a path shows the picture again. `zoom("Name")` into a subagent's log is absent; other agents are hub sessions reached through tools.

Compaction requests are text-only: they retain the system instructions and memory context but expose no callable tools.
The user-facing agent keeps all its tools. The 512-byte target, five attempts, shortest-answer fallback, tree and zoom
remain unchanged. The [compaction efficiency report](../docs/optchat-compaction-efficiency.md) explains the measurements,
changes and remaining live-validation limits. Restart the Optchat process to load these changes; existing summaries are
not regenerated. Request layout changes cause a one-time cold prefix; actual cache hits remain provider-dependent.

Every message is a transcript entry committed before it is shown. Every node, queue change and view change is a
commit on the same line. A compaction is a durable task: a crash resumes it. Tests: `npm run optchat:test`.

The [UniiChat comparison and regression-test report](../docs/optchat-unii-audit.md) records the upstream revision,
issues fixed, verified invariants, and remaining differences. Cache tests run offline; live billing/cache-hit rates
still depend on the provider, model, retention and workload.
