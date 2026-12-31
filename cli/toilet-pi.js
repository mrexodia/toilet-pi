#!/usr/bin/env node
import { AGENTS } from "../acp/agents.js";

const args = process.argv.slice(2);
const agent = Object.hasOwn(AGENTS, args[0] ?? "") ? args[0] : null;
if (agent || args[0] === "acp") {
  const { runAcp } = await import("../acp/main.js");
  // Agents and terminals can leave handles behind that would keep this process alive.
  process.exit(await runAcp(args.slice(1), agent));
}
const { runCli } = await import("./main.js");
process.exitCode = await runCli(args);
