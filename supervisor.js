import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import {
  buildConnectUrl,
  parseToiletPiInput,
  readToiletPiConfig,
  redactUrlTokens,
} from "./toilet-pi-config.js";
import { readSessionSnapshot, readSessionHistory } from "./session-scanner.js";
import {
  buildRunnerInvocation,
  getConfigAgentDirs,
  resolveSupervisorRuntimeConfig,
  scanSupervisorSessions,
  selectSupervisorTarget,
} from "./supervisor-runtime.js";
import { spawnRuntimeCommand } from "./runtime-process.js";
import { createRunnerSocketFactory } from "./runner-socket.js";

function parseBoundedIntEnv(value, fallback, min = 1) {
  const parsed = Number.parseInt(value || "", 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}

const HOST_ID = process.env.TOILET_PI_HOST_ID || os.hostname();
const RUNTIME_CONFIG = resolveSupervisorRuntimeConfig();
const CONFIG_AGENT_DIRS = getConfigAgentDirs(RUNTIME_CONFIG);
const SCAN_INTERVAL_MS = parseBoundedIntEnv(
  process.env.TOILET_PI_SCAN_INTERVAL_MS,
  15000,
  1000,
);
const EXTENSION_PATH =
  process.env.TOILET_PI_EXTENSION_PATH ||
  fileURLToPath(new URL("./toilet-pi.ts", import.meta.url));
const PROJECT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CHILD_SHUTDOWN_GRACE_MS = parseBoundedIntEnv(
  process.env.TOILET_PI_CHILD_SHUTDOWN_GRACE_MS,
  3000,
  100,
);
const CHILD_SHUTDOWN_FORCE_MS = parseBoundedIntEnv(
  process.env.TOILET_PI_CHILD_SHUTDOWN_FORCE_MS,
  8000,
  CHILD_SHUTDOWN_GRACE_MS,
);
const USE_PROCESS_GROUPS = process.platform !== "win32";
const WS_PING_INTERVAL_MS = 25_000;
const WS_PONG_TIMEOUT_MS = 10_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

const children = new Map();
const catalogSessionsByGuid = new Map();
let ws = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let pongTimeout = null;
let reconnectAttempt = 0;
let connectedAt = 0;
let connectGeneration = 0;
let pendingCatalogScan = null;
let shuttingDown = false;
let catalogTimer = null;
let shutdownForceTimer = null;
let shutdownExitTimer = null;
let shutdownFinished = false;
let currentConnectUrl = null;
let historyReads = 0;

function log(message) {
  console.log(`[supervisor ${HOST_ID}] ${redactUrlTokens(message)}`);
}

const createSocket = createRunnerSocketFactory({
  log: (text) => log(`WebSocket ${text}`),
});

function isOpen(socket) {
  return socket?.readyState === WebSocket.OPEN;
}

function isPathInsideDir(rootDir, candidatePath) {
  const relative = path.relative(path.resolve(rootDir), path.resolve(candidatePath));
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export function isValidSupervisorCwdSyntax(cwd) {
  return (
    typeof cwd === "string" &&
    cwd.length > 0 &&
    cwd.length <= 4096 &&
    !cwd.includes("\0") &&
    !/^(\\\\|\/\/)/.test(cwd) &&
    path.isAbsolute(cwd)
  );
}

export async function isRealpathInsideTargets(candidateFile, targets) {
  if (typeof candidateFile !== "string" || !candidateFile || /[\r\n\0]/.test(candidateFile)) {
    return null;
  }
  let realFile;
  try {
    realFile = await realpath(candidateFile);
  } catch {
    return null;
  }
  for (const target of targets) {
    let realDir;
    try {
      realDir = await realpath(target.sessionDir);
    } catch {
      continue;
    }
    if (isPathInsideDir(realDir, realFile)) {
      return { sessionFile: realFile, target };
    }
  }
  return null;
}

async function resolveAllowedSessionFile(sessionGuid) {
  if (
    typeof sessionGuid !== "string" ||
    !sessionGuid.trim() ||
    /[\r\n\0]/.test(sessionGuid)
  ) {
    return null;
  }
  let catalogSession = catalogSessionsByGuid.get(sessionGuid);
  if (!catalogSession) {
    await scanSessionCatalog();
    catalogSession = catalogSessionsByGuid.get(sessionGuid);
  }
  if (!catalogSession?.sessionFile) return null;
  const verified = await isRealpathInsideTargets(
    catalogSession.sessionFile,
    RUNTIME_CONFIG.targets,
  );
  if (!verified) return null;
  return { ...verified, catalogSession };
}

function send(message) {
  if (!isOpen(ws)) return false;
  try {
    ws.send(JSON.stringify(message));
    return true;
  } catch (error) {
    log(
      `socket send failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    try {
      ws.close();
    } catch {
      // Ignore.
    }
    return false;
  }
}

async function scanSessionCatalog() {
  if (!pendingCatalogScan) {
    pendingCatalogScan = (async () => {
      const sessions = await scanSupervisorSessions(RUNTIME_CONFIG);
      catalogSessionsByGuid.clear();
      for (const session of sessions) {
        catalogSessionsByGuid.set(session.sessionGuid, session);
      }
      return sessions;
    })().finally(() => {
      pendingCatalogScan = null;
    });
  }
  return pendingCatalogScan;
}

async function sendSessionCatalog() {
  const sessions = await scanSessionCatalog();
  const wireSessions = sessions.map((session) => {
    const wireSession = { ...session };
    delete wireSession.runtime;
    return wireSession;
  });
  send({
    type: "host_sessions",
    hostId: HOST_ID,
    sessions: wireSessions,
  });
}

function ensureCatalogTimer() {
  if (catalogTimer) return;
  catalogTimer = setInterval(() => {
    sendSessionCatalog().catch((error) => {
      log(`catalog scan failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, SCAN_INTERVAL_MS);
}

function clearCatalogTimer() {
  if (!catalogTimer) return;
  clearInterval(catalogTimer);
  catalogTimer = null;
}

function clearSocketHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (pongTimeout) {
    clearTimeout(pongTimeout);
    pongTimeout = null;
  }
}

function startSocketHeartbeat(socket) {
  clearSocketHeartbeat();
  socket.on("pong", () => {
    if (ws !== socket) return;
    if (pongTimeout) {
      clearTimeout(pongTimeout);
      pongTimeout = null;
    }
  });
  heartbeatTimer = setInterval(() => {
    if (ws !== socket || socket.readyState !== WebSocket.OPEN) {
      clearSocketHeartbeat();
      return;
    }
    try {
      socket.ping();
      if (pongTimeout) clearTimeout(pongTimeout);
      pongTimeout = setTimeout(() => {
        pongTimeout = null;
        if (ws !== socket) return;
        log("WebSocket heartbeat timed out; reconnecting");
        socket.terminate();
      }, WS_PONG_TIMEOUT_MS);
    } catch (error) {
      log(`WebSocket ping failed; terminating socket: ${error instanceof Error ? error.message : String(error)}`);
      socket.terminate();
    }
  }, WS_PING_INTERVAL_MS);
}

function scheduleReconnect(explicitDelayMs = null) {
  if (shuttingDown || reconnectTimer) return;
  let delayMs;
  if (typeof explicitDelayMs === "number" && Number.isFinite(explicitDelayMs) && explicitDelayMs > 0) {
    delayMs = explicitDelayMs;
  } else {
    const baseDelay = Math.min(
      MAX_RECONNECT_DELAY_MS,
      1000 * 2 ** Math.min(reconnectAttempt, 5),
    );
    delayMs = Math.round(baseDelay * (0.8 + Math.random() * 0.4));
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectAttempt += 1;
    connect().catch((error) => {
      log(`reconnect failed: ${error instanceof Error ? error.message : String(error)}`);
      scheduleReconnect();
    });
  }, delayMs);
}

async function loadConnectionConfig() {
  if (process.env.TOILET_PI_SERVER_URL) {
    try {
      return parseToiletPiInput(process.env.TOILET_PI_SERVER_URL);
    } catch {
      return null;
    }
  }

  for (const agentDir of CONFIG_AGENT_DIRS) {
    const config = await readToiletPiConfig(agentDir);
    if (config) return config;
  }
  return null;
}

async function connect() {
  if (shuttingDown) return;
  if (
    ws &&
    (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
  )
    return;

  const myGeneration = ++connectGeneration;
  const config = await loadConnectionConfig();
  if (shuttingDown || myGeneration !== connectGeneration) return;
  if (
    ws &&
    (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
  )
    return;

  if (!config) {
    currentConnectUrl = null;
    scheduleReconnect(5000);
    return;
  }

  currentConnectUrl = buildConnectUrl(config);
  log(`connecting to ${config.serverUrl}`);
  const socket = createSocket(currentConnectUrl);
  ws = socket;
  connectedAt = 0;

  socket.on("open", async () => {
    if (ws !== socket || shuttingDown) return;
    try {
      connectedAt = Date.now();
      startSocketHeartbeat(socket);
      log("connected");
      send({
        type: "hello",
        role: "host-supervisor",
        capabilities: ["history_v1"],
        hostId: HOST_ID,
        hostname: os.hostname(),
        platform: `${os.platform()} ${os.release()}`,
        pid: process.pid,
      });
      ensureCatalogTimer();
      await sendSessionCatalog();
    } catch (error) {
      log(`open handler failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  socket.on("message", async (data) => {
    if (ws !== socket) return;
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }

    try {
      if (message.type === "control_command" && message.operation === "history") {
        const response = { type: "control_response", requestId: message.requestId };
        if (historyReads >= 4) {
          send({ ...response, success: false, error: { code: "overloaded", message: "Too many history reads" } });
          return;
        }
        historyReads++;
        try {
          const resolved = await resolveAllowedSessionFile(message.sessionGuid);
          if (!resolved) throw new Error("Unknown session");
          const history = await readSessionHistory(resolved.sessionFile, {
            sessionGuid: message.sessionGuid,
            since: message.since,
            last: message.last ?? 100,
          });
          send({ ...response, success: true, data: { history } });
        } catch (error) {
          const code = ["cursor_not_found", "too_large"].includes(error?.code) ? error.code : "history_failed";
          send({
            ...response,
            success: false,
            error: {
              code,
              message:
                code === "cursor_not_found"
                  ? "Cursor absent from this branch; refresh history"
                  : "Could not read session history",
            },
          });
        } finally {
          historyReads--;
        }
        return;
      }

      if (message.type === "list_sessions") {
        await sendSessionCatalog();
        return;
      }

      if (message.type === "start_background_session") {
        try {
          await startBackgroundRunner(message);
        } catch {
          send({
            type: "runner_status",
            hostId: HOST_ID,
            requestId: message.requestId || null,
            sessionGuid: message.sessionGuid || null,
            status: "error",
            error: "Could not start background runner",
          });
        }
        return;
      }

      if (message.type === "read_session_snapshot") {
        await sendSessionSnapshot(message);
      }
    } catch (error) {
      log(`message handler failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  socket.on("close", (code, reason) => {
    if (ws !== socket) return;
    ws = null;
    clearSocketHeartbeat();
    const lifetimeMs = connectedAt ? Date.now() - connectedAt : 0;
    connectedAt = 0;
    if (lifetimeMs >= 30_000) reconnectAttempt = 0;
    const closeReason = reason ? reason.toString() : "";
    log(`disconnected (code=${code}, reason=${closeReason || "none"})`);
    if (shuttingDown) return;
    if (code === 1008 || closeReason === "replaced" || closeReason === "released") {
      log(`automatic reconnect stopped (code=${code}, reason=${closeReason || "none"})`);
      return;
    }
    scheduleReconnect();
  });

  socket.on("error", (error) => {
    if (ws === socket) log(`socket error: ${error.message}`);
  });
}

async function sendSessionSnapshot(message) {
  const sessionGuid =
    typeof message.sessionGuid === "string" && message.sessionGuid.trim()
      ? message.sessionGuid
      : null;

  const resolved = sessionGuid ? await resolveAllowedSessionFile(sessionGuid) : null;
  if (!resolved) {
    send({
      type: "session_snapshot_error",
      hostId: HOST_ID,
      sessionGuid,
      message: "Session file not found",
    });
    return;
  }

  try {
    const session = await readSessionSnapshot(resolved.sessionFile);
    if (!session) {
      send({
        type: "session_snapshot_error",
        hostId: HOST_ID,
        sessionGuid,
        message: "Failed to parse session history",
      });
      return;
    }

    send({
      type: "session_snapshot_data",
      hostId: HOST_ID,
      session,
    });
    return;
  } catch {
    send({
      type: "session_snapshot_error",
      hostId: HOST_ID,
      sessionGuid,
      message: "Failed to load session history",
    });
    return;
  }
}

async function startBackgroundRunner(message) {
  if (shuttingDown) return;

  const requestId = typeof message.requestId === "string" ? message.requestId : null;
  const createNew = !!message.createNew;
  const sessionGuid =
    typeof message.sessionGuid === "string" && message.sessionGuid.trim()
      ? message.sessionGuid
      : null;

  if (!createNew && !sessionGuid) {
    send({
      type: "runner_status",
      hostId: HOST_ID,
      sessionGuid: null,
      requestId,
      status: "error",
      error: "Missing session reference",
    });
    return;
  }

  if (sessionGuid && (/[\r\n\0]/.test(sessionGuid) || sessionGuid.startsWith("-"))) {
    send({
      type: "runner_status",
      hostId: HOST_ID,
      sessionGuid: null,
      requestId,
      status: "error",
      error: "Invalid session reference",
    });
    return;
  }

  const rawCwd = message.cwd == null ? PROJECT_DIR : message.cwd;
  if (!isValidSupervisorCwdSyntax(rawCwd)) {
    send({
      type: "runner_status",
      hostId: HOST_ID,
      sessionGuid,
      requestId,
      status: "error",
      error: "Invalid launch directory",
    });
    return;
  }

  const childKey = sessionGuid
    ? `session:${sessionGuid}`
    : `launch:${requestId || randomUUID()}`;
  const existing = children.get(childKey);

  if (
    existing &&
    (existing.starting ||
      (existing.child && existing.child.exitCode === null && !existing.child.killed))
  ) {
    log(`background runner already active for ${childKey}`);
    send({
      type: "runner_status",
      hostId: HOST_ID,
      sessionGuid,
      requestId,
      status: "already-running",
      pid: existing.child?.pid ?? null,
    });
    return;
  }

  // Reserve childKey synchronously before awaiting I/O to eliminate duplicate spawn races.
  const record = {
    starting: true,
    child: null,
    sessionGuid,
    requestId,
    createNew,
    useProcessGroup: USE_PROCESS_GROUPS,
  };
  children.set(childKey, record);

  const releaseReservation = () => {
    if (children.get(childKey) === record) {
      children.delete(childKey);
    }
    maybeFinishShutdown();
  };

  try {
    const cwdInfo = await stat(rawCwd).catch(() => null);
    if (!cwdInfo?.isDirectory()) {
      releaseReservation();
      send({
        type: "runner_status",
        hostId: HOST_ID,
        sessionGuid,
        requestId,
        status: "error",
        error: "Launch directory does not exist or is not accessible",
      });
      return;
    }

    let sessionRef = null;
    let resolvedSession = null;
    if (!createNew) {
      resolvedSession = await resolveAllowedSessionFile(sessionGuid);
      if (!resolvedSession) {
        releaseReservation();
        send({
          type: "runner_status",
          hostId: HOST_ID,
          sessionGuid,
          requestId,
          status: "error",
          error: "Session not found",
        });
        return;
      }
      sessionRef = resolvedSession.sessionFile;
      if (/[\r\n\0]/.test(sessionRef) || sessionRef.startsWith("-")) {
        releaseReservation();
        send({
          type: "runner_status",
          hostId: HOST_ID,
          sessionGuid,
          requestId,
          status: "error",
          error: "Invalid session reference",
        });
        return;
      }
    }

    if (shuttingDown) {
      releaseReservation();
      return;
    }

    const safeTargetMessage = {
      ...message,
      sessionGuid,
      sessionFile: resolvedSession?.sessionFile || undefined,
    };
    const target = selectSupervisorTarget(
      safeTargetMessage,
      RUNTIME_CONFIG,
      catalogSessionsByGuid,
    );
    const invocation = buildRunnerInvocation({
      target,
      extensionPath: EXTENSION_PATH,
      sessionRef,
      createNew,
    });

    log(
      `starting ${target.runtime} background runner (${createNew ? "new" : sessionGuid})`,
    );
    const childEnv = {
      ...process.env,
      TOILET_PI_SERVER_URL: currentConnectUrl || "",
      TOILET_PI_HOST_ID: HOST_ID,
      TOILET_PI_ROLE: "background",
      TOILET_PI_RUNNER_RUNTIME: target.runtime,
      TOILET_PI_PI_AGENT_DIR: RUNTIME_CONFIG.targets.find((t) => t.runtime === "pi").agentDir,
      [target.runtime === "omp" ? "TOILET_PI_OMP_SESSION_DIR" : "TOILET_PI_SESSION_DIR"]: target.sessionDir,
      TOILET_PI_LAUNCH_REQUEST_ID: requestId || "",
    };
    if (invocation.clearInheritedAgentDir) {
      delete childEnv.PI_CODING_AGENT_DIR;
    } else if (invocation.agentDirOverride) {
      childEnv.PI_CODING_AGENT_DIR = invocation.agentDirOverride;
    }

    const child = spawnRuntimeCommand(invocation.command, invocation.args, {
      cwd: rawCwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: USE_PROCESS_GROUPS,
      env: childEnv,
    });

    record.starting = false;
    record.child = child;
    child.stdin?.on("error", () => {});

    send({
      type: "runner_status",
      hostId: HOST_ID,
      sessionGuid,
      requestId,
      status: "starting",
      pid: child.pid,
    });

    child.stdout?.on("data", () => {
      // Drain RPC stdout so the child cannot block on a full pipe.
    });

    child.stderr?.on("data", (chunk) => {
      const text = chunk.toString().trim();
      if (text)
        log(`child ${sessionGuid || requestId || child.pid}: ${text}`);
    });

    child.on("error", (error) => {
      releaseReservation();
      log(
        `failed to start ${sessionGuid || requestId || child.pid}: ${error.message}`,
      );
      send({
        type: "runner_status",
        hostId: HOST_ID,
        sessionGuid,
        requestId,
        status: "error",
        error: "Could not start background runner",
      });
    });

    child.on("exit", (code, signal) => {
      releaseReservation();
      log(
        `background runner exited (${sessionGuid || requestId || child.pid}, code=${code}, signal=${signal})`,
      );
      send({
        type: "runner_status",
        hostId: HOST_ID,
        sessionGuid,
        requestId,
        status: "exited",
        code,
        signal,
      });
      sendSessionCatalog().catch((error) => {
        log(`catalog scan failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    });
  } catch (error) {
    releaseReservation();
    throw error;
  }
}

function signalChild(record, signal) {
  const child = record?.child;
  if (!child || child.exitCode !== null) return false;

  if (signal !== "SIGKILL") {
    try {
      child.stdin?.end();
    } catch {
      // Ignore.
    }
  }

  try {
    if (record.useProcessGroup && child.pid) {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
    return true;
  } catch {
    return false;
  }
}

function signalChildren(signal) {
  let activeChildren = 0;
  for (const [key, record] of children) {
    if (!record?.child || record.child.exitCode !== null) continue;
    activeChildren += 1;
    log(
      `${signal === "SIGTERM" ? "stopping" : "force killing"} background runner for ${key}`,
    );
    signalChild(record, signal);
  }
  return activeChildren;
}

function finishShutdown(exitCode) {
  if (shutdownFinished) return;
  shutdownFinished = true;
  if (shutdownForceTimer) clearTimeout(shutdownForceTimer);
  if (shutdownExitTimer) clearTimeout(shutdownExitTimer);
  process.exit(exitCode);
}

function maybeFinishShutdown() {
  if (!shuttingDown || shutdownFinished) return;
  if (children.size > 0) return;
  finishShutdown(0);
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  connectGeneration += 1;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  clearSocketHeartbeat();
  clearCatalogTimer();
  log(`${signal} received, shutting down`);
  if (ws) {
    const socket = ws;
    ws = null;
    try {
      socket.on("error", () => {});
      socket.close();
    } catch {
      // Ignore.
    }
  }

  const activeChildren = signalChildren("SIGTERM");
  if (activeChildren === 0 && children.size === 0) {
    finishShutdown(0);
    return;
  }

  shutdownForceTimer = setTimeout(() => {
    const remaining = signalChildren("SIGKILL");
    if (remaining > 0) {
      log(`forced shutdown for ${remaining} background runner(s)`);
    }
    maybeFinishShutdown();
  }, CHILD_SHUTDOWN_GRACE_MS);

  shutdownExitTimer = setTimeout(() => {
    if (children.size > 0) {
      log(`timed out waiting for ${children.size} background runner(s) to exit`);
      finishShutdown(1);
      return;
    }
    finishShutdown(0);
  }, CHILD_SHUTDOWN_FORCE_MS);
}

const isMainModule = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
})();

if (isMainModule) {
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  connect().catch((error) => {
    log(`initial connect failed: ${error instanceof Error ? error.message : String(error)}`);
    scheduleReconnect();
  });
}
