/**
 * One conversation with an ACP agent, and the single owner of its process. Two processes on the same session drift
 * apart without noticing, so the terminal, an editor and the web are all views of this one object: they submit
 * prompts, answer permissions and questions here, and follow its events.
 *
 * Events: `opened` (another conversation is on screen; redraw everything), `item` (item, "add" | "update" | "done"),
 * `busy`, `queue`, `input` (inputId, state), `permission`, `permission_closed`, `form`, `form_closed` (entry, answers, by), `config` (true when set from here), `usage`, `title`, `commands`,
 * `closed` (the agent process is gone).
 */

import { randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { spawnRuntimeCommand } from "../runtime-process.js";
import { formContent, readForm } from "./form.js";
import { RpcError, RpcPeer } from "./rpc.js";
import { clean, contentText, describeTool, isDone, oneLine, planText } from "./tools.js";

const PROTOCOL_VERSION = 1;
const START_TIMEOUT_MS = 60_000;
const EXIT_GRACE_MS = 2_000;
/** Output outside a turn has no end marker: a message is complete once it has been quiet this long. */
const QUIET_MS = 1_500;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const toLevel = (value) => (value === "none" ? "off" : THINKING_LEVELS.includes(value) ? value : null);

const freshState = (cwd) => ({
  sessionId: null, cwd, title: null, items: [], tools: new Map(), open: null, plan: null,
  options: [], modelIds: [], commands: [], usage: { used: null, size: null, cost: null },
});

/** `configOptions`, or the same thing built from the older `models` and `modes` fields. */
function readOptions(result) {
  if (Array.isArray(result?.configOptions)) return result.configOptions;
  const options = [];
  const { models, modes } = result ?? {};
  if (Array.isArray(models?.availableModels)) options.push({
    id: "model", name: "Model", category: "model", type: "select", legacy: "session/set_model", currentValue: models.currentModelId,
    options: models.availableModels.map((model) => ({ value: model.modelId, name: model.name, description: model.description })),
  });
  if (Array.isArray(modes?.availableModes)) options.push({
    id: "mode", name: "Mode", category: "mode", type: "select", legacy: "session/set_mode", currentValue: modes.currentModeId,
    options: modes.availableModes.map((mode) => ({ value: mode.id, name: mode.name, description: mode.description })),
  });
  return options;
}

export const optionChoices = (option) => (Array.isArray(option?.options) ? option.options.flatMap((entry) => (Array.isArray(entry?.options) ? entry.options : [entry])) : []);

export class AcpSession extends EventEmitter {
  #child = null;
  #peer = null;
  #stderr = "";
  #opening = null;
  #inflight = 0;
  #turn = null;
  #quietTimer = null;
  #closing = false;
  #restarting = false;
  #idPrefix = randomBytes(4).toString("hex");
  #nextItem = 1;
  #start;

  /** @param {{ name: string, command: string, args: string[], cwd: string, clientInfo?: object, clientCapabilities?: object, startAgent?: Function }} options */
  constructor({ name, command, args, cwd, clientInfo, clientCapabilities = {}, startAgent = spawnRuntimeCommand }) {
    super();
    this.agentName = name;
    this.command = command;
    this.args = args;
    this.clientInfo = clientInfo ?? { name: "toilet-pi", title: "Toilet-Pi", version: "1" };
    this.clientCapabilities = clientCapabilities;
    this.#start = startAgent;
    this.state = freshState(cwd);
    this.init = null;
    this.busy = false;
    this.queue = [];
    this.permissions = new Map();
    this.forms = new Map();
    /** An editor in front of this session takes what the terminal can't: other requests, and every raw update. */
    this.front = null;
    /** What to do about an expired sign-in. */
    this.signInHint = `Sign in with ${name} itself, then try again.`;
  }

  get sessionId() { return this.state.sessionId; }
  get cwd() { return this.state.cwd; }
  get title() { return this.state.title; }
  /** The agent's title, or the start of the first message for agents that give none. */
  get name() { return this.title ?? (oneLine(this.items.find((item) => item.type === "user")?.text).slice(0, 80) || null); }
  get items() { return this.state.items; }
  get usage() { return this.state.usage; }
  get commands() { return this.state.commands; }
  get closed() { return this.#peer === null || this.#peer.closed; }
  /** Antigravity takes another prompt into the running turn. It advertises nothing for it. */
  get steers() { return this.init?.agentInfo?.name === "Antigravity ACP Server"; }

  // --- the process -------------------------------------------------------------------------------------------------

  async start() {
    let child;
    try {
      child = this.#start(this.command, this.args, { cwd: this.cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      throw new Error(`Could not start ${this.command}: ${error.message}`);
    }
    this.#child = child;
    child.stderr?.on("data", (data) => { this.#stderr = (this.#stderr + data).slice(-4000); });
    const failed = new Promise((_, reject) => child.once("error", (error) => {
      reject(new Error(error.code === "ENOENT" ? `${this.command} was not found. Is it installed and on your PATH?` : `Could not start ${this.command}: ${error.message}`));
      this.#peer?.close();
    }));
    failed.catch(() => {});
    this.exited = new Promise((resolve) => { child.once("exit", resolve); child.once("error", resolve); });
    const peer = new RpcPeer(child.stdout, child.stdin);
    this.#peer = peer;
    peer.onNotification = (method, params) => this.#onNotification(method, params);
    peer.onRequest = (method, params, id) => this.#onRequest(method, params, id);
    peer.onClose = () => this.#onClosed();
    const init = peer.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientInfo: this.clientInfo, clientCapabilities: this.clientCapabilities });
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${this.agentName} did not answer; is \`${[this.command, ...this.args].join(" ")}\` an ACP agent?`)), START_TIMEOUT_MS); });
    try {
      this.init = await Promise.race([init, failed, timeout]);
    } catch (error) {
      // The spawn error and the agent's own last words both say more than "connection closed".
      await new Promise((resolve) => setTimeout(resolve, 50));
      await Promise.race([failed, Promise.resolve()]);
      throw error.code === -32000 && this.stderr ? new Error(`${this.agentName} stopped: ${this.stderr}`) : error;
    } finally {
      clearTimeout(timer);
    }
    return this.init;
  }

  /** The end of what the agent wrote to stderr. */
  get stderr() { return clean(this.#stderr).trim().split("\n").slice(-8).join("\n"); }

  #onClosed() {
    clearTimeout(this.#quietTimer);
    this.#dismiss("agent");
    this.emit("closed", { expected: this.#closing });
  }

  async close() {
    if (this.#closing) return this.exited;
    this.#closing = true;
    await this.#stopAgent();
  }

  async #stopAgent() {
    const child = this.#child;
    if (!child) return;
    try { child.stdin.end(); } catch { /* already gone */ }
    const gone = await Promise.race([this.exited.then(() => true), new Promise((resolve) => setTimeout(resolve, EXIT_GRACE_MS, false))]);
    this.#peer?.close();
    if (gone) return;
    // Agents started through a .cmd shim are grandchildren on Windows.
    if (process.platform === "win32" && child.pid) await new Promise((resolve) => execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, resolve));
    else child.kill("SIGKILL");
  }

  // --- signing in --------------------------------------------------------------------------------------------------

  /** Without a type, a method is one the agent carries out itself. */
  get authMethods() {
    return (Array.isArray(this.init?.authMethods) ? this.init.authMethods : []).filter((method) => typeof method?.id === "string" && ["agent", "terminal"].includes(method.type ?? "agent"));
  }

  /** The agent does the work, usually in the browser. Aborting stops the wait and tells the agent. */
  async authenticate(methodId, signal) {
    const peer = this.#peer;
    const answer = this.request("authenticate", { methodId });
    const aborted = new Promise((_, reject) => signal?.addEventListener("abort", () => {
      peer.cancel(answer.id);
      reject(signal.reason);
    }, { once: true }));
    await Promise.race([answer, aborted]);
  }

  /** The command behind a "terminal" method: the agent's own, with more arguments. Needs a restart afterwards. */
  startLogin(method) {
    return this.#start(this.command, this.loginArgs(method), { cwd: this.cwd, stdio: "inherit", env: { ...process.env, ...method.env } });
  }
  loginArgs(method) { return [...this.args, ...(Array.isArray(method.args) ? method.args : [])]; }

  /** Start the agent again and return to the conversation. */
  async restart() {
    if (this.busy) throw new Error("Wait for the agent to finish, or stop it first");
    const { sessionId, cwd } = this;
    const [model, effort, mode] = ["model", "thought_level", "mode"].map((category) => this.option(category)?.currentValue);
    this.#restarting = true;
    try {
      this.#peer.onClose = () => {};
      await this.#stopAgent();
      this.#stderr = "";
      await this.start();
      if (sessionId === null) return;
      await this.open({ sessionId: this.items.some((item) => item.type === "user") ? sessionId : null, cwd });
      await this.configure({ model, effort, mode }).catch((error) => this.notice(error.message, "error"));
    } finally {
      this.#restarting = false;
    }
    this.#drain();
  }

  /** For requests this class has no opinion about (listing, authentication, extensions). */
  request(method, params) {
    if (!this.#peer) return Promise.reject(new RpcError(-32000, "The agent is not running"));
    return this.#peer.request(method, params);
  }

  notify(method, params) { this.#peer?.notify(method, params); }

  // --- conversations -----------------------------------------------------------------------------------------------

  /** Start a conversation, or load `sessionId` with its history. On failure the current one stays. */
  async open({ sessionId = null, cwd = this.cwd, method = null, params = {} } = {}) {
    if (this.busy) throw new Error("Wait for the agent to finish, or stop it first");
    const capabilities = this.init?.agentCapabilities ?? {};
    if (sessionId !== null) method ??= capabilities.loadSession ? "session/load" : capabilities.sessionCapabilities?.resume ? "session/resume" : null;
    else method ??= "session/new";
    if (method === null) throw new Error(`${this.agentName} cannot reopen earlier conversations`);
    const previous = this.state;
    this.#closeOpen();
    this.state = freshState(cwd);
    this.state.sessionId = sessionId;
    const opening = this.#opening = { early: [] };
    let result;
    try {
      result = await this.request(method, { mcpServers: [], ...params, cwd, ...(sessionId === null ? {} : { sessionId }) });
      if (sessionId === null && (typeof result.sessionId !== "string" || !result.sessionId)) throw new Error(`${this.agentName} did not return a session`);
    } catch (error) {
      this.state = previous;
      throw error;
    } finally {
      this.#opening = null;
    }
    this.state.sessionId = sessionId ?? result.sessionId;
    this.state.options = readOptions(result);
    this.state.modelIds = (result.models?.availableModels ?? []).map((model) => model.modelId);
    // The agent may talk about a new session before we have read its id.
    for (const note of opening.early) if (note.sessionId === this.sessionId) this.#update(note.update);
    this.#closeOpen();
    if (method === "session/resume") this.notice("Earlier messages are not shown: this agent resumes without its history.");
    this.emit("opened");
    return result;
  }

  async list() {
    if (!this.init?.agentCapabilities?.sessionCapabilities?.list) return [];
    const result = await this.request("session/list", { cwd: this.cwd });
    return (Array.isArray(result.sessions) ? result.sessions : [])
      .filter((session) => typeof session?.sessionId === "string")
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
  }

  // --- settings ----------------------------------------------------------------------------------------------------

  /** The select option for `model`, `thought_level` or `mode`. */
  option(category) { return this.state.options.find((option) => option.type === "select" && option.category === category); }

  current(category) {
    const option = this.option(category);
    return option ? optionChoices(option).find((choice) => choice.value === option.currentValue) ?? { value: option.currentValue, name: option.currentValue } : null;
  }

  async setOption(category, value) {
    const option = this.option(category);
    if (!option) throw new Error(`${this.agentName} has no ${category.replace("_", " ")} setting`);
    if (option.currentValue === value) return;
    const { state } = this;
    const result = option.legacy
      ? await this.request(option.legacy, { sessionId: this.sessionId, [category === "model" ? "modelId" : "modeId"]: value })
      : await this.request("session/set_config_option", { sessionId: this.sessionId, configId: option.id, value });
    if (Array.isArray(result.configOptions)) state.options = result.configOptions;
    else option.currentValue = value;
    this.emit("config", true);
  }

  /** An editor changed a setting itself. */
  noteOptions(result) {
    if (Array.isArray(result?.configOptions)) this.state.options = result.configOptions;
    this.emit("config");
  }

  /** Provider, model and thinking level the way Pi and the web name them. */
  configuration() {
    const model = this.option("model")?.currentValue;
    return { ...this.#modelName(model), thinkingLevel: toLevel(this.option("thought_level")?.currentValue) };
  }

  #modelName(value) {
    if (typeof value !== "string" || !value) return { provider: null, modelId: null };
    const slash = value.indexOf("/");
    return slash > 0 && slash < value.length - 1 ? { provider: value.slice(0, slash), modelId: value.slice(slash + 1) } : { provider: this.agentName, modelId: value };
  }

  models() {
    const shared = optionChoices(this.option("thought_level")).map((choice) => toLevel(choice.value)).filter(Boolean);
    return optionChoices(this.option("model")).filter((choice) => typeof choice.value === "string" && choice.value).map((choice) => {
      const { provider, modelId } = this.#modelName(choice.value);
      // agy also lists every model and level as one id, which says what each model supports.
      const own = THINKING_LEVELS.filter((level) => this.state.modelIds.includes(`${choice.value}-${level === "off" ? "none" : level}`));
      const listed = this.state.modelIds.includes(choice.value);
      return { value: choice.value, provider, id: modelId, name: oneLine(choice.name || modelId), thinkingLevels: own.length ? own : listed ? [] : shared };
    });
  }

  async setThinking(level) {
    const choice = optionChoices(this.option("thought_level")).find((entry) => toLevel(entry.value) === level || entry.value === level);
    if (!choice) throw Object.assign(new Error(`This model has no thinking level "${level}"`), { code: "unsupported_level" });
    await this.setOption("thought_level", choice.value);
  }

  /** `--model`, `--effort` and `--mode`: by id or by name, and agy's combined ids (`gemini-helium-low`). */
  async configure({ model, effort, mode }) {
    const find = (category, wanted) => {
      const choices = optionChoices(this.option(category));
      const text = wanted.toLowerCase();
      const found = choices.find((choice) => String(choice.value).toLowerCase() === text) ?? choices.find((choice) => String(choice.name).toLowerCase() === text);
      if (!found) throw new Error(`${this.agentName} has no ${category.replace("_", " ")} "${wanted}". Available: ${choices.map((choice) => choice.value).join(", ") || "none"}`);
      return found.value;
    };
    if (model) {
      const combined = this.state.modelIds.includes(model) && optionChoices(this.option("model")).find((choice) => model.startsWith(`${choice.value}-`));
      if (combined) { effort ??= model.slice(combined.value.length + 1); model = combined.value; }
      await this.setOption("model", find("model", model));
    }
    if (effort) await this.setOption("thought_level", find("thought_level", effort));
    if (mode) await this.setOption("mode", find("mode", mode));
  }

  // --- prompts -----------------------------------------------------------------------------------------------------

  /**
   * Run a prompt, or queue it while the agent works. `mode` "steer" joins the running turn when the agent can do
   * that. The promise settles with the agent's answer to the prompt.
   */
  submit({ text = "", blocks = null, source = "local", inputId = randomUUID(), mode = "steer", meta }) {
    const prompt = { text: clean(text), blocks: blocks ?? [{ type: "text", text }], source, inputId, mode, meta, at: Date.now() };
    prompt.done = new Promise((resolve, reject) => Object.assign(prompt, { resolve, reject }));
    prompt.done.catch(() => {});
    this.emit("input", inputId, "submitted");
    const joins = this.busy && this.steers && mode === "steer" && !this.#turn?.stopping && !prompt.text.startsWith("/") &&
      // An editor ignores user messages that arrive while it shows a turn, so those wait for the next one.
      (this.front === null || source === "front");
    if (joins) this.#send(prompt);
    else {
      this.queue.push(prompt);
      this.emit("queue", "add", prompt);
      this.#drain();
    }
    return prompt;
  }

  /** Take back prompts that have not been sent, such as for editing them again. */
  unqueue(source) {
    const taken = this.queue.filter((prompt) => prompt.source === source);
    this.queue = this.queue.filter((prompt) => prompt.source !== source);
    for (const prompt of taken) {
      this.emit("queue", "remove", prompt);
      this.emit("input", prompt.inputId, "aborted");
      prompt.resolve({ stopReason: "cancelled" });
    }
    return taken;
  }

  #drain() {
    if (this.busy || this.closed || this.sessionId === null || this.#opening || this.#restarting) return;
    const prompt = this.queue.shift();
    if (!prompt) return;
    this.emit("queue", "remove", prompt);
    this.#send(prompt);
  }

  #send(prompt) {
    this.#closeOpen();
    const starts = this.#turn === null;
    const turn = this.#turn ??= { prompts: [], stopping: false, startedAt: Date.now(), source: prompt.source };
    turn.prompts.push(prompt);
    this.#inflight++;
    this.#add({ type: "user", text: prompt.text, inputId: prompt.inputId, source: prompt.source, steered: !starts });
    this.emit("input", prompt.inputId, "running");
    if (starts) this.#setBusy(true);
    this.request("session/prompt", { sessionId: this.sessionId, prompt: prompt.blocks, ...(prompt.meta ? { _meta: prompt.meta } : {}) })
      .then((result) => ({ result }), (error) => ({ error }))
      .then((outcome) => {
        prompt.outcome = outcome;
        // A steered turn answers its earlier prompts at once and carries on, so the turn ends with the last answer.
        if (--this.#inflight === 0) this.#endTurn(turn);
      });
  }

  #endTurn(turn) {
    this.#closeOpen();
    clearTimeout(this.#quietTimer);
    const { result, error } = turn.prompts.at(-1).outcome;
    const stopReason = result?.stopReason;
    const cancelled = stopReason === "cancelled" || (error && turn.stopping);
    this.#dismiss("agent");
    if (cancelled) for (const item of this.state.tools.values()) if (!item.done) this.#toolUpdate({ toolCallId: item.call.toolCallId, status: "cancelled" });
    if (this.state.plan?.changed) this.#planMessage();
    this.#turn = null;
    if (cancelled) this.notice("Stopped.");
    else if (error && !this.#closing) this.notice(error.code === -32000 && !this.closed ? `${error.message}. ${this.signInHint}` : error.message, "error");
    else if (stopReason === "refusal") this.notice("The agent refused to continue.", "error");
    else if (stopReason === "max_tokens") this.notice("Stopped: the model reached its output limit.", "error");
    else if (stopReason === "max_turn_requests") this.notice("Stopped: the turn reached its request limit.", "error");
    // Idle first: whoever waits for a prompt to settle may send the next one straight away.
    this.#setBusy(false);
    for (const prompt of turn.prompts) {
      this.emit("input", prompt.inputId, cancelled ? "aborted" : error ? "failed" : "settled");
      if (prompt.outcome.error) prompt.reject(prompt.outcome.error); else prompt.resolve(prompt.outcome.result);
    }
    this.#drain();
  }

  #setBusy(busy) {
    this.busy = busy;
    this.emit("busy", busy, this.#turn);
  }

  get turnStartedAt() { return this.#turn?.startedAt ?? null; }
  get stopping() { return this.#turn?.stopping === true; }

  /** Stop the running turn. Queued prompts stay queued. */
  abort() {
    if (!this.busy) return false;
    this.#turn.stopping = true;
    this.notify("session/cancel", { sessionId: this.sessionId });
    // ACP: a cancelled turn's permission requests must be answered "cancelled".
    this.#dismiss("abort");
    this.emit("busy", true, this.#turn);
    return true;
  }

  // --- permissions and questions -------------------------------------------------------------------------------------------------

  /** The first answer wins, wherever it comes from. `optionId` null dismisses the request without a choice. */
  answerPermission(key, optionId, by = "local") {
    const entry = this.permissions.get(key);
    if (!entry || (optionId !== null && !entry.options.some((option) => option.optionId === optionId))) return false;
    this.#closePermission(entry, optionId, by);
    return true;
  }

  #closePermission(entry, optionId, by) {
    if (!this.permissions.delete(entry.key)) return;
    const option = entry.options.find((each) => each.optionId === optionId) ?? null;
    entry.resolve({ outcome: option ? { outcome: "selected", optionId } : { outcome: "cancelled" } });
    this.emit("permission_closed", entry, option, by);
  }

  /** The first answers win here too. `answers` null declines to answer. */
  answerForm(key, answers, by = "local") {
    const entry = this.forms.get(key);
    if (!entry) return false;
    const given = answers && [...answers.values()].some(Boolean) ? answers : null;
    this.#closeForm(entry, given ? { action: "accept", content: formContent(entry.fields, given) } : { action: "decline" }, given, by);
    return true;
  }

  #closeForm(entry, response, answers, by) {
    if (!this.forms.delete(entry.key)) return;
    entry.resolve(response);
    this.emit("form_closed", entry, answers, by);
  }

  /** Nobody has to answer any more: everything that is open, or what belongs to one tool call. */
  #dismiss(by, belongs = () => true) {
    for (const entry of [...this.permissions.values()]) if (belongs(entry)) this.#closePermission(entry, null, by);
    for (const entry of [...this.forms.values()]) if (belongs(entry)) this.#closeForm(entry, { action: "cancel" }, null, by);
  }

  #onRequest(method, params, id) {
    if (method === "session/request_permission" && params.sessionId === this.sessionId) return this.#askPermission(params, id);
    if (this.front) return this.front.request(method, params, id);
    if (method === "session/request_permission") return { outcome: { outcome: "cancelled" } };
    if (method === "elicitation/create") return this.#askForm(params, id);
    throw new RpcError(-32601, `Method not found: ${method}`);
  }

  #askForm(params, id) {
    const form = params.mode === "form" && params.sessionId === this.sessionId ? readForm(params) : null;
    // The agent can still ask in its own way, such as in the conversation.
    if (!form) throw new RpcError(-32602, "This form is not supported");
    if (this.#turn?.stopping) return { action: "cancel" };
    return new Promise((resolve) => {
      const entry = { key: randomUUID(), id, ...form, toolCallId: params.toolCallId ?? null, resolve };
      this.forms.set(entry.key, entry);
      this.emit("form", entry);
    });
  }

  #askPermission(params, id) {
    const options = (Array.isArray(params.options) ? params.options : []).filter((option) => typeof option?.optionId === "string");
    if (this.#turn?.stopping || options.length === 0) return { outcome: { outcome: "cancelled" } };
    if (params.toolCall?.toolCallId) this.#toolUpdate(params.toolCall);
    const call = this.state.tools.get(params.toolCall?.toolCallId)?.call ?? params.toolCall ?? {};
    // Like Claude Code's request ids: short, and without the easily misread "l".
    let key;
    do key = [...randomBytes(5)].map((byte) => "abcdefghijkmnopqrstuvwxyz"[byte % 25]).join(""); while (this.permissions.has(key));
    return new Promise((resolve) => {
      const entry = { key, id, options, params, tool: describeTool(call), toolCallId: params.toolCall?.toolCallId ?? null, resolve };
      this.permissions.set(key, entry);
      this.emit("permission", entry);
    });
  }

  // --- what the agent says -----------------------------------------------------------------------------------------

  #onNotification(method, params) {
    if (method === "$/cancel_request") {
      const withdrawn = (entry) => entry.id === params.requestId;
      if ([...this.permissions.values(), ...this.forms.values()].some(withdrawn)) return this.#dismiss("agent", withdrawn);
    }
    this.front?.notification(method, params);
    if (method !== "session/update" || !params.update) return;
    if (params.sessionId !== this.sessionId) {
      if (this.#opening && this.sessionId === null) this.#opening.early.push(params);
      return;
    }
    this.#update(params.update);
    if (!this.busy && !this.#opening && this.state.open) {
      clearTimeout(this.#quietTimer);
      this.#quietTimer = setTimeout(() => this.#closeOpen(), QUIET_MS);
    }
  }

  #update(update) {
    const { state } = this;
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        // Live prompts are already on screen; some agents repeat them.
        if (this.#opening) this.#userChunk(update);
        return;
      case "agent_message_chunk": return this.#agentChunk(update, "text");
      case "agent_thought_chunk": return this.#agentChunk(update, "thinking");
      case "tool_call":
      case "tool_call_update": return this.#toolUpdate(update);
      case "plan": return this.#planUpdate(update.entries);
      case "available_commands_update":
        state.commands = (Array.isArray(update.availableCommands) ? update.availableCommands : []).filter((command) => typeof command?.name === "string");
        this.emit("commands");
        return;
      case "config_option_update":
        if (Array.isArray(update.configOptions)) state.options = update.configOptions;
        this.emit("config");
        return;
      case "current_mode_update": {
        const mode = this.option("mode");
        if (mode) mode.currentValue = update.currentModeId;
        this.emit("config");
        return;
      }
      case "session_info_update":
        if (update.title !== undefined) {
          state.title = oneLine(update.title) || null;
          this.emit("title", state.title);
        }
        return;
      case "usage_update":
        if (Number.isFinite(update.used)) state.usage.used = update.used;
        if (Number.isFinite(update.size)) state.usage.size = update.size;
        if (Number.isFinite(update.cost?.amount)) state.usage.cost = update.cost.amount;
        this.emit("usage");
        return;
    }
  }

  #add(item) {
    const full = { id: `${this.#idPrefix}-${this.#nextItem++}`, ...(this.#opening ? {} : { timestamp: Date.now() }), ...item };
    this.state.items.push(full);
    if (!this.#opening) this.emit("item", full, "add");
    return full;
  }

  /** Something Toilet-Pi says, rather than the agent. */
  notice(text, level = "info") { return this.#add({ type: "notice", text: clean(text), level }); }

  /** `leadsOn`: the agent carries on from this message, such as with a tool call, so it is not an answer. */
  #closeOpen(leadsOn = false) {
    const item = this.state.open;
    if (!item) return;
    item.leadsOn = leadsOn;
    this.state.open = null;
    if (!this.#opening) this.emit("item", item, "done");
  }

  #userChunk(update) {
    const text = contentText(update.content);
    const last = this.state.items.at(-1);
    this.#closeOpen();
    if (last?.type === "user" && last.messageId === update.messageId) last.text += text;
    else if (text) this.#add({ type: "user", text, messageId: update.messageId, source: "history" });
  }

  #agentChunk(update, field) {
    const text = contentText(update.content);
    if (!text) return;
    let item = this.state.open;
    // Thinking comes before its answer, so thinking after text begins the next message.
    if (item && ((update.messageId && item.messageId && update.messageId !== item.messageId) || (field === "thinking" && item.text))) {
      this.#closeOpen(!item.text);
      item = null;
    }
    if (item) {
      item[field] += text;
      if (!this.#opening) this.emit("item", item, "update");
      return;
    }
    if (!text.trim()) return;
    this.state.open = this.#add({ type: "assistant", text: "", thinking: "", messageId: update.messageId, [field]: text.replace(/^\n+/, "") });
  }

  #toolUpdate(update) {
    const { tools } = this.state;
    if (typeof update.toolCallId !== "string") return;
    let item = tools.get(update.toolCallId);
    if (!item) {
      this.#closeOpen(true);
      item = { type: "tool", call: { toolCallId: update.toolCallId }, done: false, startedAt: Date.now() };
    }
    const wasDone = item.done;
    for (const [key, value] of Object.entries(update)) if (value !== undefined && value !== null && key !== "sessionUpdate") item.call[key] = value;
    item.tool = describeTool(item.call);
    item.done = isDone(item.call.status);
    const first = !tools.has(update.toolCallId);
    if (first) {
      item = this.#add(item);
      tools.set(update.toolCallId, item);
    }
    if (item.done && !wasDone) {
      item.endedAt = Date.now();
      // Nothing is left to approve, for example when the agent gave up waiting.
      this.#dismiss("agent", (entry) => entry.toolCallId === update.toolCallId);
      if (!this.#opening) this.emit("item", item, "done");
    } else if (!first && !this.#opening) this.emit("item", item, "update");
  }

  #planUpdate(entries) {
    const text = planText(entries);
    if (!text) return;
    const { plan } = this.state;
    if (plan && !plan.item.done) {
      plan.changed ||= plan.item.text !== text;
      plan.item.text = text;
      if (!this.#opening) this.emit("item", plan.item, "update");
      return;
    }
    this.#closeOpen(true);
    this.state.plan = { item: this.#add({ type: "plan", text, done: false }), changed: false };
  }

  #planMessage() {
    const { item } = this.state.plan;
    item.done = true;
    this.state.plan = null;
    this.emit("item", item, "done");
  }
}
