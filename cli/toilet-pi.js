#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "acp") {
  const { runAcp } = await import("../acp/main.js");
  // Agents and terminals can leave handles behind that would keep this process alive.
  process.exit(await runAcp(args.slice(1)));
}
const { runCli } = await import("./main.js");
process.exitCode = await runCli(args);
