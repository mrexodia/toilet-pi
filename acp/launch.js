/** Starts the agent of a running session once more, in another folder and only on the web. */

import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../cli/toilet-pi.js", import.meta.url));
const LAUNCH_ID = "TOILET_PI_ACP_LAUNCH_ID";

/** The launch this process answers. Forgotten once read, so that nothing the agent runs can answer it too. */
export function takeLaunchId(env = process.env) {
  const id = env[LAUNCH_ID] || null;
  delete env[LAUNCH_ID];
  return id;
}

/**
 * The new process does not depend on this one and outlives it.
 * @param {{ command: string, args: string[], cwd: string, launchId: string, url?: string, onFailed: (error: Error) => void }} options `onFailed` when it stops with an error, at any time
 */
export async function launchAgent({ command, args, cwd, launchId, url, onFailed }) {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd) || cwd.length > 4096 || cwd.includes("\0") || /^(\\\\|\/\/)/.test(cwd)) throw new Error("The folder must be an absolute path on this machine");
  if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw new Error("The folder does not exist or is not accessible");
  // A command given as a path was relative to where we were started.
  const program = /[\\/]/.test(command) ? path.resolve(command) : command;
  const child = spawn(process.execPath, [CLI, "acp", "--headless", "--", program, ...args], {
    cwd, detached: true, windowsHide: true, stdio: "ignore", env: { ...process.env, ...(url ? { TOILET_PI_SERVER_URL: url } : {}), [LAUNCH_ID]: launchId },
  });
  child.once("error", onFailed);
  child.once("exit", (code) => { if (code !== 0) onFailed(new Error(`The new ${path.basename(command)} session stopped (exit code ${code})`)); });
  child.unref();
  return child;
}
