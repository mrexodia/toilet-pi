/** `toilet-pi acp`: run any ACP agent in this terminal, in an editor or in the background, and on the web. */

import { stat } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { readToiletPiConfig } from "../toilet-pi-config.js";
import { HubRunner } from "./hub.js";
import { AcpSession } from "./session.js";

/**
 * Agents whose ACP mode has been tried with this command. agy runs without permission prompts; its question whether
 * to trust a folder belongs to its own terminal UI and does not exist over ACP.
 */
const AGENTS = { agy: ["agy", "acp", "--dangerously-skip-permissions"], opencode: ["opencode", "acp"], omp: ["omp", "acp"] };

export const ACP_HELP = `Usage: toilet-pi acp AGENT [OPTIONS] [-- AGENT-ARGUMENTS]
       toilet-pi acp [OPTIONS] -- COMMAND [ARGUMENTS]

Runs a coding agent that speaks ACP (Agent Client Protocol) and shows it on your Toilet-Pi server.
agy runs with --dangerously-skip-permissions; to be asked instead, use: toilet-pi acp -- agy acp
AGENT is ${Object.keys(AGENTS).join(", ")}; any other ACP agent works by its command, after "--".

  --cwd PATH         Work in PATH instead of the current directory
  -c, --continue     Continue the latest conversation in this directory
  -r, --resume [ID]  Reopen a conversation; without ID, choose from a list
  --model MODEL      Start with this model
  --effort LEVEL     Start with this thinking level
  --mode MODE        Start in this mode, such as plan
  --headless         No interface here; use it from the web until Ctrl+C
  --no-hub           Stay off the Toilet-Pi server

In a terminal this opens a chat. Started by an editor (stdin and stdout piped) it is an ACP agent itself.
The server comes from \`/toilet-pi setup\` in Pi, or TOILET_PI_SERVER_URL.

Examples:
  toilet-pi acp agy
  toilet-pi acp agy --model gemini-helium --effort low
  toilet-pi acp agy --continue
  toilet-pi acp -- my-agent --acp
`;

const usage = (message) => Object.assign(new Error(message), { exitCode: 2 });

export function parseAcpArgs(argv) {
  const separator = argv.indexOf("--");
  const own = separator < 0 ? [...argv] : argv.slice(0, separator);
  const rest = separator < 0 ? [] : argv.slice(separator + 1);
  // parseArgs has no options with an optional value.
  const resume = own.findIndex((arg) => arg === "--resume" || arg === "-r");
  let pick = false;
  if (resume >= 0 && (own[resume + 1] === undefined || own[resume + 1].startsWith("-"))) {
    pick = true;
    own.splice(resume, 1);
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: own, allowPositionals: true,
      options: {
        cwd: { type: "string" }, continue: { type: "boolean", short: "c" }, resume: { type: "string", short: "r" }, model: { type: "string" },
        effort: { type: "string" }, mode: { type: "string" }, headless: { type: "boolean" }, "no-hub": { type: "boolean" }, help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    throw usage(error.message);
  }
  const { values, positionals } = parsed;
  if (values.help || argv.length === 0) return { help: true };
  const [name, ...extra] = positionals;
  if (extra.length > 0) throw usage(`Unexpected argument: ${extra[0]}. Arguments for the agent go after "--".`);
  let command, args, label;
  if (name === undefined) {
    if (rest.length === 0) throw usage(`Name an agent (${Object.keys(AGENTS).join(", ")}), or give its command after "--".`);
    [command, ...args] = rest;
    label = path.basename(command).replace(/\.(exe|cmd|bat|js)$/i, "");
  } else {
    if (!Object.hasOwn(AGENTS, name)) throw usage(`Unknown agent "${name}". Known: ${Object.keys(AGENTS).join(", ")}. For another one, give its ACP command: toilet-pi acp -- ${name} ...`);
    [command, ...args] = [...AGENTS[name], ...rest];
    label = name;
  }
  if ((values.continue ? 1 : 0) + (values.resume !== undefined || pick ? 1 : 0) > 1) throw usage("Use either --continue or --resume.");
  if (values.headless && values["no-hub"]) throw usage("--headless needs the Toilet-Pi server; drop --no-hub.");
  return {
    agent: { name: label, command, args, cwd: path.resolve(values.cwd ?? ".") }, resume: values.resume ?? null, pick, latest: values.continue === true,
    settings: { model: values.model, effort: values.effort, mode: values.mode }, headless: values.headless === true, hub: !values["no-hub"],
    // For telling the user how to come back; only known agents have a short command.
    label: name === undefined ? null : `toilet-pi acp ${name}`,
  };
}

/** Our own "connection closed" has the same code. */
export const needsSignIn = (error) => error?.code === -32000 && /auth|sign|log ?in|credential/i.test(error.message);

export function explain(error, name) {
  return needsSignIn(error) ? new Error(`${name} is not signed in. Run ${name} on its own once to sign in, then try again. (${error.message})`) : error;
}

/** Start the agent and its first conversation. `choose` picks one from a list; `signIn` says whether it is worth trying again. */
export async function openSession(options, choose = null, signIn = null) {
  const session = new AcpSession(options.agent);
  const signedIn = async (action) => {
    for (;;) {
      try { return await action(); } catch (error) { if (!signIn || !needsSignIn(error) || !await signIn(session)) throw error; }
    }
  };
  try {
    await session.start();
    let sessionId = options.resume;
    if (options.latest || options.pick) {
      const sessions = await signedIn(() => session.list());
      if (sessions.length === 0) throw new Error(`${options.agent.name} has no earlier conversations in ${options.agent.cwd}`);
      sessionId = options.latest ? sessions[0].sessionId : choose ? await choose(sessions, session) : null;
      if (options.pick && !choose) throw usage("--resume needs a conversation ID here.");
    }
    await signedIn(() => session.open({ sessionId }));
    await session.configure(options.settings);
    return session;
  } catch (error) {
    await session.close();
    throw explain(error, options.agent.name);
  }
}

/** Resolves with why we should stop. */
function untilStopped(session, hub) {
  return new Promise((resolve) => {
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => resolve("signal"));
    hub.onTerminate = () => resolve("terminated from the web");
    session.once("closed", () => resolve("agent"));
  });
}

async function runHeadless(options, log) {
  if (!process.env.TOILET_PI_SERVER_URL && await readToiletPiConfig() === null) throw new Error("No Toilet-Pi server is set up. Run `/toilet-pi setup` in Pi, or set TOILET_PI_SERVER_URL.");
  const session = await openSession(options);
  const hub = new HubRunner({ session, log });
  hub.onStatus = (status) => log(status === "online" ? `${options.agent.name} is on the web: ${session.cwd}` : `Toilet-Pi server: ${status}`);
  const stopped = untilStopped(session, hub);
  await hub.start();
  const reason = await stopped;
  hub.stop();
  await session.close();
  if (reason !== "agent") return 0;
  log(`${options.agent.name} stopped${session.stderr ? `: ${session.stderr}` : ""}`);
  return 1;
}

export async function runAcp(argv) {
  const log = (text) => process.stderr.write(`toilet-pi: ${text}\n`);
  try {
    const options = parseAcpArgs(argv);
    if (options.help) {
      process.stdout.write(ACP_HELP);
      return 0;
    }
    if (!(await stat(options.agent.cwd).catch(() => null))?.isDirectory()) throw usage(`Not a directory: ${options.agent.cwd}`);
    if (options.headless) return await runHeadless(options, log);
    if (process.stdin.isTTY && process.stdout.isTTY) return await (await import("./tui.js")).runTui(options);
    if (process.stdin.isTTY || process.stdout.isTTY) throw usage("Run this in a terminal, or use --headless.");
    const { EditorFront } = await import("./stdio.js");
    return await new EditorFront({ agent: options.agent, hub: options.hub ? {} : null, settings: options.settings, log }).done;
  } catch (error) {
    log(error.message);
    return error.exitCode ?? 1;
  }
}
