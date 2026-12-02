import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import {
  readToiletPiConfig,
  writeToiletPiConfig,
} from "../toilet-pi-config.js";
import {
  buildRunnerInvocation,
  resolveSupervisorRuntimeConfig,
  scanSupervisorSessions,
  selectSupervisorTarget,
  SUPERVISOR_RUNTIMES,
} from "../supervisor-runtime.js";
import {
  isRealpathInsideTargets,
  isValidSupervisorCwdSyntax,
} from "../supervisor.js";

function sessionRecord(id, timestamp) {
  return `${JSON.stringify({
    type: "session",
    id,
    cwd: `/projects/${id}`,
    timestamp,
  })}\n`;
}

async function writeSession(sessionDir, name, id, timestamp) {
  await mkdir(sessionDir, { recursive: true });
  const sessionFile = path.join(sessionDir, `${name}.jsonl`);
  await writeFile(sessionFile, sessionRecord(id, timestamp));
  return sessionFile;
}

test("resolves independent pi and OMP runtime targets", () => {
  const homeDir = path.join(tmpdir(), "toilet-pi-runtime-home");
  const config = resolveSupervisorRuntimeConfig({
    env: {
      PI_CODING_AGENT_DIR: "~/custom-pi",
      OMP_CODING_AGENT_DIR: "~/custom-omp",
      TOILET_PI_PI_COMMAND: "custom-pi",
      TOILET_PI_OMP_COMMAND: "custom-omp",
      TOILET_PI_DEFAULT_RUNTIME: "omp",
    },
    homeDir,
    platform: "win32",
  });

  assert.equal(config.defaultRuntime, SUPERVISOR_RUNTIMES.OMP);
  assert.deepEqual(config.targets, [
    {
      runtime: SUPERVISOR_RUNTIMES.PI,
      command: "custom-pi",
      agentDir: path.join(homeDir, "custom-pi"),
      agentDirOverride: true,
      sessionDir: path.join(homeDir, "custom-pi", "sessions"),
    },
    {
      runtime: SUPERVISOR_RUNTIMES.OMP,
      command: "custom-omp",
      agentDir: path.join(homeDir, "custom-omp"),
      agentDirOverride: true,
      sessionDir: path.join(homeDir, "custom-omp", "sessions"),
    },
  ]);
});

test("uses OMP's XDG data directory when it is active", () => {
  const homeDir = path.join(tmpdir(), "toilet-pi-xdg-home");
  const xdgDataHome = path.join(homeDir, "xdg-data");
  const xdgOmpRoot = path.join(xdgDataHome, "omp");
  const config = resolveSupervisorRuntimeConfig({
    env: { XDG_DATA_HOME: xdgDataHome },
    homeDir,
    platform: "linux",
    directoryExists: (candidate) => candidate === xdgOmpRoot,
  });

  const ompTarget = config.targets.find(
    (target) => target.runtime === SUPERVISOR_RUNTIMES.OMP,
  );
  assert.equal(ompTarget.sessionDir, path.join(xdgOmpRoot, "sessions"));
});

test("scans both runtimes and keeps the newest duplicate session", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "toilet-pi-runtimes-"));
  try {
    const piSessionDir = path.join(root, "pi-sessions");
    const ompSessionDir = path.join(root, "omp-sessions");
    await writeSession(piSessionDir, "pi", "pi-only", 1);
    await writeSession(ompSessionDir, "omp", "omp-only", 2);
    await writeSession(piSessionDir, "shared", "shared", 3);
    const newestSharedFile = await writeSession(
      ompSessionDir,
      "shared",
      "shared",
      4,
    );

    const sessions = await scanSupervisorSessions({
      defaultRuntime: SUPERVISOR_RUNTIMES.PI,
      targets: [
        {
          runtime: SUPERVISOR_RUNTIMES.PI,
          sessionDir: piSessionDir,
        },
        {
          runtime: SUPERVISOR_RUNTIMES.OMP,
          sessionDir: ompSessionDir,
        },
      ],
    });

    assert.deepEqual(
      sessions.map((session) => [session.sessionGuid, session.runtime]),
      [
        ["shared", SUPERVISOR_RUNTIMES.OMP],
        ["omp-only", SUPERVISOR_RUNTIMES.OMP],
        ["pi-only", SUPERVISOR_RUNTIMES.PI],
      ],
    );
    assert.equal(sessions[0].sessionFile, newestSharedFile);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("selects and builds the matching runtime invocation", () => {
  const homeDir = path.join(tmpdir(), "toilet-pi-launch-home");
  const config = resolveSupervisorRuntimeConfig({
    env: {},
    homeDir,
    platform: "win32",
  });
  const ompTarget = config.targets.find(
    (target) => target.runtime === SUPERVISOR_RUNTIMES.OMP,
  );
  const ompSessionFile = path.join(ompTarget.sessionDir, "project", "session.jsonl");
  const selected = selectSupervisorTarget(
    { sessionGuid: "omp-session", sessionFile: ompSessionFile },
    config,
  );
  const invocation = buildRunnerInvocation({
    target: selected,
    extensionPath: "C:/toilet-pi/toilet-pi.ts",
    sessionRef: ompSessionFile,
  });

  assert.equal(selected.runtime, SUPERVISOR_RUNTIMES.OMP);
  assert.equal(invocation.command, "omp");
  assert.deepEqual(invocation.args, [
    "--mode",
    "rpc",
    "-e",
    "C:/toilet-pi/toilet-pi.ts",
    "--session",
    ompSessionFile,
    "--session-dir",
    ompTarget.sessionDir,
  ]);
  assert.equal(invocation.clearInheritedAgentDir, true);
  assert.equal(invocation.agentDirOverride, null);
});

test("uses the configured default runtime for new sessions", () => {
  const config = resolveSupervisorRuntimeConfig({
    env: {
      TOILET_PI_DEFAULT_RUNTIME: "omp",
      OMP_CODING_AGENT_DIR: "C:/omp-agent",
    },
    platform: "win32",
  });
  const selected = selectSupervisorTarget({ createNew: true }, config);
  const invocation = buildRunnerInvocation({
    target: selected,
    extensionPath: "C:/toilet-pi/toilet-pi.ts",
    createNew: true,
  });

  assert.equal(selected.runtime, SUPERVISOR_RUNTIMES.OMP);
  assert.equal(invocation.command, "omp");
  assert.equal(invocation.agentDirOverride, "C:/omp-agent");
  assert.equal(invocation.clearInheritedAgentDir, false);
  assert.equal(invocation.args.includes("--session"), false);
});

test("reads machine configuration from an OMP agent directory", async () => {
  const ompAgentDir = await mkdtemp(path.join(tmpdir(), "toilet-pi-omp-agent-"));
  try {
    const expected = {
      serverUrl: "ws://127.0.0.1:3457/ws",
      token: "omp-token",
    };
    await writeToiletPiConfig(expected, ompAgentDir);
    assert.deepEqual(await readToiletPiConfig(ompAgentDir), expected);
  } finally {
    await rm(ompAgentDir, { recursive: true, force: true });
  }
});

test("supervisor validates cwd syntax (including Windows UNC rejection) and target realpaths", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "toilet-pi-sup-check-"));
  try {
    const allowedDir = path.join(root, "sessions");
    const outsideDir = path.join(root, "outside");
    await mkdir(allowedDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    const insideFile = path.join(allowedDir, "ok.jsonl");
    const outsideFile = path.join(outsideDir, "secret.jsonl");
    await writeFile(insideFile, "{}\n");
    await writeFile(outsideFile, "{}\n");

    assert.equal(isValidSupervisorCwdSyntax(root), true);
    assert.equal(isValidSupervisorCwdSyntax("relative/path"), false);
    assert.equal(isValidSupervisorCwdSyntax("\\\\server\\share"), false);
    assert.equal(isValidSupervisorCwdSyntax("\\\\?\\C:\\Windows"), false);
    assert.equal(isValidSupervisorCwdSyntax("//server/share"), false);
    assert.equal(isValidSupervisorCwdSyntax(`${root}\0evil`), false);

    const targets = [{ runtime: "pi", sessionDir: allowedDir }];
    assert.ok(await isRealpathInsideTargets(insideFile, targets));
    assert.equal(await isRealpathInsideTargets(outsideFile, targets), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("supervisor rejects arbitrary sessionFile snapshots, invalid cwds, and uncatalogued resumes end-to-end", { timeout: 10_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "toilet-pi-sup-e2e-"));
  const piSessionDir = path.join(root, "pi-sessions");
  const ompSessionDir = path.join(root, "omp-sessions");
  const outsideSecret = path.join(root, "outside-secret.jsonl");
  await mkdir(piSessionDir, { recursive: true });
  await mkdir(ompSessionDir, { recursive: true });
  await writeFile(
    outsideSecret,
    `${JSON.stringify({ type: "session", id: "outside-secret", cwd: root, timestamp: 1 })}\n`,
  );
  await writeSession(piSessionDir, "valid", "valid-session", 10);

  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const messages = [];
  let socket;
  server.on("connection", (ws) => {
    socket = ws;
    ws.on("message", (data) => messages.push(JSON.parse(String(data))));
  });

  const waitFor = async (predicate) => {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const hit = messages.find(predicate);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("Timed out waiting for supervisor message");
  };

  const supervisorScript = fileURLToPath(new URL("../supervisor.js", import.meta.url));
  const child = spawn(process.execPath, [supervisorScript], {
    env: {
      ...process.env,
      TOILET_PI_SERVER_URL: `ws://127.0.0.1:${server.address().port}/ws?token=sup-test`,
      TOILET_PI_SESSION_DIR: piSessionDir,
      TOILET_PI_OMP_SESSION_DIR: ompSessionDir,
      TOILET_PI_SCAN_INTERVAL_MS: "NaN",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await waitFor((m) => m.type === "host_sessions");

    // 1. Arbitrary sessionFile outside target sessionDir must be rejected with a static message.
    socket.send(JSON.stringify({
      type: "read_session_snapshot",
      sessionGuid: "outside-secret",
      sessionFile: outsideSecret,
    }));
    const snapErr = await waitFor(
      (m) => m.type === "session_snapshot_error" && m.sessionGuid === "outside-secret",
    );
    assert.equal(snapErr.message, "Session file not found");
    assert.equal(snapErr.message.includes(root), false);

    // 2. Valid catalogued sessionGuid snapshot succeeds (even without sessionFile).
    socket.send(JSON.stringify({
      type: "read_session_snapshot",
      sessionGuid: "valid-session",
    }));
    const snapOk = await waitFor(
      (m) => m.type === "session_snapshot_data" && m.session?.sessionGuid === "valid-session",
    );
    assert.equal(snapOk.session.sessionGuid, "valid-session");

    // 3. Invalid cwd (Windows UNC) is rejected without spawning.
    socket.send(JSON.stringify({
      type: "start_background_session",
      requestId: "req-unc",
      createNew: true,
      cwd: "\\\\evil-server\\share",
    }));
    const uncErr = await waitFor((m) => m.type === "runner_status" && m.requestId === "req-unc");
    assert.equal(uncErr.status, "error");

    // 4. Flag-like sessionGuid or uncatalogued arbitrary sessionFile is rejected.
    socket.send(JSON.stringify({
      type: "start_background_session",
      requestId: "req-flag",
      createNew: false,
      sessionGuid: "--malicious",
      sessionFile: outsideSecret,
    }));
    const flagErr = await waitFor((m) => m.type === "runner_status" && m.requestId === "req-flag");
    assert.equal(flagErr.status, "error");

    socket.send(JSON.stringify({
      type: "start_background_session",
      requestId: "req-outside",
      createNew: false,
      sessionGuid: "outside-secret",
      sessionFile: outsideSecret,
    }));
    const outsideErr = await waitFor((m) => m.type === "runner_status" && m.requestId === "req-outside");
    assert.equal(outsideErr.status, "error");
  } finally {
    child.kill();
    await once(child, "exit").catch(() => {});
    for (const client of server.clients) client.terminate();
    await new Promise((r) => server.close(r));
    await rm(root, { recursive: true, force: true });
  }
});
