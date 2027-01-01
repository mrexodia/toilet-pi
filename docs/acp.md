# ACP agents

Toilet-Pi can run a coding agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com) and mirror its conversation to your Toilet-Pi server.

```bash
toilet-pi agy                                       # Antigravity in this terminal and on the web
toilet-pi agy --continue                            # carry on with the latest conversation in this directory
toilet-pi agy --resume                              # choose an earlier one
toilet-pi agy --model gemini-helium --effort low
toilet-pi agy --headless                            # web only, until Ctrl+C
toilet-pi agy -- --sandbox                          # arguments for the agent itself
toilet-pi acp -- my-agent --acp                     # any other ACP agent
```

`agy` runs with `--dangerously-skip-permissions`, so it edits files and runs commands in any folder without asking. To approve each action instead, start it with `toilet-pi acp -- agy acp`. Its "Do you trust this folder?" question only exists in its own terminal UI, not over ACP.

`agy`, `opencode`, and `omp` have commands of their own; `toilet-pi acp` runs any other agent by its command, after `--`. `toilet-pi acp --help` lists all options.

The connection to the server uses the connect URL saved by `/toilet-pi setup` in Pi, or `TOILET_PI_SERVER_URL`. The chat works without a server; `--no-hub` never connects.

## Terminal

| Key | Action |
| --- | --- |
| Enter | Send. While `agy` works, the message joins what it is doing; other agents get it after their turn |
| Shift+Enter, Ctrl+J | New line |
| Esc | Stop the agent; messages you had queued return to the input |
| Ctrl+V, Alt+V | Paste an image from the clipboard. Windows Terminal keeps Ctrl+V for text, so use Alt+V there |
| @ | Complete a file name from anywhere below the folder; needs [`fd`](https://github.com/sharkdp/fd), like Pi |
| Tab | Complete a path |
| Alt+Up | Take queued messages back to edit them |
| Ctrl+O | Full or short tool output and thinking |
| Shift+Tab | Next thinking level |
| Ctrl+L | Choose the model |
| Ctrl+C | Clear the input; twice to quit |

`/model`, `/thinking`, `/mode`, `/new`, `/resume`, `/login`, `/keys`, and `/quit` belong to the chat. Other slash commands go to the agent, and the ones it announces are completed.

Completing a file inserts its path; the file itself is not attached, and the agent reads it if it needs to. A pasted image is sent when its `[image #1]` marker is still in the message.

If the agent is not signed in, the chat first asks how to sign in; `/login` opens the same list later. Some methods open the browser, others run the agent's own sign-in in this terminal and then return to the conversation. Without the chat (`--headless`), sign in with the agent itself first.

A permission prompt can be answered in the terminal or on the web; the first answer counts. On the web, reply `yes`, `no`, or `always` (when offered), with the ID shown when several prompts are open.

When the agent asks questions, the terminal shows them one at a time: choose with the arrow keys or a number, or type your own words where the agent allows it. With several questions you see all answers before they are sent, and ← goes back. On the web, reply with the number of an option or your own words; for several questions, start each answer with the number of its question, such as `1: 2, 2: something else`. `skip` leaves them unanswered. In an editor, they only appear if the editor supports ACP elicitation forms; otherwise agents such as `agy` print them and wait for your next message.

## New sessions from the web

With an ACP session selected, **+** starts the same agent in the folder you enter, with the same command and arguments. So a session started from `toilet-pi agy` does not ask for permission either. It has no terminal, keeps running when the first session ends, and stops when you close it on the web. To pick it up in a terminal afterwards, use `--resume` in its folder.

- The agent must be signed in, and any file named in its arguments needs a full path.
- From the Projects tab, the server uses the machine's supervisor or any connected session that can start new ones, which may be an ACP session.
- `TOILET_PI_DISABLE_LAUNCH=1` turns this off.

## Tern and editors

When its stdin and stdout are pipes, the same command is an ACP agent. Anything that can start a custom ACP agent can use it, and the web sees that conversation too. For [Tern](https://github.com/stencil-hq/tern), add this to its settings and run `tern acp toilet-agy`:

```json
{
  "agents": {
    "custom": [
      { "id": "toilet-agy", "name": "agy via Toilet-Pi", "command": "toilet-pi", "args": ["agy"] }
    ]
  }
}
```

On Windows, use `node` as the command and the full path of `cli/toilet-pi.js` as the first argument if the command is not found. If an editor opens several conversations in one process, only the first is mirrored.

## Limits

- The web cannot reopen closed ACP sessions.
- The web shows a pasted image only as `[image #1]`.
- Do not open one conversation in two programs at once: agents do not notice, and its history splits.
