// One process per headless Pi/OMP, not a host supervisor. Holding RPC stdin open lets the agent outlive its
// launching session, /reload and SSH terminal. The shared extension owns hub connectivity/shutdown; no scans.
import { spawn } from "node:child_process";
import path from "node:path";
import { spawnRuntimeCommand } from "./runtime-process.js";

let child;
let stopping = false;
const configurationTimeout = setTimeout(() => process.exit(1), 10_000);
function reply(message) {
  if (process.connected) process.send(message, () => {});
}
function forceKillChild() {
  if (!child || child.exitCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    try {
      const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
      const taskkill = path.join(systemRoot, "System32", "taskkill.exe");
      const killer = spawn(taskkill, ["/pid", String(child.pid), "/t", "/f"], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try { child.kill(); } catch {}
      });
      killer.unref();
      return;
    } catch {
      // Fall through to child.kill().
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore if already exited.
  }
}
function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(configurationTimeout);
  if (!child) {
    if (process.connected) process.disconnect();
    process.exit(1);
    return;
  }
  try { child.stdin?.end(); } catch {}
  const force = setTimeout(forceKillChild, 5000);
  force.unref();
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.once("message", config => {
  if (stopping) return;
  clearTimeout(configurationTimeout);
  if (typeof config?.command !== "string" || !Array.isArray(config.args) || !config.args.every(a => typeof a === "string")) {
    reply({ status: "error" }); process.exitCode = 1;
    if (process.connected) process.disconnect();
    return;
  }
  try {
    child = spawnRuntimeCommand(config.command, config.args, { cwd: process.cwd(), env: process.env,
      windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.on("error", () => {});
    child.once("spawn", () => reply({ status: "started", pid: child.pid }));
    child.once("error", () => {
      reply({ status: "error" }); process.exitCode = 1;
      if (process.connected) process.disconnect();
    });
    child.once("exit", code => {
      child.stdin.destroy();
      process.exitCode = code ?? 1;
      if (process.connected) process.disconnect();
    });
  } catch {
    reply({ status: "error" }); process.exitCode = 1;
    if (process.connected) process.disconnect();
  }
});
