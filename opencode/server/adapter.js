import os from "node:os";
import { randomUUID } from "node:crypto";
import { watchFile, unwatchFile } from "node:fs";
import { createRunnerSocketFactory } from "../../runner-socket.js";
import {
  buildConnectUrl,
  getToiletPiConfigPath,
  parseToiletPiInput,
  readToiletPiConfig,
  redactUrlTokens,
  writeToiletPiConfig,
} from "../../toilet-pi-config.js";
import {
  projectToolResult,
  readHistoryPage,
  sanitizeRow,
  sanitizeOpenCodeHistory,
  sanitizeOpenCodeMessage,
} from "./history.js";

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const RECONNECT_MAX_MS = 30_000;
const PING_INTERVAL_MS = 25_000;
const PONG_TIMEOUT_MS = 10_000;
// Background Desktop windows can throttle timers to once a minute.
const WINDOW_LEASE_MS = 120_000;
const MESSAGE_PREFIX = "msg_toilet_pi_";
const PERMISSION_REPLY = /^\s*(y|yes|allow|always|n|no|deny|reject)(?:\s+(\S+))?\s*[.!]?\s*$/i;

function sessionDirectory(session) {
  return session?.location?.directory || null;
}

function sessionConfiguration(session) {
  const variant = session?.model?.variant;
  return {
    provider: session?.model?.providerID || null,
    modelId: session?.model?.id || null,
    thinkingLevel: THINKING_LEVELS.has(variant) ? variant : null,
  };
}

function contextTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return null;
  for (const key of ["total", "totalTokens", "input"]) {
    if (typeof tokens[key] === "number" && Number.isFinite(tokens[key])) return tokens[key];
  }
  return null;
}

function isSessionBusy(session) {
  const busy = session?.time?.busy;
  const idle = session?.time?.idle;
  return typeof busy === "number" && (typeof idle !== "number" || busy > idle);
}

function eventSessionID(event) {
  return event?.data?.sessionID || null;
}

function messageID(inputId) {
  return `${MESSAGE_PREFIX}${String(inputId).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 180)}`;
}

function errorText(error) {
  return redactUrlTokens(error instanceof Error ? error.message : String(error));
}

export class OpenCodeToiletPiAdapter {
  constructor(context, options = {}) {
    this.context = context;
    this.hostId = options.hostId || process.env.TOILET_PI_HOST_ID || os.hostname();
    this.hostname = options.hostname || os.hostname();
    this.locationDirectory = context.location.directory;
    this.launchEnabled = process.env.TOILET_PI_DISABLE_LAUNCH !== "1";
    this.log = options.log || ((text) => console.error(`[toilet-pi opencode] ${redactUrlTokens(text)}`));
    this.loadConfig = options.loadConfig || (async () => {
      if (process.env.TOILET_PI_SERVER_URL) {
        try {
          return parseToiletPiInput(process.env.TOILET_PI_SERVER_URL);
        } catch {
          return null;
        }
      }
      return readToiletPiConfig();
    });
    this.saveConfig = options.saveConfig || writeToiletPiConfig;
    this.configPath = !options.loadConfig && !process.env.TOILET_PI_SERVER_URL ? getToiletPiConfigPath() : null;
    this.configRevision = 0;
    this.configChanged = () => this.reloadConfig().catch((error) => this.log(errorText(error)));
    this.createSocket = options.createSocket || createRunnerSocketFactory({
      log: (text) => this.log(`WebSocket ${text}`),
    });
    this.bridges = new Map();
    this.windows = new Map();
    this.eventController = null;
    this.eventTask = null;
    this.config = null;
    this.stopped = false;
  }

  async start() {
    if (this.configPath) watchFile(this.configPath, { persistent: false, interval: 500 }, this.configChanged);
    try {
      await this.reloadConfig();
      await this.restoreRemoteLaunches();
    } catch (error) {
      await this.stop();
      throw error;
    }
    this.eventController = new AbortController();
    this.eventTask = this.consumeEvents(this.eventController.signal);
    this.windowTimer = setInterval(() => this.expireWindows(), 15_000);
    this.windowTimer.unref();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.windowTimer);
    this.windows.clear();
    if (this.configPath) unwatchFile(this.configPath, this.configChanged);
    this.eventController?.abort();
    for (const bridge of this.bridges.values()) bridge.stop();
    this.bridges.clear();
    try {
      await this.eventTask;
    } catch {
      // Abort and stream shutdown are expected during plugin cleanup.
    }
  }

  async configure(value) {
    const config = parseToiletPiInput(value);
    const saved = await this.saveConfig(config);
    ++this.configRevision;
    this.applyConfig(saved);
    return saved;
  }

  async reloadConfig() {
    const revision = ++this.configRevision;
    const config = await this.loadConfig();
    if (!this.stopped && revision === this.configRevision) this.applyConfig(config);
  }

  applyConfig(config) {
    if (this.config?.serverUrl === config?.serverUrl && this.config?.token === config?.token) return;
    this.config = config;
    for (const bridge of this.bridges.values()) bridge.reconnect();
  }

  status() {
    return {
      configured: !!this.config,
      serverUrl: this.config?.serverUrl || null,
      sessions: [...this.bridges.values()].map((bridge) => ({
        sessionID: bridge.sessionID,
        connected: bridge.isOpen(),
      })),
    };
  }

  async restoreRemoteLaunches() {
    let cursor;
    do {
      const page = await this.context.session.list({
        limit: 100,
        ...(cursor ? { cursor } : { directory: this.locationDirectory, archived: false }),
      });
      for (const session of page.data || []) {
        if (!session.parentID && session.metadata?.toiletPiLaunchRequestId) this.ensureBridge(session);
      }
      cursor = page.cursor?.next || undefined;
    } while (cursor);
  }

  async setOpenTabs(windowID, sessionIDs) {
    if (this.stopped) return;
    const ids = new Set(sessionIDs);
    if (ids.size) this.windows.set(windowID, { ids, expires: Date.now() + WINDOW_LEASE_MS });
    else this.windows.delete(windowID);
    this.closeUnviewedBridges();
    await Promise.all([...ids].map(async sessionID => {
      if (this.bridges.has(sessionID)) return;
      const session = await this.context.session.get({ sessionID });
      // The tab, session or plugin may have closed during the lookup.
      if (this.isViewed(sessionID) && session?.id === sessionID &&
          session.time?.archived == null && sessionDirectory(session) === this.locationDirectory) {
        this.ensureBridge(session);
      }
    }));
  }

  isViewed(sessionID) {
    for (const { ids } of this.windows.values()) {
      if (ids.has(sessionID)) return true;
    }
    return false;
  }

  expireWindows(now = Date.now()) {
    for (const [id, window] of this.windows) {
      if (window.expires <= now) this.windows.delete(id);
    }
    this.closeUnviewedBridges();
  }

  closeUnviewedBridges() {
    for (const bridge of this.bridges.values()) {
      if (!bridge.launchRequestId && !this.isViewed(bridge.sessionID)) this.removeBridge(bridge.sessionID);
    }
  }

  ensureBridge(session, launchRequestId = null) {
    if (!session?.id) return null;
    const known = this.bridges.get(session.id);
    if (known) {
      known.updateSession(session);
      return known;
    }
    // Native child sessions can inherit their parent's metadata.
    const correlation = launchRequestId ?? (!session.parentID && session.metadata?.toiletPiLaunchRequestId);
    const bridge = new SessionBridge(this, session, typeof correlation === "string" ? correlation : null);
    this.bridges.set(session.id, bridge);
    if (this.config) bridge.start();
    return bridge;
  }

  async consumeEvents(signal) {
    try {
      for await (const event of this.context.event.subscribe({ signal })) {
        if (signal.aborted) break;
        try {
          await this.handleEvent(event);
        } catch (error) {
          this.log(`event ${event.type} failed: ${errorText(error)}`);
        }
      }
    } catch (error) {
      if (!signal.aborted) this.log(`event stream stopped: ${errorText(error)}`);
    }
  }

  async handleEvent(event) {
    const sessionID = eventSessionID(event);
    if (event.type === "session.archived" || event.type === "session.deleted" ||
        (event.type === "session.moved" && event.data.location?.directory !== this.locationDirectory)) {
      for (const { ids } of this.windows.values()) ids.delete(sessionID);
      this.removeBridge(sessionID);
      return;
    }
    if (event.type === "session.unarchived" || event.type === "session.moved") {
      const session = await this.context.session.get({ sessionID });
      if (sessionDirectory(session) === this.locationDirectory &&
          (this.isViewed(sessionID) || (!session.parentID && session.metadata?.toiletPiLaunchRequestId))) {
        this.ensureBridge(session);
      }
      return;
    }
    const bridge = sessionID ? this.bridges.get(sessionID) : null;
    if (bridge) {
      await bridge.handleEvent(event);
      return;
    }
  }

  connectUrl() {
    return this.config ? buildConnectUrl(this.config) : null;
  }

  removeBridge(sessionID) {
    const bridge = this.bridges.get(sessionID);
    if (!bridge) return;
    bridge.stop();
    this.bridges.delete(sessionID);
  }
}

class SessionBridge {
  constructor(adapter, session, launchRequestId) {
    this.adapter = adapter;
    this.context = adapter.context;
    this.session = session;
    this.sessionID = session.id;
    this.launchRequestId = launchRequestId;
    this.socket = null;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.pongTimer = null;
    this.reconnectAttempt = 0;
    this.stopped = false;
    this.busy = isSessionBusy(session);
    this.streamText = "";
    this.streamThinking = "";
    this.streaming = false;
    this.activeTools = new Map();
    this.inputs = new Map();
    this.inputByMessage = new Map();
    this.pendingMessages = new Map();
    this.runningInputs = new Set();
    this.permissions = new Map();
  }

  updateSession(session) {
    this.session = session;
  }

  isOpen() {
    return this.socket?.readyState === 1;
  }

  start() {
    this.stopped = false;
    void this.connect();
  }

  stop() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.clearHeartbeat();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.removeAllListeners?.("message");
      socket.on?.("error", () => {});
      try {
        socket.close(1000, "plugin unloaded");
      } catch {
        // Ignore.
      }
    }
  }

  reconnect() {
    const wasStopped = this.stopped;
    this.stop();
    this.stopped = wasStopped;
    if (!this.stopped && this.adapter.config) this.start();
  }

  send(payload) {
    if (!this.isOpen()) return false;
    try {
      this.socket.send(JSON.stringify(payload));
      return true;
    } catch (error) {
      this.adapter.log(`send failed for ${this.sessionID}: ${errorText(error)}`);
      try {
        this.socket.terminate();
      } catch {
        // Ignore.
      }
      return false;
    }
  }

  emit(event) {
    this.send({ type: "session_event", sessionGuid: this.sessionID, event });
  }

  async connect() {
    const url = this.adapter.connectUrl();
    if (this.stopped || !url || this.socket) return;
    const socket = this.adapter.createSocket(url);
    this.socket = socket;
    socket.on("open", async () => {
      if (this.socket !== socket) return;
      this.reconnectAttempt = 0;
      this.startHeartbeat(socket);
      try {
        await this.sendHello();
      } catch (error) {
        this.adapter.log(`snapshot failed for ${this.sessionID}: ${errorText(error)}`);
        socket.terminate();
      }
    });
    socket.on("message", async (data) => {
      if (this.socket !== socket) return;
      let message;
      try {
        message = JSON.parse(data.toString());
      } catch {
        return;
      }
      await this.handleServerMessage(message);
    });
    socket.on("close", (code, reason) => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.clearHeartbeat();
      if (this.stopped || reason.toString() === "replaced" || code === 1008) return;
      this.scheduleReconnect();
    });
    socket.on("error", (error) => {
      if (this.socket === socket) {
        this.adapter.log(`socket error for ${this.sessionID}: ${errorText(error)}`);
      }
    });
  }

  scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    const base = Math.min(RECONNECT_MAX_MS, 1000 * 2 ** Math.min(this.reconnectAttempt, 5));
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.reconnectAttempt++;
      void this.connect();
    }, delay);
  }

  startHeartbeat(socket) {
    this.clearHeartbeat();
    socket.on("pong", () => {
      if (this.socket !== socket) return;
      if (this.pongTimer) clearTimeout(this.pongTimer);
      this.pongTimer = null;
    });
    this.heartbeatTimer = setInterval(() => {
      if (this.socket !== socket || socket.readyState !== 1) return;
      try {
        socket.ping();
        if (this.pongTimer) clearTimeout(this.pongTimer);
        this.pongTimer = setTimeout(() => socket.terminate(), PONG_TIMEOUT_MS);
      } catch {
        socket.terminate();
      }
    }, PING_INTERVAL_MS);
  }

  clearHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.heartbeatTimer = null;
    this.pongTimer = null;
  }

  async refreshSession() {
    this.session = await this.context.session.get({ sessionID: this.sessionID });
    return this.session;
  }

  async history() {
    return sanitizeOpenCodeHistory(
      await this.context.session.context({ sessionID: this.sessionID }),
    );
  }

  async sendHello() {
    const session = await this.refreshSession();
    const permissions = await this.context.permission.list({ sessionID: this.sessionID });
    this.permissions = new Map(permissions.map((request) => [request.id, request]));
    const history = await this.history();
    history.push(...permissions.map((request) => this.permissionMessage(request)));
    this.send({
      type: "hello",
      role: "interactive",
      capabilities: [
        "model_control_v1",
        "input_tracking_v1",
        "history_v1",
        "agent_settled_v1",
        ...(this.adapter.launchEnabled ? ["launch_new_v1"] : []),
      ],
      configuration: sessionConfiguration(session),
      hostId: this.adapter.hostId,
      hostname: this.adapter.hostname,
      launchRequestId: this.launchRequestId,
      sessionGuid: this.sessionID,
      sessionFile: null,
      sessionName: session.title || null,
      cwd: sessionDirectory(session),
      model: session.model?.id || null,
      contextWindowTokens: null,
      contextTokens: contextTokens(session.tokens),
      costUsd: typeof session.cost === "number" ? session.cost : null,
      busy: this.busy,
      streamingText: this.streaming ? this.streamText : null,
      streamingThinkingText: this.streaming ? this.streamThinking : null,
      history,
      updatedAt: session.time?.updated || Date.now(),
    });
  }

  async handleServerMessage(message) {
    if (message.type === "input" && message.text) {
      await this.dispatchInput(message.text, message.inputId || null, "steer");
      return;
    }
    if (message.type === "abort" || message.type === "abort_and_release") {
      await this.rejectPermissions();
      await this.context.session.interrupt({ sessionID: this.sessionID, resume: false });
      return;
    }
    if (message.type === "terminate_session") {
      await this.rejectPermissions();
      await this.context.session.interrupt({ sessionID: this.sessionID, resume: false });
      await this.context.session.update({ sessionID: this.sessionID, archived: true });
      return;
    }
    if (message.type === "control_command") {
      await this.handleControl(message);
      return;
    }
    if (message.type === "session_request") {
      await this.handleSessionRequest(message);
      return;
    }
    if (message.type === "start_background_session") {
      await this.startSession(message);
    }
  }

  controlReply(requestId, data) {
    this.send({ type: "control_response", requestId, success: true, data });
  }

  controlError(requestId, code, message) {
    this.send({
      type: "control_response",
      requestId,
      success: false,
      error: { code, message },
    });
  }

  async handleControl(message) {
    if (message.sessionGuid !== this.sessionID) {
      this.controlError(message.requestId, "session_changed", "Session changed before execution");
      return;
    }
    try {
      if (message.operation === "send") {
        await this.dispatchInput(message.text || "", message.inputId, message.mode || "prompt");
        return;
      }
      if (message.operation === "abort") {
        await this.rejectPermissions();
        await this.context.session.interrupt({ sessionID: this.sessionID, resume: false });
        this.controlReply(message.requestId, { status: "requested" });
        return;
      }
      if (message.operation === "terminate") {
        await this.rejectPermissions();
        await this.context.session.interrupt({ sessionID: this.sessionID, resume: false });
        this.controlReply(message.requestId, { status: "requested" });
        try {
          await this.context.session.update({ sessionID: this.sessionID, archived: true });
        } catch (error) {
          this.adapter.log(`archive failed for ${this.sessionID}: ${errorText(error)}`);
        }
        return;
      }
      if (message.operation === "history") {
        const messages = await this.context.session.context({ sessionID: this.sessionID });
        this.controlReply(message.requestId, { history: readHistoryPage(messages, message) });
        return;
      }
      this.controlError(message.requestId, "unsupported", "Unsupported control operation");
    } catch (error) {
      this.controlError(message.requestId, error?.code === "cursor_not_found" ? error.code : "runtime_error", errorText(error));
    }
  }

  async dispatchInput(text, inputId, mode) {
    if (!inputId || !text) {
      if (inputId) this.inputStatus(inputId, "failed");
      return;
    }
    if (this.inputs.has(inputId)) return;
    this.inputs.set(inputId, { state: "submitted" });
    this.inputStatus(inputId, "submitted");
    if (await this.maybeReplyPermission(inputId, text)) return;
    if (mode === "prompt" && this.busy) {
      this.inputs.get(inputId).state = "failed";
      this.inputStatus(inputId, "failed");
      return;
    }
    const id = messageID(inputId);
    this.inputs.get(inputId).messageID = id;
    this.inputByMessage.set(id, inputId);
    try {
      await this.context.session.prompt({
        sessionID: this.sessionID,
        id,
        text,
        metadata: { toiletPiInputId: inputId, source: "toilet-pi" },
        delivery: mode === "followUp" ? "queue" : "steer",
      });
    } catch (error) {
      this.inputs.get(inputId).state = "failed";
      this.inputStatus(inputId, "failed");
      this.emit({ type: "remote_input_failed", inputId });
      this.adapter.log(`prompt failed for ${this.sessionID}: ${errorText(error)}`);
    }
  }

  inputStatus(inputId, state) {
    this.emit({
      type: "input_status",
      input: { inputId, sessionGuid: this.sessionID, state, updatedAt: Date.now() },
    });
  }

  queueInputID(inboxID) {
    // A queued native message can outlive the bridge that admitted it.
    return this.inputByMessage.get(inboxID) ??
      (inboxID.startsWith(MESSAGE_PREFIX) ? inboxID.slice(MESSAGE_PREFIX.length) : inboxID);
  }

  notice(message) {
    this.emit({
      type: "message",
      message: {
        timestamp: Date.now(),
        entryId: `toilet-pi-${randomUUID()}`,
        ...message,
      },
    });
  }

  permissionMessage(request) {
    const resources = (request.resources || []).slice(0, 20);
    const resourceText = resources.length
      ? `\n\n${resources.map((resource) => `- ${resource}`).join("\n")}`
      : "";
    return {
      entryId: `toilet-pi-permission-${request.id}`,
      role: "assistant",
      timestamp: request.time?.created || Date.now(),
      stopReason: "permission",
      text:
        `🔐 OpenCode requests permission for ${request.action}.` +
        `${request.message ? ` ${request.message}` : ""}${resourceText}\n\n` +
        `Reply \`yes ${request.id}\`, \`always ${request.id}\`, or \`no ${request.id}\`` +
        `${this.permissions.size === 1 ? " (or just yes / always / no)" : ""}.`,
    };
  }

  async maybeReplyPermission(inputId, text) {
    if (this.permissions.size === 0) return false;
    const match = PERMISSION_REPLY.exec(text);
    if (!match) return false;
    const requestID = match[2] ||
      (this.permissions.size === 1 ? this.permissions.keys().next().value : undefined);
    if (!requestID || !this.permissions.has(requestID)) return false;
    const answer = match[1].toLowerCase();
    const decision = answer === "always"
      ? "always"
      : /^(y|yes|allow)$/.test(answer)
        ? "once"
        : "reject";
    this.notice({ role: "user", text: text.trim(), remoteInputId: inputId });
    try {
      await this.context.permission.reply({
        sessionID: this.sessionID,
        requestID,
        decision,
      });
      this.inputs.get(inputId).state = "running";
      this.inputStatus(inputId, "running");
      this.inputs.get(inputId).state = "settled";
      this.inputStatus(inputId, "settled");
    } catch (error) {
      this.inputs.get(inputId).state = "failed";
      this.inputStatus(inputId, "failed");
      this.adapter.log(`permission reply failed for ${this.sessionID}: ${errorText(error)}`);
    }
    return true;
  }

  async rejectPermissions() {
    const pending = [...this.permissions.keys()];
    await Promise.allSettled(pending.map((requestID) =>
      this.context.permission.reply({
        sessionID: this.sessionID,
        requestID,
        decision: "reject",
        message: "Aborted remotely from Toilet-Pi",
      })));
    for (const requestID of pending) this.permissions.delete(requestID);
  }

  async handleSessionRequest(message) {
    const reply = {
      type: "session_response",
      requestId: message.requestId,
      sessionGuid: this.sessionID,
    };
    try {
      const session = await this.refreshSession();
      if (message.operation === "get_config") {
        this.send({ ...reply, success: true, data: { configuration: sessionConfiguration(session) } });
        return;
      }
      const modelPage = await this.context.model.list();
      const models = (modelPage.data || []).map((model) => ({
        provider: model.providerID,
        id: model.id,
        name: model.name || model.id,
        thinkingLevels: (model.variants || [])
          .map((variant) => variant.id)
          .filter((level) => THINKING_LEVELS.has(level)),
      }));
      if (message.operation === "get_models") {
        this.send({
          ...reply,
          success: true,
          data: { configuration: sessionConfiguration(session), models },
        });
        return;
      }
      if (message.operation !== "configure") throw new Error("Unsupported session operation");
      if (this.busy) {
        this.send({ ...reply, success: false, error: { code: "busy", message: "Session is busy" } });
        return;
      }
      const selectsModel = message.provider !== undefined || message.modelId !== undefined;
      if ((selectsModel && (!message.provider || !message.modelId)) ||
          (!selectsModel && message.thinkingLevel === undefined)) {
        this.send({
          ...reply,
          success: false,
          error: {
            code: "invalid_selection",
            message: "Specify provider/model together, a thinking level, or both",
          },
        });
        return;
      }
      const providerID = selectsModel ? message.provider : session.model?.providerID;
      const id = selectsModel ? message.modelId : session.model?.id;
      const model = models.find((candidate) =>
        candidate.provider === providerID && candidate.id === id);
      if (!model) {
        this.send({ ...reply, success: false, error: { code: "unavailable_model", message: "Model is unavailable" } });
        return;
      }
      if (message.thinkingLevel !== undefined &&
          !model.thinkingLevels.includes(message.thinkingLevel)) {
        this.send({ ...reply, success: false, error: { code: "unsupported_level", message: "Variant is unsupported" } });
        return;
      }
      await this.context.session.switchModel({
        sessionID: this.sessionID,
        model: {
          providerID,
          id,
          ...(message.thinkingLevel !== undefined
            ? { variant: message.thinkingLevel }
            : {}),
        },
      });
      const updated = await this.refreshSession();
      this.send({ ...reply, success: true, data: { configuration: sessionConfiguration(updated) } });
    } catch (error) {
      this.send({
        ...reply,
        success: false,
        error: { code: "runtime_error", message: errorText(error) },
      });
    }
  }

  async startSession(message) {
    try {
      if (!this.adapter.launchEnabled) throw new Error("Remote launch is disabled");
      if (message.runtime) throw new Error(`OpenCode cannot launch runtime: ${message.runtime}`);
      if (message.createNew !== true || !message.cwd) throw new Error("Expected a new OpenCode session with a directory");
      const session = await this.context.session.create({
        location: { directory: message.cwd },
        metadata: { toiletPiLaunchRequestId: message.requestId || null },
      });
      const bridge = this.adapter.ensureBridge(session, message.requestId || null);
      bridge?.start();
      this.send({
        type: "runner_status",
        requestId: message.requestId,
        status: "starting",
      });
    } catch (error) {
      this.send({
        type: "runner_status",
        requestId: message.requestId,
        status: "error",
        error: errorText(error),
      });
    }
  }

  async handleEvent(event) {
    if (event.type === "session.renamed") {
      this.session.title = event.data.title;
      this.emit({ type: "session_name", sessionName: event.data.title });
      return;
    }
    if (event.type === "permission.asked") {
      this.permissions.set(event.data.id, event.data);
      this.emit({ type: "message", message: this.permissionMessage(event.data) });
      return;
    }
    if (event.type === "permission.replied") {
      const request = this.permissions.get(event.data.requestID);
      this.permissions.delete(event.data.requestID);
      const label = event.data.reply === "reject"
        ? "❌ Denied"
        : event.data.reply === "always"
          ? "✅ Always allowed"
          : "✅ Allowed";
      this.notice({
        role: "assistant",
        stopReason: "stop",
        text: `${label} ${request?.action || "permission"} (${event.data.requestID}).`,
      });
      return;
    }
    if (event.type === "session.model.selected") {
      this.session.model = event.data.model;
      this.emit({ type: "model", modelId: event.data.model.id });
      this.emit({ type: "configuration", configuration: sessionConfiguration(this.session) });
      return;
    }
    if (event.type === "session.usage.updated") {
      this.session.cost = event.data.cost;
      this.session.tokens = event.data.tokens;
      this.emit({
        type: "usage",
        contextTokens: contextTokens(event.data.tokens),
        costUsd: typeof event.data.cost === "number" ? event.data.cost : null,
      });
      return;
    }
    if (event.type === "session.execution.started") {
      this.busy = true;
      this.emit({ type: "busy", busy: true });
      return;
    }
    if (event.type === "session.execution.succeeded" ||
        event.type === "session.execution.failed" ||
        event.type === "session.execution.interrupted") {
      const state = event.type === "session.execution.succeeded"
        ? "settled"
        : event.type === "session.execution.interrupted"
          ? "aborted"
          : "failed";
      for (const inputId of this.runningInputs) {
        this.inputs.get(inputId).state = state;
        this.inputStatus(inputId, state);
      }
      this.runningInputs.clear();
      this.busy = false;
      this.emit({ type: "busy", busy: false });
      return;
    }
    if (event.type === "session.inbox.enqueued") {
      const { inboxID, item } = event.data;
      const text = item?.payload?.text;
      if (text) {
        // Delivery identifies the item but does not repeat its contents. Keep
        // the admitted (post-hook) text until delivery or cancellation.
        const [message] = sanitizeOpenCodeMessage({
          ...item.payload, id: inboxID, type: item.type, time: { created: event.created },
        });
        if (message) this.pendingMessages.set(inboxID, message);
        this.emit({
          type: "queued_input_add",
          queuedInput: {
            inputId: this.queueInputID(event.data.inboxID),
            text,
            timestamp: event.created || Date.now(),
          },
        });
      }
      return;
    }
    if (event.type === "session.inbox.delivered") {
      const inputId = this.inputByMessage.get(event.data.inboxID);
      if (inputId) {
        this.inputs.get(inputId).state = "running";
        this.runningInputs.add(inputId);
        this.inputStatus(inputId, "running");
      }
      this.emit({ type: "queued_input_remove", inputId: this.queueInputID(event.data.inboxID) });
      const queued = this.pendingMessages.get(event.data.inboxID);
      if (queued) {
        this.pendingMessages.delete(event.data.inboxID);
        this.emit({ type: "message", message: { ...queued, timestamp: event.created ?? queued.timestamp } });
      } else {
        // The item may already have been pending when this plugin loaded.
        const messages = await this.context.session.context({ sessionID: this.sessionID });
        const delivered = messages.find((entry) => entry.id === event.data.inboxID);
        if (delivered?.type === "user" || delivered?.type === "synthetic") {
          for (const message of sanitizeOpenCodeMessage(delivered)) this.emit({ type: "message", message });
        }
      }
      return;
    }
    if (event.type === "session.inbox.cancelled") {
      this.pendingMessages.delete(event.data.inboxID);
      const inputId = this.inputByMessage.get(event.data.inboxID);
      if (inputId) {
        this.inputs.get(inputId).state = "failed";
        this.inputStatus(inputId, "failed");
      }
      this.emit({ type: "queued_input_remove", inputId: this.queueInputID(event.data.inboxID) });
      return;
    }
    if (event.type === "session.step.started") {
      this.streaming = true;
      this.streamText = "";
      this.streamThinking = "";
      this.emit({ type: "assistant_stream_start" });
      return;
    }
    if (event.type === "session.text.delta") {
      this.streamText += event.data.delta;
      this.emit({
        type: "assistant_stream_update",
        text: this.streamText,
        thinkingText: this.streamThinking,
      });
      return;
    }
    if (event.type === "session.reasoning.delta") {
      this.streamThinking += event.data.delta;
      this.emit({
        type: "assistant_stream_update",
        text: this.streamText,
        thinkingText: this.streamThinking,
      });
      return;
    }
    if (event.type === "session.tool.input.started") {
      this.activeTools.set(event.data.id, {
        toolName: event.data.name,
        startedAt: event.created,
      });
      this.emit({
        type: "tool_start",
        toolCallId: event.data.id,
        toolName: event.data.name,
      });
      return;
    }
    if (event.type === "session.tool.called") {
      const known = this.activeTools.get(event.data.id) || {};
      known.args = event.data.input;
      known.startedAt = event.created;
      this.activeTools.set(event.data.id, known);
      this.emit({
        type: "tool_update",
        toolCallId: event.data.id,
        toolName: known.toolName,
        args: event.data.input,
      });
      return;
    }
    if (event.type === "session.tool.progress") {
      const known = this.activeTools.get(event.data.id) || {};
      known.details = event.data.metadata;
      this.activeTools.set(event.data.id, known);
      this.emit({
        type: "tool_update",
        toolCallId: event.data.id,
        toolName: known.toolName,
        args: known.args,
        details: event.data.metadata,
      });
      return;
    }
    if (event.type === "session.tool.success" || event.type === "session.tool.failed") {
      const known = this.activeTools.get(event.data.id) || {};
      const failed = event.type === "session.tool.failed";
      this.emit({
        type: "tool_end",
        toolCallId: event.data.id,
        toolName: known.toolName,
        isError: failed,
      });
      const result = projectToolResult(event.data.assistantMessageID, {
        id: event.data.id,
        name: known.toolName,
        time: { ran: known.startedAt, completed: event.created },
        state: {
          status: failed ? "error" : "completed",
          input: known.args,
          error: event.data.error,
          content: event.data.content,
          metadata: event.data.metadata ?? known.details,
        },
      }, event.created);
      this.emit({ type: "message", message: sanitizeRow(result) });
      this.activeTools.delete(event.data.id);
      return;
    }
    if (event.type === "session.shell.started" || event.type === "session.shell.ended") {
      const { shell, output } = event.data;
      if (event.type === "session.shell.started") {
        this.emit({ type: "tool_start", toolName: "shell", toolCallId: shell.id, args: { command: shell.command } });
      } else {
        const [message] = sanitizeOpenCodeMessage({
          type: "shell", id: shell.id, shellID: shell.id, command: shell.command,
          status: shell.status, exit: shell.exit, output,
          time: { created: shell.time.started, completed: shell.time.completed ?? event.created },
        });
        this.emit({ type: "tool_end", toolName: "shell", toolCallId: shell.id, isError: message.isError });
        this.emit({ type: "message", message });
      }
      return;
    }
    if (event.type === "session.step.ended" || event.type === "session.step.failed") {
      this.streaming = false;
      this.emit({ type: "assistant_stream_end" });
      try {
        const messages = await this.context.session.context({ sessionID: this.sessionID });
        const message = messages.find((entry) => entry.id === event.data.assistantMessageID);
        for (const sanitized of sanitizeOpenCodeMessage(message)) {
          // Tools publish their own results, including those that finish after the step.
          if (sanitized.role === "assistant") this.emit({ type: "message", message: sanitized });
        }
      } catch (error) {
        this.adapter.log(`could not read final message for ${this.sessionID}: ${errorText(error)}`);
      }
      this.streamText = "";
      this.streamThinking = "";
    }
  }
}

export function createOpenCodeToiletPiAdapter(context, options) {
  return new OpenCodeToiletPiAdapter(context, options);
}
