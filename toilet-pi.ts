import os from "node:os";
import { fileURLToPath } from "node:url";
import { createBackgroundLauncher } from "./background-launcher.js";
import { supportsSettlementVersion } from "./settlement-version.js";
import { createModelController } from "./model-control.js";
import { createInputTracker } from "./input-tracker.js";
import { buildHistoryPage } from "./history-page.js";
import { createRunnerSocketFactory } from "./runner-socket.js";
import { detectRunnerRuntime } from "./runner-runtime.js";
import { WebSocket } from "ws";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  buildConnectUrl,
  parseToiletPiCommand,
  parseToiletPiInput,
  readToiletPiConfig,
  redactUrlTokens,
  TOILET_PI_COMMAND_USAGE,
  toBrowserBaseUrl,
  writeToiletPiConfig,
} from "./toilet-pi-config.js";

function parseNonNegativeIntEnv(value: string | undefined, fallback: number) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : fallback;
}

const HOST_ID = process.env.TOILET_PI_HOST_ID || os.hostname();
const ROLE =
  process.env.TOILET_PI_ROLE === "background" ? "background" : "interactive";
const REQUIRE_SERVER = ROLE === "background";
const STATUS_WIDGET_KEY = "toilet-pi:status-bar";
const LOG_HISTORY_MAX = parseNonNegativeIntEnv(
  process.env.TOILET_PI_LOG_LINES,
  4,
);
// Once the connection is healthy and stable, hide the status bar after this
// delay. Any new activity (connecting / disconnect / error / log) shows it again.
const STATUS_HIDE_DELAY_MS = parseNonNegativeIntEnv(
  process.env.TOILET_PI_STATUS_HIDE_MS,
  4000,
);
const LAUNCH_REQUEST_ID = process.env.TOILET_PI_LAUNCH_REQUEST_ID || null;
const MAX_SERVER_TEXT_BYTES = 50 * 1024;
const WS_PING_INTERVAL_MS = 25_000;
const WS_PONG_TIMEOUT_MS = 10_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const MAX_TRACKED_TOOL_CALLS = 256;
const MAX_SERVER_HISTORY_BYTES = Math.max(
  1024,
  parseNonNegativeIntEnv(process.env.TOILET_PI_HISTORY_BYTES, 4 * 1024 * 1024),
);
const SERVER_TEXT_TRUNCATION_SUFFIX = "\n... (truncated for toilet-pi at 50KB)";

interface ServerMessage {
  type: "input" | "abort" | "abort_and_release" | "terminate_session" | "session_request" | "control_command" | "start_background_session";
  hostId?: string;
  cwd?: string;
  createNew?: boolean;
  runtime?: "pi" | "omp";
  mode?: "prompt" | "steer" | "followUp";
  since?: string;
  last?: number;
  requestId?: string;
  sessionGuid?: string;
  operation?: "get_models" | "get_config" | "configure" | "send" | "abort" | "terminate" | "history";
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  text?: string;
  inputId?: string;
}

interface WebMessage {
  role: "user" | "assistant";
  timestamp?: number;
  text: string;
  thinkingText?: string;
  stopReason?: string;
  remoteInputId?: string;
}

interface WebToolResultMessage {
  role: "toolResult";
  timestamp?: number;
  toolCallId?: string;
  toolName: string;
  text: string;
  isError: boolean;
  args?: unknown;
  details?: unknown;
  durationMs?: number;
}

interface ToolCallInfo {
  toolCallId: string;
  toolName: string;
  args?: unknown;
  startedAt?: number;
  text?: string;
  details?: unknown;
  durationMs?: number;
}

type SanitizedMessage = WebMessage | WebToolResultMessage;

export default function (pi: ExtensionAPI) {
  let ws: WebSocket | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let pongTimeout: NodeJS.Timeout | null = null;
  let ctx: ExtensionContext | null = null;
  let currentSessionGuid: string | null = null;
  let lastStreamText: string | null = null;
  let lastThinkingText: string | null = null;
  let reconnectAttempt = 0;
  let connectedAt = 0;
  let lastPongAt = 0;
  let connectGeneration = 0;
  let lifecycleGeneration = 0;
  let shuttingDown = false;
  let releasing = false;
  let pendingAssistantAbortMessage = false;
  let sessionStatePoller: NodeJS.Timeout | null = null;
  let lastReportedSessionName: string | null = null;
  let lastReportedHasPendingMessages = false;
  let connectionConfig: { serverUrl: string; token: string } | null = null;
  let lastStatusText = "";
  let lastStatusConnected = false;
  let statusHideTimer: NodeJS.Timeout | null = null;
  let statusWidgetMounted = false;
  let requestStatusRender: (() => void) | null = null;
  const recentLogs: string[] = [];
  const createSocket = createRunnerSocketFactory({ log: (text: string) => logError(`WebSocket ${text}`) });
  let sessionContextTokens: number | null = null;
  let sessionCostUsd: number | null = null;
  const modelController = createModelController({
    pi,
    getContext: () => ctx,
    hasPendingInput: () => pendingRemoteInputs.length > 0 || pendingLocalQueuedInputs.length > 0 || inputTracker.pending(),
    // Lazy import keeps older/OMP runtimes usable even when this optional API
    // is absent. Do not substitute a locally guessed capability table.
    loadThinkingLevels: async () => (await import("@earendil-works/pi-ai")).getSupportedThinkingLevels,
  });
  const inputTracker = createInputTracker({ pi, getContext: () => ctx,
    configuring: () => modelController.isConfiguring(), emit: emitSessionEvent });
  let supportsSettlement = false;
  let settlementHandlerRegistered = false;
  const launchEnabled = process.env.TOILET_PI_DISABLE_LAUNCH !== "1";
  const launcher = createBackgroundLauncher({ getConnectUrl, hostId: HOST_ID,
    extensionPath: fileURLToPath(import.meta.url) });
  const pendingRemoteInputs: Array<{
    inputId: string;
    text: string;
    timestamp: number;
  }> = [];
  const pendingLocalInteractiveTexts: string[] = [];
  const pendingLocalQueuedInputs: Array<{
    inputId: string;
    text: string;
    timestamp: number;
  }> = [];
  const pendingToolCalls = new Map<string, ToolCallInfo>();
  const completedToolCalls = new Map<string, ToolCallInfo>();
  const lastToolUpdateTimes = new Map<string, number>();

  function setBoundedMapEntry<T>(map: Map<string, T>, key: string, value: T) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > MAX_TRACKED_TOOL_CALLS) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  function isOpen() {
    return ws?.readyState === WebSocket.OPEN;
  }

  async function loadConnectionConfig() {
    if (process.env.TOILET_PI_SERVER_URL) {
      try {
        return parseToiletPiInput(process.env.TOILET_PI_SERVER_URL);
      } catch {
        return null;
      }
    }
    return readToiletPiConfig();
  }

  // Never write to stdout/stderr while a TUI is attached: it corrupts the
  // rendered chat and the toilet-pi status bar. In headless/background mode all
  // diagnostics go to stdout (supervisor logs). In TUI mode only errors are
  // surfaced in the status bar (for debugging); routine info is dropped.
  function log(...args: unknown[]) {
    emitLog(false, args);
  }

  function logError(...args: unknown[]) {
    emitLog(true, args);
  }

  function emitLog(isError: boolean, args: unknown[]) {
    const line = redactUrlTokens(
      args
        .map((a) => (typeof a === "string" ? a : String(a)))
        .join(" "),
    );
    if (!ctx?.hasUI) {
      console.log("[toilet-pi]", line);
      return;
    }
    // Only websocket errors / failures are kept in the status bar for debugging.
    if (!isError) return;
    if (LOG_HISTORY_MAX > 0) {
      const time = new Date().toTimeString().slice(0, 8);
      recentLogs.push(`${time} ${line}`);
      while (recentLogs.length > LOG_HISTORY_MAX) recentLogs.shift();
    }
    renderStatusBar();
  }

  function getConnectUrl() {
    return connectionConfig ? buildConnectUrl(connectionConfig) : null;
  }

  function getMobileUrl() {
    return connectionConfig ? toBrowserBaseUrl(connectionConfig.serverUrl) : null;
  }

  function updateStatus(status: string, connected = false) {
    if (!ctx?.hasUI || ROLE === "background") return;
    lastStatusText = redactUrlTokens(String(status || "").trim());
    lastStatusConnected = connected;
    renderStatusBar();
  }

  // Whether the connection is healthy and stable (nothing worth showing).
  function isStatusStable() {
    const normalized = lastStatusText.toLowerCase();
    return (
      lastStatusConnected &&
      !normalized.startsWith("connecting") &&
      !normalized.startsWith("disconnected") &&
      !normalized.includes("error") &&
      !normalized.includes("unconfigured")
    );
  }

  function hideStatusBar() {
    if (statusHideTimer) {
      clearTimeout(statusHideTimer);
      statusHideTimer = null;
    }
    // Drop retained error logs so a new incident starts fresh.
    recentLogs.length = 0;
    statusWidgetMounted = false;
    requestStatusRender = null;
    if (ctx?.hasUI) ctx.ui.setWidget(STATUS_WIDGET_KEY, undefined);
  }

  // Dedicated toilet-pi status bar, rendered as a widget below the editor.
  // This is owned entirely by toilet-pi and does not share the built-in footer.
  // It surfaces connecting / disconnected / error states and recent logs, then
  // disappears once the connection is stable again.
  function renderStatusBar() {
    if (!ctx?.hasUI || ROLE === "background") return;

    // Nothing to show until toilet-pi has been configured.
    if (!connectionConfig && !lastStatusText && recentLogs.length === 0) {
      hideStatusBar();
      return;
    }

    // Any activity (re)shows the bar; cancel any pending auto-hide.
    if (statusHideTimer) {
      clearTimeout(statusHideTimer);
      statusHideTimer = null;
    }

    // Pi currently removes and reinserts a widget every time setWidget() is
    // called, which changes Map insertion order relative to other extensions.
    // Mount once per visible lifecycle and rerender mutable state in place.
    if (!statusWidgetMounted) {
      statusWidgetMounted = true;
      ctx.ui.setWidget(
        STATUS_WIDGET_KEY,
        (tui, theme) => {
          const requestRender = () => tui.requestRender();
          requestStatusRender = requestRender;
          return {
            invalidate() {},
            dispose() {
              if (requestStatusRender === requestRender) {
                requestStatusRender = null;
              }
            },
            render(): string[] {
              const status = lastStatusText || (connectionConfig ? ROLE : "unconfigured");
              const normalized = status.toLowerCase();
              const isConnecting = normalized.startsWith("connecting");
              const isDisconnected = normalized.startsWith("disconnected");
              const isError =
                normalized.includes("error") || normalized.includes("unconfigured");

              const icon = lastStatusConnected
                ? theme.fg("success", "●")
                : theme.fg(
                    isError ? "error" : "warning",
                    isConnecting || isDisconnected ? "○" : "●",
                  );

              const sep = theme.fg("dim", "  ·  ");
              const parts = [
                `${icon} ${theme.fg("accent", theme.bold("toilet-pi"))}`,
                theme.fg("muted", status),
              ];

              const lines = [parts.join(sep)];
              // Recent log lines, oldest first, shown beneath the status line.
              for (const entry of recentLogs) {
                lines.push(theme.fg("dim", `  ${entry}`));
              }
              return lines;
            },
          };
        },
        { placement: "belowEditor" },
      );
    } else {
      requestStatusRender?.();
    }

    // When stable, fade the bar out after a short delay.
    if (isStatusStable()) {
      statusHideTimer = setTimeout(hideStatusBar, STATUS_HIDE_DELAY_MS);
    }
  }

  function clearStatusBar() {
    lastStatusText = "";
    lastStatusConnected = false;
    recentLogs.length = 0;
    hideStatusBar();
  }

  function send(payload: unknown) {
    if (!isOpen()) return;
    try {
      ws?.send(JSON.stringify(payload));
    } catch (error) {
      logError(`WebSocket send failed; terminating socket: ${error instanceof Error ? error.message : String(error)}`);
      // Force the close/reconnect path when a half-open socket rejects a send.
      try {
        ws?.terminate();
      } catch {
        // Ignore.
      }
    }
  }

  function getSessionGuid(context: ExtensionContext | null = ctx) {
    return context?.sessionManager.getSessionId() || null;
  }

  function resetTransientBranchState(context: ExtensionContext) {
    lastStreamText = null;
    lastThinkingText = null;
    pendingAssistantAbortMessage = false;
    pendingToolCalls.clear();
    completedToolCalls.clear();
    lastToolUpdateTimes.clear();
    ({ contextTokens: sessionContextTokens, costUsd: sessionCostUsd } = getSessionUsageStats(context));
    lastReportedSessionName = getSessionName(context);
    lastReportedHasPendingMessages = !!context.hasPendingMessages();
  }

  function resetSessionTracking(context: ExtensionContext) {
    inputTracker.reset();
    pendingRemoteInputs.length = 0;
    pendingLocalInteractiveTexts.length = 0;
    pendingLocalQueuedInputs.length = 0;
    resetTransientBranchState(context);
  }

  async function reconnectForSessionChange() {
    const sessionGuid = getSessionGuid();
    if (!ctx || !sessionGuid || sessionGuid === currentSessionGuid) return false;
    currentSessionGuid = sessionGuid;
    resetSessionTracking(ctx);
    await connect(true);
    return true;
  }

  function getSessionName(context: ExtensionContext | null = ctx) {
    try {
      const branch = context?.sessionManager.getBranch?.();
      if (Array.isArray(branch)) {
        for (let i = branch.length - 1; i >= 0; i -= 1) {
          const entry = branch[i] as any;
          if (entry?.type !== "session_info") continue;
          const name = typeof entry.name === "string" ? entry.name.trim() : "";
          return name || null;
        }
      }
    } catch {
      // Fall through to the session manager getter.
    }
    try {
      return context?.sessionManager.getSessionName() || null;
    } catch {
      return null;
    }
  }

  function buildHistory(context: ExtensionContext) {
    const branch = context.sessionManager.getBranch();
    const history: SanitizedMessage[] = [];
    const toolCalls = new Map<string, ToolCallInfo>();
    for (const entry of branch) {
      if (entry.type !== "message") continue;
      for (const toolCall of extractToolCalls(entry.message?.content)) {
        toolCalls.set(toolCall.toolCallId, toolCall);
      }
      const message = sanitizeMessage(entry.message, toolCalls);
      if (message) history.push(message);
    }
    const limited = limitHistoryByBytes(history, MAX_SERVER_HISTORY_BYTES);
    if (limited.length < history.length) {
      log(
        `Mirroring the newest ${limited.length} of ${history.length} history entries to stay below ${MAX_SERVER_HISTORY_BYTES} bytes`,
      );
    }
    return limited;
  }

  function getSessionUpdatedAt(context: ExtensionContext) {
    try {
      const branch = context.sessionManager.getBranch();
      for (let i = branch.length - 1; i >= 0; i -= 1) {
        const entry = branch[i] as any;
        const timestamp = normalizeTimestamp(entry?.timestamp);
        if (timestamp != null) return timestamp;
        const messageTimestamp = normalizeTimestamp(entry?.message?.timestamp);
        if (messageTimestamp != null) return messageTimestamp;
      }
    } catch {
      // Ignore and fall back to now.
    }
    return Date.now();
  }

  function getContextWindowTokens(model: any = ctx?.model) {
    const candidates = [
      model?.contextWindowTokens,
      model?.contextWindow,
      model?.context_window,
      model?.contextLength,
      model?.context_length,
      model?.maxContextTokens,
      model?.max_context_tokens,
      model?.maxInputTokens,
      model?.max_input_tokens,
      model?.inputTokenLimit,
      model?.input_token_limit,
      model?.tokenLimit,
      model?.token_limit,
      model?.maxTokens,
      model?.max_tokens,
    ];
    for (const value of candidates) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        return value;
      }
    }
    return null;
  }

  function getSessionUsageStats(context: ExtensionContext) {
    let contextTokens: number | null = null;
    let costUsd = 0;
    let sawUsage = false;
    try {
      const branch = context.sessionManager.getBranch();
      for (const entry of branch) {
        if (entry?.type !== "message") continue;
        const message = (entry as any)?.message;
        if (message?.role !== "assistant") continue;
        const usage = message?.usage;
        if (!usage) continue;
        sawUsage = true;
        if (typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)) {
          contextTokens = usage.totalTokens;
        }
        const cost = usage?.cost?.total;
        if (typeof cost === "number" && Number.isFinite(cost)) {
          costUsd += cost;
        }
      }
    } catch {
      // Ignore.
    }
    return {
      contextTokens,
      costUsd: sawUsage ? costUsd : null,
    };
  }

  function sendHello() {
    if (!ctx) return;
    const sessionGuid = getSessionGuid(ctx);
    if (!sessionGuid) return;
    if (sessionGuid !== currentSessionGuid) {
      reconnectForSessionChange().catch((error) => {
        logError(`Session reconnect failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    send({
      type: "hello",
      role: ROLE,
      capabilities: ["model_control_v1", "input_tracking_v1", "history_v1", ...(supportsSettlement ? ["agent_settled_v1"] : []), ...(launchEnabled ? ["launch_new_v1"] : [])],
      configuration: modelController.configuration(),
      hostId: HOST_ID,
      hostname: os.hostname(),
      launchRequestId: LAUNCH_REQUEST_ID,
      sessionGuid,
      sessionFile: ctx.sessionManager.getSessionFile() || null,
      sessionName: getSessionName(ctx),
      cwd: ctx.sessionManager.getCwd(),
      model: ctx.model?.id || null,
      contextWindowTokens: getContextWindowTokens(ctx.model),
      contextTokens: sessionContextTokens,
      costUsd: sessionCostUsd,
      busy: !ctx.isIdle(),
      streamingText: lastStreamText,
      streamingThinkingText: lastThinkingText,
      history: buildHistory(ctx),
      updatedAt: getSessionUpdatedAt(ctx),
    });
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

  function startSocketHeartbeat(socket: WebSocket) {
    clearSocketHeartbeat();
    socket.on("pong", () => {
      if (ws !== socket) return;
      lastPongAt = Date.now();
      if (pongTimeout) clearTimeout(pongTimeout);
      pongTimeout = null;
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
          logError("WebSocket heartbeat timed out; reconnecting");
          socket.terminate();
        }, WS_PONG_TIMEOUT_MS);
      } catch (error) {
        logError(`WebSocket ping failed; terminating socket: ${error instanceof Error ? error.message : String(error)}`);
        socket.terminate();
      }
    }, WS_PING_INTERVAL_MS);
  }

  function safeShutdownContext(context: ExtensionContext | null = ctx) {
    if (!context || typeof context.shutdown !== "function") return;
    try {
      const result = context.shutdown();
      Promise.resolve(result).catch((error) => {
        logError(`Context shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    } catch (error) {
      logError(`Context shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function closeSocket(reason = "reset") {
    connectGeneration += 1;
    clearSocketHeartbeat();
    if (!ws) return;
    const socket = ws;
    ws = null;
    connectedAt = 0;
    lastPongAt = 0;
    try {
      // Keep shared transport cleanup listeners, including the connection deadline.
      // Other extension callbacks ignore this socket once ws is cleared.
      socket.removeAllListeners("message");
      // Closing during the opening handshake emits an asynchronous error in ws.
      // Keep a no-op listener attached so shutdown cannot crash the pi process.
      socket.on("error", () => {});
      socket.close(1000, reason);
    } catch {
      // Ignore.
    }
  }

  async function connect(force = false) {
    if (!ctx || shuttingDown) return;

    if (force) closeSocket("session changed");

    const myConnectGeneration = ++connectGeneration;
    const myLifecycleGeneration = lifecycleGeneration;
    const loadedConfig = await loadConnectionConfig();
    if (
      myConnectGeneration !== connectGeneration ||
      myLifecycleGeneration !== lifecycleGeneration ||
      !ctx ||
      shuttingDown
    ) {
      return;
    }
    connectionConfig = loadedConfig;
    const connectUrl = getConnectUrl();
    if (!connectUrl) {
      updateStatus("unconfigured", false);
      if (REQUIRE_SERVER) safeShutdownContext(ctx);
      return;
    }

    if (
      ws &&
      (ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    updateStatus(
      `connecting ${reconnectAttempt > 0 ? `(${reconnectAttempt + 1})` : ""}`.trim(),
      false,
    );
    connectedAt = 0;
    lastPongAt = 0;
    const socket = createSocket(connectUrl);
    ws = socket;

    socket.on("open", () => {
      if (ws !== socket || shuttingDown) return;
      connectedAt = Date.now();
      startSocketHeartbeat(socket);
      updateStatus(`${ROLE}`, true);
      log(`WebSocket connected as ${ROLE}`);
      sendHello();
      syncSessionName(true);
      syncPendingMessages(true);
    });

    socket.on("message", async (data: Buffer) => {
      if (ws !== socket) return;
      let message: ServerMessage;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      try {
        await handleServerMessage(message);
      } catch (error) {
        logError(`Failed to handle server message: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

    socket.on("close", async (code, reason) => {
      if (ws !== socket) return;
      try {
        ws = null;
        clearSocketHeartbeat();
        const connectionLifetimeMs = connectedAt ? Date.now() - connectedAt : 0;
        connectedAt = 0;
        if (connectionLifetimeMs >= 30_000) reconnectAttempt = 0;
        if (shuttingDown) return;
        const closeReason = reason.toString();
        const detail = `disconnected (${code}${closeReason ? `: ${closeReason}` : ""})`;
        logError(`WebSocket ${detail}; connected for ${connectionLifetimeMs}ms; last pong ${lastPongAt ? `${Date.now() - lastPongAt}ms ago` : "not received"}`);
        updateStatus(detail, false);
        if (closeReason === "replaced") {
          logError("Another pi instance connected with this session ID; automatic reconnect stopped");
          if (REQUIRE_SERVER) await shutdownBackgroundProcess("replaced");
          return;
        }
        if (closeReason === "released" || code === 1008) {
          if (REQUIRE_SERVER) await shutdownBackgroundProcess(closeReason || "connection rejected");
          return;
        }
        scheduleReconnect();
      } catch (error) {
        logError(`WebSocket close handler failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

    socket.on("error", (error) => {
      if (ws === socket) logError(`WebSocket error: ${error.message}`);
      // The close handler handles reconnect/exit behavior.
    });
  }

  function scheduleReconnect() {
    if (reconnectTimer || shuttingDown) return;
    const baseDelay = Math.min(
      MAX_RECONNECT_DELAY_MS,
      1000 * 2 ** Math.min(reconnectAttempt, 5),
    );
    const delayMs = Math.round(baseDelay * (0.8 + Math.random() * 0.4));
    log(`WebSocket reconnecting in ${delayMs}ms`);
    updateStatus(`disconnected; reconnecting in ${(delayMs / 1000).toFixed(1)}s`, false);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      reconnectAttempt += 1;
      connect().catch((error) => {
        logError(`WebSocket reconnect failed: ${error instanceof Error ? error.message : String(error)}`);
        scheduleReconnect();
      });
    }, delayMs);
  }

  async function verifyConnectionConfig(config: {
    serverUrl: string;
    token: string;
  }) {
    const connectUrl = buildConnectUrl(config);
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(connectUrl);
      let finished = false;
      let helloSent = false;
      let helloAcceptedTimer: NodeJS.Timeout | null = null;
      const timeout = setTimeout(() => {
        finish(new Error("Timed out connecting to toilet-pi server"));
      }, 5000);

      function cleanup() {
        clearTimeout(timeout);
        if (helloAcceptedTimer) clearTimeout(helloAcceptedTimer);
        socket.removeAllListeners();
        // A canceled verification handshake can still emit an asynchronous error.
        socket.on("error", () => {});
        try {
          socket.close();
        } catch {
          // Ignore.
        }
      }

      function finish(error?: Error) {
        if (finished) return;
        finished = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      }

      socket.on("open", () => {
        helloSent = true;
        socket.send(
          JSON.stringify({
            type: "hello",
            role: ROLE,
            hostId: HOST_ID,
            sessionGuid: `verify-${Date.now()}-${Math.random().toString(16).slice(2)}`,
            history: [],
            busy: false,
          }),
        );
        helloAcceptedTimer = setTimeout(() => finish(), 350);
      });
      socket.on("message", (data) => {
        let message;
        try {
          message = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (message?.type === "error") {
          finish(new Error(message.message || "toilet-pi rejected this connect URL"));
        }
      });
      socket.on("unexpected-response", (_request, response) => {
        finish(
          new Error(
            `toilet-pi server rejected the URL (${response.statusCode || "unknown"})`,
          ),
        );
      });
      socket.on("error", (error) => {
        finish(new Error(error.message || "Could not connect to toilet-pi server"));
      });
      socket.on("close", () => {
        if (!finished) {
          finish(
            new Error(
              helloSent
                ? "toilet-pi rejected this machine connect URL"
                : "toilet-pi server closed the connection",
            ),
          );
        }
      });
    });
  }

  async function configureToiletPi(input: string, context: ExtensionContext) {
    const config = parseToiletPiInput(input);
    await verifyConnectionConfig(config);
    connectionConfig = await writeToiletPiConfig(config);
    reconnectAttempt = 0;
    shuttingDown = false;
    await connect(true);
    if (context.hasUI) {
      context.ui.notify(`toilet-pi machine connect URL saved for ${connectionConfig.serverUrl}`, "info");
    }
  }

  async function promptForToiletPiUrl(context: ExtensionContext) {
    if (!context.hasUI) return;
    const input = await context.ui.input(
      "Paste your toilet-pi machine connect URL",
      connectionConfig?.serverUrl || "wss://host/ws?token=...",
    );
    if (!input?.trim()) return;
    await configureToiletPi(input, context);
  }

  async function handleServerMessage(message: ServerMessage) {
    if (!ctx) return;

    if (message.type === "start_background_session") {
      try {
        if (!launchEnabled || shuttingDown) throw new Error("Launching is disabled on this runner");
        const result = await launcher.start(message);
        send({ type: "runner_status", requestId: message.requestId, status: "starting", pid: result.pid });
      } catch (error) {
        send({ type: "runner_status", requestId: message.requestId, status: "error",
          error: redactUrlTokens(error instanceof Error ? error.message : String(error)) });
      }
      return;
    }

    if (message.type === "control_command") {
      const reply = (data: Record<string, unknown>) => send({ type: "control_response", requestId: message.requestId, success: true, data });
      const fail = (code: string, text: string) => send({ type: "control_response", requestId: message.requestId, success: false, error: { code, message: text } });
      if (message.sessionGuid !== getSessionGuid()) { fail("session_changed", "Session changed before execution"); return; }
      try {
        if (message.operation === "send") { inputTracker.dispatch(message); return; }
        if (message.operation === "history") {
          const entries = ctx.sessionManager.getBranch();
          reply({ history: buildHistoryPage(entries, { source: "runtime-branch", leafId: ctx.sessionManager.getLeafId?.() ?? entries.at(-1)?.id ?? null,
            since: message.since, last: message.last ?? 100 }) });
          return;
        }
        if (message.operation === "abort") { await Promise.resolve(ctx.abort()); reply({ status: "requested" }); return; }
        if (message.operation === "terminate") {
          // Acknowledges the shutdown request, NOT process exit. Shutdown may be deferred.
          reply({ status: "requested" });
          await terminateSession();
          return;
        }
        fail("unsupported", "Unsupported control operation");
      } catch (error) {
        fail((error as any)?.code === "cursor_not_found" ? "cursor_not_found" : "runtime_error", "Operation failed; inspect session state before retrying");
      }
      return;
    }
    if (message.type === "session_request") {
      try {
        const response = await modelController.run(message);
        send(response);
        if (
          message.operation === "configure" &&
          getSessionGuid() === message.sessionGuid &&
          !modelController.isConfiguring()
        ) {
          emitSessionEvent({ type: "configuration", configuration: modelController.configuration() });
        }
      } catch (error) {
        logError(`Session request failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    if (message.type === "abort") {
      try {
        await Promise.resolve(ctx.abort());
      } catch (error) {
        logError(`Abort failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    if (message.type === "abort_and_release") {
      try {
        if (ROLE === "background") {
          await abortAndRelease();
        } else {
          await Promise.resolve(ctx.abort());
        }
      } catch (error) {
        logError(`Abort/release failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    if (message.type === "terminate_session") {
      try {
        await terminateSession();
      } catch (error) {
        logError(`Terminate session failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }

    if (message.type === "input" && message.text) {
      await dispatchIncomingInput(message.text, message.inputId || null);
    }
  }

  function isSlashCommandInput(text: string) {
    const trimmed = String(text || "").trimStart();
    if (!trimmed.startsWith("/")) return false;
    const spaceIndex = trimmed.search(/\s/);
    const commandName = spaceIndex === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIndex);
    if (!commandName) return false;
    if (typeof pi.getCommands === "function") {
      try {
        const commands = pi.getCommands();
        if (Array.isArray(commands)) {
          const matched = commands.find((command) => command?.name === commandName);
          if (matched) return true;
        }
      } catch {
        // Fall through to treat slash-prefixed command as a slash command.
      }
    }
    return true;
  }

  function clearStalePendingRemoteInputs(minAgeMs = 0) {
    const now = Date.now();
    for (let i = pendingRemoteInputs.length - 1; i >= 0; i -= 1) {
      const entry = pendingRemoteInputs[i];
      if (now - entry.timestamp < minAgeMs) continue;
      pendingRemoteInputs.splice(i, 1);
      emitSessionEvent({ type: "queued_input_remove", inputId: entry.inputId });
    }
    if (minAgeMs === 0) {
      pendingLocalInteractiveTexts.length = 0;
    }
  }

  async function dispatchIncomingInput(text: string, inputId: string | null = null) {
    if (!ctx) return;
    if (modelController.isConfiguring()) {
      emitSessionEvent({ type: "remote_input_failed", inputId });
      return;
    }
    const isSlashCommand = isSlashCommandInput(text);
    const pendingEntry = inputId && !isSlashCommand
      ? { inputId, text: normalizeText(text), timestamp: Date.now() }
      : null;
    if (inputId && isSlashCommand) {
      // Slash commands execute without producing a user message, so there
      // will be no message event that can acknowledge this remote input. Remove
      // it before dispatch because the command may replace the session/runtime.
      emitSessionEvent({ type: "queued_input_remove", inputId });
    } else if (pendingEntry) {
      pendingRemoteInputs.push(pendingEntry);
    }
    try {
      if (ctx.isIdle()) {
        pi.sendUserMessage(text, { expandPromptTemplates: true });
      } else {
        pi.sendUserMessage(text, {
          deliverAs: "steer",
          expandPromptTemplates: true,
        });
      }
    } catch {
      if (inputId) {
        const index = pendingRemoteInputs.findIndex((entry) => entry.inputId === inputId);
        if (index >= 0) pendingRemoteInputs.splice(index, 1);
        emitSessionEvent({ type: "remote_input_failed", inputId });
      }
      // Best effort. If the message cannot be injected we silently ignore it.
    }
  }

  async function abortAndRelease() {
    if (!ctx || releasing) return;
    releasing = true;
    try {
      try {
        await Promise.resolve(ctx.abort());
      } catch {
        // Ignore.
      }
      try {
        await waitUntilIdle(ctx, 5000);
      } catch {
        // Ignore.
      }
      send({
        type: "released",
        sessionGuid: getSessionGuid(ctx),
      });
      await sleep(100);
      await shutdownBackgroundProcess("released");
    } finally {
      releasing = false;
    }
  }

  async function terminateSession() {
    if (!ctx || shuttingDown) return;
    shuttingDown = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (sessionStatePoller) {
      clearInterval(sessionStatePoller);
      sessionStatePoller = null;
    }
    try {
      await Promise.resolve(ctx.abort());
    } catch {
      // Ignore.
    }
    try {
      await waitUntilIdle(ctx, 5000);
    } catch {
      // Ignore.
    }
    safeShutdownContext(ctx);
  }

  async function shutdownBackgroundProcess(_reason: string) {
    if (!ctx || shuttingDown) return;
    shuttingDown = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (sessionStatePoller) {
      clearInterval(sessionStatePoller);
      sessionStatePoller = null;
    }
    try {
      await Promise.resolve(ctx.abort());
    } catch {
      // Ignore.
    }
    try {
      await waitUntilIdle(ctx, 1500);
    } catch {
      // Ignore.
    }
    safeShutdownContext(ctx);
  }

  function emitSessionEvent(event: Record<string, unknown>) {
    const sessionGuid = getSessionGuid(ctx);
    if (!sessionGuid) return;
    if (sessionGuid !== currentSessionGuid) {
      reconnectForSessionChange().catch((error) => {
        logError(`Session reconnect failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return;
    }
    send({
      type: "session_event",
      sessionGuid,
      event,
    });
  }

  function syncSessionName(force = false) {
    const nextName = getSessionName(ctx);
    if (!force && nextName === lastReportedSessionName) return;
    lastReportedSessionName = nextName;
    emitSessionEvent({
      type: "session_name",
      sessionName: nextName,
    });
  }

  function syncPendingMessages(force = false) {
    if (!ctx) return;
    const isIdle = !!ctx.isIdle();
    const nextHasPendingMessages = !!ctx.hasPendingMessages();
    if (isIdle && !nextHasPendingMessages && pendingRemoteInputs.length > 0) {
      clearStalePendingRemoteInputs(2000);
    }
    if (isIdle && !nextHasPendingMessages && pendingLocalInteractiveTexts.length > 0) {
      pendingLocalInteractiveTexts.length = 0;
    }
    const hasStaleLocalQueue = !nextHasPendingMessages && pendingLocalQueuedInputs.length > 0;
    if (
      !force &&
      !hasStaleLocalQueue &&
      nextHasPendingMessages === lastReportedHasPendingMessages
    ) {
      return;
    }
    lastReportedHasPendingMessages = nextHasPendingMessages;

    if (!nextHasPendingMessages) {
      // A queued prompt can be transformed before message_start, or restored to
      // the editor without ever producing a message. In both cases exact text
      // matching cannot remove it, so reconcile every explicit local entry once
      // pi reports that its queue is empty.
      const settledInputs = pendingLocalQueuedInputs.splice(0);
      for (const queuedInput of settledInputs) {
        emitSessionEvent({
          type: "queued_input_remove",
          inputId: queuedInput.inputId,
        });
      }
      emitSessionEvent({
        type: "queued_input_remove",
        inputId: "__local_pending__",
      });
      return;
    }

    const hasExplicitLocalQueue = pendingLocalQueuedInputs.length > 0;
    const hasKnownRemoteQueue = pendingRemoteInputs.length > 0 || inputTracker.pending();
    if (hasExplicitLocalQueue) {
      // queued_input_add is idempotent on the server. Re-send explicit entries
      // after reconnect so queue state is not lost while the socket was down.
      if (force) {
        for (const queuedInput of pendingLocalQueuedInputs) {
          emitSessionEvent({ type: "queued_input_add", queuedInput });
        }
      }
    } else if (!hasKnownRemoteQueue) {
      emitSessionEvent({
        type: "queued_input_add",
        queuedInput: {
          inputId: "__local_pending__",
          text: "[queued local pi TUI message]",
          timestamp: Date.now(),
        },
      });
      return;
    }

    emitSessionEvent({
      type: "queued_input_remove",
      inputId: "__local_pending__",
    });
  }

  function startSessionStatePolling() {
    if (sessionStatePoller) clearInterval(sessionStatePoller);
    sessionStatePoller = setInterval(() => {
      syncSessionName();
      syncPendingMessages();
    }, 1000);
  }

  function registerOptionalSessionEvent(
    eventName: string,
    handler: (event: unknown, context: ExtensionContext) => Promise<void> | void,
  ) {
    try {
      const register = pi.on as unknown as (
        event: string,
        eventHandler: (event: unknown, context: ExtensionContext) => Promise<void> | void,
      ) => void;
      register.call(pi, eventName, handler);
    } catch {
      // The Pi and OMP extension APIs expose different session event sets.
    }
  }

  async function handleOmpSessionReplacement(context: ExtensionContext) {
    ctx = context;
    if (await reconnectForSessionChange()) return;
    inputTracker.invalidate();
    resetSessionTracking(context);
    sendHello();
  }

  pi.on("session_start", async (_event, context) => {
    const myLifecycleGeneration = ++lifecycleGeneration;
    const previousSessionGuid = currentSessionGuid;
    ctx = context;
    currentSessionGuid = getSessionGuid(context);
    const sessionChanged = previousSessionGuid !== null && previousSessionGuid !== currentSessionGuid;
    if (sessionChanged) closeSocket("session changed");
    let detectedSettlement = false;
    try {
      if (detectRunnerRuntime() === "pi" && settlementHandlerRegistered) {
        const { VERSION } = await import("@earendil-works/pi-coding-agent");
        detectedSettlement = supportsSettlementVersion(VERSION);
      }
    } catch {
      detectedSettlement = false;
    }
    if (myLifecycleGeneration !== lifecycleGeneration || !ctx) return;
    supportsSettlement = detectedSettlement;
    shuttingDown = false;
    resetSessionTracking(context);
    startSessionStatePolling();
    const loadedConfig = await loadConnectionConfig();
    if (myLifecycleGeneration !== lifecycleGeneration || !ctx || shuttingDown) return;
    connectionConfig = loadedConfig;
    if (connectionConfig) {
      updateStatus("connecting", false);
      const reusedConnection = !sessionChanged && isOpen();
      await connect(sessionChanged);
      if (myLifecycleGeneration !== lifecycleGeneration || !ctx || shuttingDown) return;
      if (reusedConnection) sendHello();
      return;
    }
    updateStatus("unconfigured", false);
    if (REQUIRE_SERVER) safeShutdownContext(context);
  });

  registerOptionalSessionEvent("session_switch", async (_event, context) => {
    await handleOmpSessionReplacement(context);
  });

  registerOptionalSessionEvent("session_branch", async (_event, context) => {
    await handleOmpSessionReplacement(context);
  });

  pi.on("input", async (event, context) => {
    if (modelController.isConfiguring()) {
      if (event.source === "interactive") context.ui?.setEditorText?.(event.text);
      context.ui?.notify("Model configuration in progress; please submit again when it completes", "warning");
      return { action: "handled" as const };
    }
    if (event.source !== "interactive") return;
    const normalizedLocalText = normalizeText(String(event.text || ""));
    if (normalizedLocalText) {
      pendingLocalInteractiveTexts.push(normalizedLocalText);
      if (pendingLocalInteractiveTexts.length > 64) {
        pendingLocalInteractiveTexts.shift();
      }
    }
    const isQueuedInput =
      event.streamingBehavior === "steer" ||
      event.streamingBehavior === "followUp" ||
      (!("streamingBehavior" in event) && !context.isIdle());
    if (!isQueuedInput) return;

    const text = String(event.text || "").trim();
    if (!text) return;

    const queuedInput = {
      inputId: `local-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      text,
      timestamp: Date.now(),
    };
    pendingLocalQueuedInputs.push(queuedInput);
    emitSessionEvent({
      type: "queued_input_add",
      queuedInput,
    });
    // The input event runs just before pi inserts the prompt into its queue, so
    // polling hasPendingMessages() here would still observe the old state.
  });

  pi.on("agent_start", async () => {
    emitSessionEvent({ type: "busy", busy: true });
  });

  pi.on("agent_end", async (event) => {
    // Some runtimes omit message_end for an aborted assistant stream.
    const finalAssistant = Array.isArray((event as any)?.messages)
      ? [...(event as any).messages].reverse().find((m: any) => m?.role === "assistant") : null;
    if (finalAssistant) inputTracker.messageEnd(finalAssistant);
    if (pendingAssistantAbortMessage) {
      const abortedAssistantMessage = Array.isArray((event as any)?.messages)
        ? [...(event as any).messages]
            .reverse()
            .find((message: any) => message?.role === "assistant" && message?.stopReason === "aborted")
        : null;
      const sanitizedAbortedMessage = sanitizeMessage(
        abortedAssistantMessage,
        pendingToolCalls,
        completedToolCalls,
      );
      if (sanitizedAbortedMessage?.role === "assistant") {
        emitSessionEvent({ type: "assistant_stream_end" });
        emitSessionEvent({
          type: "message",
          message: sanitizedAbortedMessage,
        });
      }
      pendingAssistantAbortMessage = false;
    }

    const idleAndEmpty = Boolean(ctx?.isIdle?.() && !ctx?.hasPendingMessages?.());
    if (!supportsSettlement && idleAndEmpty) {
      inputTracker.reconcileWithoutSettlement();
    }
    if (idleAndEmpty) {
      clearStalePendingRemoteInputs(0);
    }
    pendingToolCalls.clear();
    lastToolUpdateTimes.clear();
    if (idleAndEmpty) {
      completedToolCalls.clear();
    }

    emitSessionEvent({ type: "busy", busy: false });
    lastStreamText = null;
    lastThinkingText = null;
  });

  // Never substitute agent_end or busy:false for this optional event.
  try {
    pi.on("agent_settled", async () => {
      inputTracker.settled();
      emitSessionEvent({ type: "busy", busy: !ctx?.isIdle() });
    });
    settlementHandlerRegistered = true;
  } catch {
    // Older runtimes can still dispatch; --wait is explicitly unsupported.
  }

  try {
    pi.on("session_info_changed", async () => {
      if (await reconnectForSessionChange()) return;
      syncSessionName(true);
    });
  } catch {
    // Optional on older runtimes; polling remains as a compatibility fallback.
  }

  try {
    pi.on("session_compact", async () => {
      if (await reconnectForSessionChange()) return;
      if (ctx) {
        ({ contextTokens: sessionContextTokens, costUsd: sessionCostUsd } = getSessionUsageStats(ctx));
      }
      sendHello();
    });
  } catch {
    // Optional on older runtimes.
  }

  try {
    pi.on("session_tree", async () => {
      if (await reconnectForSessionChange()) return;
      inputTracker.invalidate();
      if (ctx) {
        resetTransientBranchState(ctx);
      }
      sendHello();
    });
  } catch {
    // Optional on older runtimes.
  }

  pi.on("message_start", async (event) => {
    inputTracker.messageStart(event.message);
    if (event.message.role === "user") {
      const text = extractUserText(event.message.content);
      const localIndex = text
        ? pendingLocalQueuedInputs.findIndex((entry) => entry.text === text)
        : -1;
      if (localIndex >= 0) {
        const [queuedInput] = pendingLocalQueuedInputs.splice(localIndex, 1);
        emitSessionEvent({
          type: "queued_input_remove",
          inputId: queuedInput?.inputId || null,
        });
        syncPendingMessages(true);
      }
    }

    if (event.message.role === "assistant") {
      pendingAssistantAbortMessage = true;
      lastStreamText = "";
      lastThinkingText = "";
      emitSessionEvent({ type: "assistant_stream_start" });
    }
  });

  let lastUpdateTime = 0;
  pi.on("message_update", async (event) => {
    if (event.message.role !== "assistant") return;
    const now = Date.now();
    if (now - lastUpdateTime < 120) return;
    const nextStreamText = extractAssistantText(event.message.content);
    const nextThinkingText = extractAssistantThinkingText(event.message.content);
    if (nextStreamText === lastStreamText && nextThinkingText === lastThinkingText) return;
    lastUpdateTime = now;
    lastStreamText = nextStreamText;
    lastThinkingText = nextThinkingText;
    emitSessionEvent({
      type: "assistant_stream_update",
      text: lastStreamText || "",
      thinkingText: lastThinkingText || "",
    });
  });

  pi.on("message_end", async (event) => {
    if (await reconnectForSessionChange()) return;
    inputTracker.messageEnd(event.message);
    if (event.message.role === "assistant") {
      pendingAssistantAbortMessage = false;
      emitSessionEvent({ type: "assistant_stream_end" });
      const usage = (event.message as any)?.usage;
      if (usage) {
        if (typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)) {
          sessionContextTokens = usage.totalTokens;
        }
        const cost = usage?.cost?.total;
        if (typeof cost === "number" && Number.isFinite(cost)) {
          sessionCostUsd = (sessionCostUsd ?? 0) + cost;
        }
        emitSessionEvent({
          type: "usage",
          contextTokens: sessionContextTokens,
          costUsd: sessionCostUsd,
        });
      }
    }
    const message = sanitizeMessage(
      event.message,
      pendingToolCalls,
      completedToolCalls,
    );
    if (message) {
      if (message.role === "user") {
        const trackedId = inputTracker.inputIdFor(event.message);
        if (trackedId) {
          message.remoteInputId = trackedId;
        } else {
          const localIndex = pendingLocalInteractiveTexts.indexOf(message.text);
          if (localIndex >= 0) {
            pendingLocalInteractiveTexts.splice(localIndex, 1);
          } else if (pendingRemoteInputs.length > 0) {
            const exactIndex = pendingRemoteInputs.findIndex((entry) => entry.text === message.text);
            const matched = exactIndex >= 0
              ? pendingRemoteInputs.splice(exactIndex, 1)[0]
              : pendingLocalInteractiveTexts.length === 0
                ? pendingRemoteInputs.shift()
                : undefined;
            if (matched) message.remoteInputId = matched.inputId;
          }
        }
      }
      emitSessionEvent({ type: "message", message });
      if (message.role === "toolResult" && message.toolCallId) {
        pendingToolCalls.delete(message.toolCallId);
        completedToolCalls.delete(message.toolCallId);
      }
    }
    if (event.message.role === "assistant") {
      lastStreamText = null;
      lastThinkingText = null;
    }
    syncSessionName();
  });

  pi.on("tool_execution_start", async (event) => {
    const toolCall = {
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: sanitizeStructuredData(event.args),
      startedAt: Date.now(),
    };
    setBoundedMapEntry(pendingToolCalls, event.toolCallId, toolCall);
    emitSessionEvent({
      type: "tool_start",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: toolCall.args,
    });
  });

  pi.on("tool_execution_update", async (event) => {
    const previous = pendingToolCalls.get(event.toolCallId);
    const partial = sanitizePartialToolResult(event.partialResult);
    const nextToolCall = {
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: previous?.args ?? sanitizeStructuredData((event as any).args),
      startedAt: previous?.startedAt,
      text: partial.text || previous?.text,
      details: partial.details ?? previous?.details,
      durationMs: previous?.durationMs,
    };
    setBoundedMapEntry(pendingToolCalls, event.toolCallId, nextToolCall);
    const now = Date.now();
    const lastUpdate = lastToolUpdateTimes.get(event.toolCallId) || 0;
    if (now - lastUpdate < 120) return;
    if (
      nextToolCall.text === previous?.text &&
      JSON.stringify(nextToolCall.details ?? null) === JSON.stringify(previous?.details ?? null)
    ) {
      return;
    }
    lastToolUpdateTimes.set(event.toolCallId, now);
    emitSessionEvent({
      type: "tool_update",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: nextToolCall.args,
      text: nextToolCall.text,
      details: nextToolCall.details,
    });
  });

  pi.on("tool_execution_end", async (event) => {
    const started = pendingToolCalls.get(event.toolCallId);
    pendingToolCalls.delete(event.toolCallId);
    lastToolUpdateTimes.delete(event.toolCallId);
    setBoundedMapEntry(completedToolCalls, event.toolCallId, {
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: started?.args ?? sanitizeStructuredData((event as any).args),
      startedAt: started?.startedAt,
      text: extractToolResultText((event.result as any)?.content) || started?.text,
      details: sanitizeStructuredData((event.result as any)?.details) ?? started?.details,
      durationMs: started?.startedAt ? Date.now() - started.startedAt : undefined,
    });
    emitSessionEvent({
      type: "tool_end",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      isError: event.isError,
    });
  });

  pi.on("model_select", async (event) => {
    emitSessionEvent({
      type: "model",
      modelId: event.model.id,
      contextWindowTokens: getContextWindowTokens(event.model),
    });
    if (!modelController.isConfiguring()) {
      emitSessionEvent({ type: "configuration", configuration: modelController.configuration() });
    }
  });

  // Runtimes that do not expose this optional event still publish configuration
  // after remote changes and in their reconnect snapshot.
  try {
    pi.on("thinking_level_select", async () => {
      if (!modelController.isConfiguring()) {
        emitSessionEvent({ type: "configuration", configuration: modelController.configuration() });
      }
    });
  } catch {
    // Unsupported event on an older runtime.
  }

  pi.on("session_shutdown", async () => {
    lifecycleGeneration += 1;
    connectGeneration += 1;
    shuttingDown = true;
    releasing = false;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (sessionStatePoller) {
      clearInterval(sessionStatePoller);
      sessionStatePoller = null;
    }
    clearSocketHeartbeat();
    closeSocket("session shutdown");
    clearStatusBar();
    inputTracker.reset();
    currentSessionGuid = null;
    lastStreamText = null;
    lastThinkingText = null;
    pendingAssistantAbortMessage = false;
    pendingRemoteInputs.length = 0;
    pendingLocalInteractiveTexts.length = 0;
    pendingLocalQueuedInputs.length = 0;
    pendingToolCalls.clear();
    completedToolCalls.clear();
    lastToolUpdateTimes.clear();
    sessionContextTokens = null;
    sessionCostUsd = null;
    lastReportedSessionName = null;
    lastReportedHasPendingMessages = false;
    ctx = null;
  });

  pi.registerCommand("toilet-pi", {
    description: "Manage toilet-pi setup and status",
    handler: async (args, context) => {
      try {
        const command = parseToiletPiCommand(args);
        if (command.action === "help") {
          if (context.hasUI) context.ui.notify(TOILET_PI_COMMAND_USAGE, "info");
          return;
        }
        if (command.action === "status") {
          if (!context.hasUI) return;
          const status = connectionConfig
            ? isOpen()
              ? "connected"
              : ws?.readyState === WebSocket.CONNECTING
                ? "connecting"
                : "disconnected"
            : "unconfigured";
          const mobileUrl = getMobileUrl();
          context.ui.notify(
            connectionConfig
              ? `toilet-pi ${ROLE}: ${status} (${connectionConfig.serverUrl})${mobileUrl ? ` · mobile: ${mobileUrl}` : ""}`
              : "toilet-pi is not configured yet. Run /toilet-pi setup.",
            "info",
          );
          return;
        }
        if (command.connectUrl) {
          await configureToiletPi(command.connectUrl, context);
          return;
        }
        await promptForToiletPiUrl(context);
      } catch (error) {
        if (!context.hasUI) return;
        context.ui.notify(
          redactUrlTokens(
            error instanceof Error ? error.message : "Failed to run toilet-pi command",
          ),
          "error",
        );
      }
    },
  });
}

function sanitizeMessage(
  message: any,
  toolCalls: Map<string, ToolCallInfo> = new Map(),
  completedToolCalls: Map<string, ToolCallInfo> = new Map(),
): SanitizedMessage | null {
  if (!message || typeof message !== "object") return null;

  if (message.role === "user") {
    const text = extractUserText(message.content);
    if (!text) return null;
    return {
      role: "user",
      timestamp: message.timestamp,
      text,
    };
  }

  if (message.role === "assistant") {
    const text = extractAssistantText(message.content);
    const thinkingText = extractAssistantThinkingText(message.content);
    const errorMessage = message.stopReason === "error" && typeof message.errorMessage === "string"
      ? normalizeText(message.errorMessage)
      : "";
    if (!text && !thinkingText && message.stopReason === "toolUse") return null;
    return {
      role: "assistant",
      timestamp: message.timestamp,
      text: formatAssistantText(text, errorMessage, message.stopReason),
      thinkingText: thinkingText || undefined,
      stopReason: message.stopReason,
    };
  }

  if (message.role === "bashExecution") {
    const output = normalizeText(String(message.output || ""));
    const details = sanitizeStructuredData({
      exitCode: message.exitCode,
      cancelled: !!message.cancelled,
      truncated: !!message.truncated,
      fullOutputPath: message.fullOutputPath,
      excludeFromContext: !!message.excludeFromContext,
    });
    return {
      role: "toolResult",
      timestamp: message.timestamp,
      toolName: "bash",
      text: output,
      isError: !!message.cancelled || (typeof message.exitCode === "number" && message.exitCode !== 0),
      args: sanitizeStructuredData({
        command: String(message.command || ""),
        excludeFromContext: !!message.excludeFromContext,
      }),
      details,
    };
  }

  if (message.role === "toolResult") {
    const toolCall = message.toolCallId
      ? completedToolCalls.get(message.toolCallId) || toolCalls.get(message.toolCallId)
      : null;
    return {
      role: "toolResult",
      timestamp: message.timestamp,
      toolCallId: message.toolCallId,
      toolName: message.toolName || toolCall?.toolName || "tool",
      text: extractToolResultText(message.content) || toolCall?.text || "",
      isError: !!message.isError,
      args: toolCall?.args,
      details: sanitizeStructuredData(message.details) ?? toolCall?.details,
      durationMs: toolCall?.durationMs,
    };
  }

  return null;
}

function extractUserText(content: any) {
  if (typeof content === "string") return normalizeText(content);
  if (!Array.isArray(content)) return "";
  return normalizeText(
    content.map(extractContentPart).filter(Boolean).join(""),
  );
}

function extractAssistantText(content: any) {
  if (!Array.isArray(content)) return "";
  return normalizeText(
    content
      .filter((part: any) => part?.type === "text")
      .map((part: any) => part.text || "")
      .join(""),
  );
}

function extractAssistantThinkingText(content: any) {
  if (!Array.isArray(content)) return "";
  return normalizeText(
    content
      .filter((part: any) => part?.type === "thinking")
      .map((part: any) => part.thinking || "")
      .join("\n\n"),
  );
}

function formatAssistantText(text: string, errorMessage: string, stopReason: any) {
  if (errorMessage) {
    const formattedError = /^error\s*:/i.test(errorMessage)
      ? errorMessage
      : `Error: ${errorMessage}`;
    return normalizeText(text ? `${text}\n\n${formattedError}` : formattedError);
  }
  return text || (stopReason === "toolUse" ? "" : `[${stopReason || "done"}]`);
}

function extractToolCalls(content: any): ToolCallInfo[] {
  if (!Array.isArray(content)) return [];
  return content
    .filter((part: any) => part?.type === "toolCall" && part?.id && part?.name)
    .map((part: any) => ({
      toolCallId: String(part.id),
      toolName: String(part.name),
      args: sanitizeStructuredData(parseToolArguments(part.arguments)),
    }));
}

function extractToolResultText(content: any) {
  if (!Array.isArray(content)) return "";
  return normalizeText(
    content.map(extractContentPart).filter(Boolean).join(""),
  );
}

function sanitizePartialToolResult(partialResult: any) {
  if (!partialResult || typeof partialResult !== "object") {
    return { text: "", details: undefined };
  }
  return {
    text: extractToolResultText((partialResult as any).content),
    details: sanitizeStructuredData((partialResult as any).details),
  };
}

function extractContentPart(part: any) {
  if (!part || typeof part !== "object") return "";
  if (part.type === "text") return part.text || "";
  if (part.type === "image") return "\n[image]\n";
  return "";
}

function normalizeText(text: string) {
  return truncateTextForServer(
    String(text || "")
      .replace(/\r\n/g, "\n")
      .trim(),
  );
}

function parseToolArguments(argumentsValue: any) {
  if (typeof argumentsValue !== "string") return argumentsValue;
  try {
    return JSON.parse(argumentsValue);
  } catch {
    return argumentsValue;
  }
}

function normalizeTimestamp(value: any) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

function sanitizeStructuredData(value: any, depth = 0): any {
  if (value == null) return value;
  if (typeof value === "string") {
    return truncateTextForServer(value.replace(/\r\n/g, "\n"));
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth >= 5) return "[truncated nested data]";
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((entry) => sanitizeStructuredData(entry, depth + 1));
  }
  if (typeof value === "object") {
    const result: Record<string, any> = {};
    for (const [key, entry] of Object.entries(value).slice(0, 50)) {
      result[key] = sanitizeStructuredData(entry, depth + 1);
    }
    return result;
  }
  return String(value);
}

async function waitUntilIdle(ctx: ExtensionContext, timeoutMs: number) {
  const start = Date.now();
  while (!ctx.isIdle()) {
    if (Date.now() - start > timeoutMs) return;
    await sleep(50);
  }
}

function limitHistoryByBytes(
  history: SanitizedMessage[],
  maxBytes: number,
): SanitizedMessage[] {
  let bytes = 0;
  let start = history.length;
  while (start > 0) {
    let entryBytes = 0;
    try {
      entryBytes = Buffer.byteLength(JSON.stringify(history[start - 1]), "utf8");
    } catch {
      start -= 1;
      continue;
    }
    if (bytes + entryBytes > maxBytes) break;
    bytes += entryBytes;
    start -= 1;
  }
  return history.slice(start);
}

function truncateTextForServer(
  value: string,
  maxBytes = MAX_SERVER_TEXT_BYTES,
  suffix = SERVER_TEXT_TRUNCATION_SUFFIX,
) {
  const text = String(value || "");
  if (!text) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;

  const safeSuffix = Buffer.byteLength(suffix, "utf8") >= maxBytes
    ? ""
    : suffix;
  const suffixBytes = Buffer.byteLength(safeSuffix, "utf8");
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = text.slice(0, mid);
    if (Buffer.byteLength(candidate, "utf8") + suffixBytes <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  if (low > 0) {
    const prevCode = text.charCodeAt(low - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      low -= 1;
    }
  }
  return `${text.slice(0, low)}${safeSuffix}`;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
