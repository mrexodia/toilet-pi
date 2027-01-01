/**
 * Connects an AcpSession to the Toilet-Pi server as an interactive runner: the web shows the conversation, sends
 * messages, picks models and answers permission prompts and questions. It works against servers that know nothing about ACP.
 */

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { buildEarlierPage, buildHistoryPage } from "../history-page.js";
import { createRunnerConnection } from "../runner-socket.js";
import { buildConnectUrl, parseToiletPiInput, readToiletPiConfig, redactUrlTokens } from "../toilet-pi-config.js";
import { answerText, readReply } from "./form.js";
import { launchAgent } from "./launch.js";
import { oneLine, toolHeader } from "./tools.js";

const HELLO_MESSAGES = 300;
const HELLO_CHARS = 900_000;
const MAX_TEXT = 50_000;
const MAX_ARG = 20_000;
const STREAM_MS = 120;
/** A bare "yes" this soon after a prompt closed may have been meant for that one. */
const JUST_CLOSED_MS = 3_000;
const VERDICT_RE = /^\s*(y|yes|allow|always|n|no|deny|\d{1,2})(?:\s+([a-km-z]{5}))?\s*[.!]?\s*$/i;

const cap = (text, max = MAX_TEXT) => (text.length <= max ? text : `${text.slice(0, max)}\n[truncated]`);

function capArgs(value, depth = 0) {
  if (typeof value === "string") return cap(value, MAX_ARG);
  if (!value || typeof value !== "object") return value;
  if (depth > 4) return "…";
  if (Array.isArray(value)) return value.slice(0, 100).map((entry) => capArgs(entry, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 100).map(([key, entry]) => [key, capArgs(entry, depth + 1)]));
}

/** What `yes`, `no` and `always` mean for a prompt. Choices they can't express are numbered instead. */
export function permissionReplies(options) {
  const of = (kind) => options.filter((option) => option.kind === kind);
  const once = of("allow_once"), always = of("allow_always"), no = of("reject_once"), never = of("reject_always");
  if (once.length > 1 || always.length > 1 || no.length > 1 || once.length + always.length === 0 || no.length + never.length === 0) {
    return new Map(options.map((option, index) => [String(index + 1), option]));
  }
  const replies = new Map([["yes", once[0] ?? always[0]], ["no", no[0] ?? never[0]]]);
  if (once.length && always.length) replies.set("always", always[0]);
  return replies;
}

function toMessage(item) {
  const base = { entryId: item.id, ...(item.timestamp ? { timestamp: item.timestamp } : {}) };
  switch (item.type) {
    case "user": return { ...base, role: "user", text: cap(item.text), ...(item.source === "remote" ? { remoteInputId: item.inputId } : {}) };
    // The web folds everything up to a message that ends with "stop" into one group.
    case "assistant": return { ...base, role: "assistant", text: cap(item.text.trimEnd()), ...(item.thinking ? { thinkingText: cap(item.thinking) } : {}), stopReason: item.leadsOn ? "toolUse" : "stop" };
    case "tool": return {
      ...base, ...(item.endedAt && item.timestamp ? { timestamp: item.endedAt, durationMs: item.endedAt - item.startedAt } : {}),
      role: "toolResult", toolCallId: item.call.toolCallId, toolName: item.tool.toolName, text: cap(item.tool.text), isError: item.tool.isError,
      args: capArgs(item.tool.args), ...(item.tool.details ? { details: capArgs(item.tool.details) } : {}),
    };
    case "plan": return { ...base, role: "toolResult", toolCallId: item.id, toolName: "plan", text: cap(item.text), isError: false, isNotification: true };
    case "notice": return item.level === "error"
      ? { ...base, role: "assistant", stopReason: "error", text: `Error: ${cap(item.text)}` }
      : { ...base, role: "assistant", stopReason: "stop", text: cap(item.text) };
  }
}

export class HubRunner {
  /** "off" (no server set up), "connecting", "online", "offline" or "rejected". */
  status = "connecting";
  onStatus = () => {};
  onTerminate = () => {};

  #session;
  #log;
  #url;
  #connection;
  #stopped = false;
  #messages = [];
  #inputs = new Set();
  #streamTimer = null;
  #busy = false;
  #configuring = false;
  #contextWindow = null;
  #lastPermissionClosedAt = 0;
  /** What the web has answered of the open form so far. */
  #answers = new Map();
  #unsubscribe = [];
  #launchId;
  #canLaunch = process.env.TOILET_PI_DISABLE_LAUNCH !== "1";

  /** @param {{ session: import("./session.js").AcpSession, url?: string, log?: (text: string) => void, launchId?: string | null, createSocket?: Function }} options */
  constructor({ session, url, log = () => {}, launchId = null, createSocket }) {
    this.#session = session;
    this.#url = url;
    this.#launchId = launchId;
    this.#log = (text) => log(redactUrlTokens(text));
    this.#connection = createRunnerConnection({
      createSocket,
      log: this.#log,
      canConnect: () => !this.#stopped && session.sessionId !== null,
      getUrl: () => this.#connectUrl(),
      onMissingUrl: () => { this.#setStatus("off"); return 30_000; },
      onBeforeConnect: () => { if (this.status !== "offline") this.#setStatus("connecting"); },
      onOpen: () => { this.#sendHello(); this.#setStatus("online"); },
      onMessage: (message) => this.#onMessage(message),
      onClose: ({ code, reason }) => {
        this.#log(`disconnected (${code}${reason ? `: ${reason}` : ""})`);
        this.#setStatus(code === 1008 ? "rejected" : "offline");
        if (code === 1008) return false;
        if (reason === "replaced") return 60_000;
      },
      onError: (error, phase) => this.#log(`${phase}: ${error?.message ?? error}`),
    });
  }

  get #guid() { return `acp-${this.#session.sessionId}`; }

  async start() {
    const on = (event, handler) => {
      this.#session.on(event, handler);
      this.#unsubscribe.push(() => this.#session.off(event, handler));
    };
    on("opened", () => this.#opened());
    on("item", (item, change) => this.#onItem(item, change));
    on("busy", (busy) => {
      if (busy === this.#busy) return;
      this.#busy = busy;
      this.#emit({ type: "busy", busy });
    });
    on("queue", (change, prompt) => {
      if (change === "remove") this.#emit({ type: "queued_input_remove", inputId: prompt.inputId });
      // The server already queued what came from the web.
      else if (this.#session.busy && prompt.source !== "remote") this.#emit({ type: "queued_input_add", queuedInput: { inputId: prompt.inputId, text: cap(prompt.text), timestamp: prompt.at } });
    });
    on("input", (inputId, state) => { if (this.#inputs.has(inputId)) this.#publish(inputId, state); });
    on("permission", (entry) => this.#onPermission(entry));
    on("permission_closed", (entry, option, by) => this.#onPermissionClosed(entry, option, by));
    on("form", () => { if (this.#session.forms.size === 1) this.#askForm(); });
    on("form_closed", (entry, answers, by) => this.#onFormClosed(entry, answers, by));
    on("title", () => this.#emitName());
    on("usage", () => {
      const { used, size, cost } = this.#session.usage;
      if (size !== this.#contextWindow) this.#emitModel();
      this.#emit({ type: "usage", contextTokens: used, costUsd: cost });
    });
    on("config", () => { if (!this.#configuring) this.#emitConfiguration(); });
    this.#collect();
    await this.#connection.connect();
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#streamTimer);
    for (const off of this.#unsubscribe.splice(0)) off();
    this.#connection.disconnect("shutdown");
  }

  async #connectUrl() {
    const given = this.#url ?? process.env.TOILET_PI_SERVER_URL;
    if (given) return buildConnectUrl(parseToiletPiInput(given));
    const config = await readToiletPiConfig();
    return config === null ? undefined : buildConnectUrl(config);
  }

  #setStatus(status) {
    if (this.#stopped || this.status === status) return;
    this.status = status;
    this.onStatus(status);
  }

  #emit(event) { this.#connection.send({ type: "session_event", sessionGuid: this.#guid, event }); }

  // --- from the conversation

  #collect() {
    this.#busy = this.#session.busy;
    this.#messages = this.#session.items.filter((item) => this.#settled(item)).map(toMessage);
  }

  #settled(item) {
    if (item.type === "assistant") return item !== this.#session.state.open;
    return item.type === "user" || item.type === "notice" || item.done;
  }

  /** The server ties a connection to one session. */
  #opened() {
    clearTimeout(this.#streamTimer);
    this.#streamTimer = null;
    this.#inputs.clear();
    this.#answers.clear();
    this.#collect();
    void this.#connection.connect(true, "session changed").catch((error) => this.#log(String(error)));
  }

  #sendHello() {
    const session = this.#session;
    const history = [];
    let chars = 0;
    for (let index = this.#messages.length - 1; index >= 0 && history.length < HELLO_MESSAGES; index--) {
      chars += JSON.stringify(this.#messages[index]).length;
      if (chars > HELLO_CHARS && history.length > 0) break;
      history.unshift(this.#messages[index]);
    }
    const open = session.state.open;
    const configuration = session.configuration();
    this.#contextWindow = session.usage.size;
    this.#connection.send({
      type: "hello", role: "interactive",
      capabilities: ["input_tracking_v1", "history_v1", "history_before_v1", "agent_settled_v1", ...(session.option("model") ? ["model_control_v1"] : []), ...(this.#canLaunch ? ["launch_new_v1"] : [])],
      hostId: process.env.TOILET_PI_HOST_ID || hostname(), hostname: hostname(), launchRequestId: this.#launchId,
      sessionGuid: this.#guid, sessionFile: null, sessionName: session.name ?? session.agentName, cwd: session.cwd,
      model: configuration.modelId, configuration,
      contextWindowTokens: session.usage.size, contextTokens: session.usage.used, costUsd: session.usage.cost,
      busy: session.busy, streamingText: open ? cap(open.text) : null, streamingThinkingText: open ? cap(open.thinking) : null,
      history, ...(history.length < this.#messages.length ? { historyPartial: true } : {}), updatedAt: Date.now(),
    });
    for (const item of session.items) if (item.type === "tool" && !item.done) this.#toolStart(item);
    for (const prompt of session.queue) this.#emit({ type: "queued_input_add", queuedInput: { inputId: prompt.inputId, text: cap(prompt.text), timestamp: prompt.at } });
  }

  #push(message) {
    this.#messages.push(message);
    this.#emit({ type: "message", message });
  }

  /** Something the hub says itself, about permissions and questions. */
  #say(message) { this.#push({ entryId: `toilet-pi-${randomUUID()}`, timestamp: Date.now(), role: "assistant", stopReason: "stop", ...message }); }

  #toolStart(item) { this.#emit({ type: "tool_start", toolCallId: item.call.toolCallId, toolName: item.tool.toolName, args: capArgs(item.tool.args) }); }

  #onItem(item, change) {
    if (item.type === "assistant") {
      if (change === "add") this.#emit({ type: "assistant_stream_start" });
      if (change === "done") {
        clearTimeout(this.#streamTimer);
        this.#streamTimer = null;
        this.#emit({ type: "assistant_stream_end" });
        this.#push(toMessage(item));
      } else this.#streamTimer ??= setTimeout(() => {
        this.#streamTimer = null;
        if (this.#session.state.open === item) this.#emit({ type: "assistant_stream_update", text: cap(item.text), thinkingText: cap(item.thinking) });
      }, change === "add" ? 0 : STREAM_MS);
      return;
    }
    if (item.type === "tool") {
      if (change === "add") this.#toolStart(item);
      if (!item.done) {
        if (change === "update" && item.tool.text) this.#emit({ type: "tool_update", toolCallId: item.call.toolCallId, toolName: item.tool.toolName, args: capArgs(item.tool.args), text: cap(item.tool.text) });
        return;
      }
      if (this.#messages.some((message) => message.entryId === item.id)) return;
      this.#emit({ type: "tool_end", toolCallId: item.call.toolCallId, toolName: item.tool.toolName, isError: item.tool.isError });
      this.#push(toMessage(item));
      return;
    }
    if (item.type === "plan" && change !== "done") {
      if (change === "add") this.#emit({ type: "tool_start", toolCallId: item.id, toolName: "plan", args: {} });
      this.#emit({ type: "tool_update", toolCallId: item.id, toolName: "plan", args: {}, text: cap(item.text) });
      return;
    }
    if (item.type === "plan") this.#emit({ type: "tool_end", toolCallId: item.id, toolName: "plan", isError: false });
    this.#push(toMessage(item));
    if (item.type === "user" && !this.#session.title) this.#emitName();
  }

  #emitName() { this.#emit({ type: "session_name", sessionName: this.#session.name ?? this.#session.agentName }); }

  /** The only event that carries the size of the context window. */
  #emitModel() {
    this.#contextWindow = this.#session.usage.size;
    this.#emit({ type: "model", modelId: this.#session.configuration().modelId, contextWindowTokens: this.#contextWindow });
  }

  #emitConfiguration() { this.#emit({ type: "configuration", configuration: this.#session.configuration() }); }

  #publish(inputId, state) {
    this.#emit({ type: "input_status", input: { inputId, sessionGuid: this.#guid, state, updatedAt: Date.now() } });
    if (state === "failed") this.#emit({ type: "remote_input_failed", inputId });
    if (this.#inputs.size > 1024) this.#inputs.delete(this.#inputs.values().next().value);
  }

  // --- permissions

  #onPermission(entry) {
    const { tool, key } = entry;
    const body = tool.details?.diff ?? tool.args.content ?? tool.args.command ?? tool.text;
    const fence = "`".repeat(Math.max(3, ...[...String(body ?? "").matchAll(/`+/g)].map((run) => run[0].length + 1)));
    const replies = permissionReplies(entry.options);
    const choices = replies.has("yes")
      ? `Reply ${[...replies.keys()].map((reply) => `\`${reply} ${key}\``).join(" or ")}`
      : `${[...replies].map(([number, option]) => `${number}. ${option.name}`).join("\n")}\n\nReply with a number, such as \`1 ${key}\``;
    const what = tool.toolName === "bash" ? "run a command" : ["read", "write", "edit"].includes(tool.toolName) ? toolHeader(tool) : tool.title;
    this.#say({ stopReason: "permission", text: `🔐 ${this.#session.agentName} asks to ${tool.toolName === "bash" || tool.args.path ? what : `use: ${what}`}\n\n${body ? `${fence}\n${cap(String(body), 4000)}\n${fence}\n\n` : ""}${choices}.` });
  }

  #onPermissionClosed(entry, option, by) {
    this.#lastPermissionClosedAt = Date.now();
    const where = { local: " in the terminal", front: " in the editor" }[by] ?? "";
    this.#say({ text: option === null ? `Permission request ${entry.key} was withdrawn.` : `${/^reject/.test(option.kind) ? "❌" : "✅"} ${option.name}${where} (${entry.key}).` });
  }

  /** A reply to an open prompt answers it instead of becoming a message to the agent. */
  #maybeVerdict(inputId, text) {
    const { permissions } = this.#session;
    const match = permissions.size > 0 && VERDICT_RE.exec(text);
    if (!match) return false;
    const word = match[1].toLowerCase(), id = match[2]?.toLowerCase();
    const reply = ["y", "yes", "allow"].includes(word) ? "yes" : ["n", "no", "deny"].includes(word) ? "no" : word;
    if (id !== undefined && !permissions.has(id)) return false;
    const entry = id === undefined ? [...permissions.values()][0] : permissions.get(id);
    const option = permissionReplies(entry.options).get(reply);
    if (!option && id === undefined && permissions.size === 1) return false;
    this.#publish(inputId, "running");
    this.#push({ entryId: `toilet-pi-${randomUUID()}`, timestamp: Date.now(), role: "user", text: text.trim(), remoteInputId: inputId });
    if (!option || (id === undefined && permissions.size > 1)) {
      this.#say({ text: `Please say which request you mean: ${[...permissions.values()].map((each) => `\`${[...permissionReplies(each.options).keys()][0]} ${each.key}\` (${each.tool.title})`).join(", ")}.` });
    } else if (id === undefined && reply !== "no" && Date.now() - this.#lastPermissionClosedAt < JUST_CLOSED_MS) {
      this.#say({ text: `Another request just closed. To avoid approving the wrong one, reply \`${reply} ${entry.key}\`.` });
    } else this.#session.answerPermission(entry.key, option.optionId, "remote");
    this.#publish(inputId, "settled");
    return true;
  }

  // --- questions, one form at a time

  #askForm() {
    const [{ message, fields }] = this.#session.forms.values();
    const questions = fields.map((field, index) => [
      `**${fields.length > 1 ? `${index + 1}. ` : ""}${field.title}**${field.many ? " (several are fine)" : ""}`,
      ...(field.description ? [field.description] : []),
      ...field.options.map((option, number) => `- \`${number + 1}\` ${option.label}${option.description ? `: ${option.description}` : ""}`),
      ...(field.other ? ["- or your own words"] : []),
    ].join("\n"));
    const example = fields.map((field, index) => `${index + 1}: ${field.options.length > 0 ? 1 : "your answer"}`).join(", ");
    const [only] = fields;
    const how = fields.length > 1 ? `Reply with your answers, such as \`${example}\`` : only.options.length > 0 ? `Reply with a number${only.many ? ", or several such as `1, 2`" : ""}${only.other ? ", or your own words" : ""}` : "Reply with your answer";
    this.#say({ stopReason: "permission", text: cap([`❓ ${this.#session.agentName} asks${message ? `: ${message}` : ""}`, ...questions, `${how}. \`skip\` leaves ${fields.length > 1 ? "them all" : "it"} unanswered.`].join("\n\n")) });
  }

  #onFormClosed({ fields }, answers, by) {
    this.#answers.clear();
    const where = by === "local" ? " in the terminal" : "";
    this.#say({ text: answers ? `✅ Answered${where}:\n${fields.map((field) => `- ${oneLine(field.title)} → ${answerText(answers.get(field.id))}`).join("\n")}` : ["local", "remote"].includes(by) ? `Questions skipped${where}.` : "The questions were withdrawn." });
    if (this.#session.forms.size > 0) this.#askForm();
  }

  /** While a question is open, what the web sends is the answer. Commands still go to the agent. */
  #answerForm(inputId, text) {
    const [entry] = this.#session.forms.values();
    if (text.trim() === "" || /^\/[\w-]+(\s|$)/.test(text)) return false;
    this.#publish(inputId, "running");
    this.#push({ entryId: `toilet-pi-${randomUUID()}`, timestamp: Date.now(), role: "user", text: text.trim(), remoteInputId: inputId });
    const word = text.trim().toLowerCase();
    const open = () => entry.fields.flatMap((field, index) => (this.#answers.has(field.id) ? [] : [{ field, number: index + 1 }]));
    try {
      if (word === "skip") this.#session.answerForm(entry.key, null, "remote");
      else {
        const done = word === "done" && this.#answers.size > 0;
        if (!done) for (const [id, answer] of readReply(entry.fields, text)) this.#answers.set(id, answer);
        if (open().length > 0 && (!done || open().some(({ field }) => field.required))) {
          this.#say({ stopReason: "permission", text: `Still open:\n${open().map(({ field, number }) => `- ${number}. ${oneLine(field.title)}`).join("\n")}\n\nAnswer these too${open().some(({ field }) => field.required) ? "" : ", or reply `done` to leave them out"}.` });
        } else this.#session.answerForm(entry.key, new Map(this.#answers), "remote");
      }
    } catch (error) {
      this.#say({ stopReason: "permission", text: `${error.message} ${entry.fields.length > 1 ? "Start each answer with the number of its question, such as `1: 2`." : ""}`.trim() });
    }
    this.#publish(inputId, "settled");
    return true;
  }

  // --- from the server

  #dispatch(inputId, text, mode) {
    if (this.#inputs.has(inputId)) return;
    this.#inputs.add(inputId);
    if (this.#session.permissions.size > 0) {
      this.#publish(inputId, "submitted");
      if (this.#maybeVerdict(inputId, text)) return;
    }
    if (this.#session.forms.size > 0 && mode !== "followUp" && this.#answerForm(inputId, text)) return;
    if (this.#configuring || this.#session.closed || (this.#session.busy && mode === "prompt")) {
      this.#publish(inputId, "submitted");
      this.#publish(inputId, "failed");
      return;
    }
    this.#session.submit({ text, inputId, source: "remote", mode: mode === "followUp" ? "followUp" : "steer" });
  }

  #onMessage(message) {
    switch (message.type) {
      case "control_command": return this.#control(message);
      case "session_request": return this.#sessionRequest(message);
      case "input": return this.#dispatch(typeof message.inputId === "string" && message.inputId ? message.inputId : randomUUID(), String(message.text ?? ""), "steer");
      case "abort_and_release": return void this.#session.abort();
      case "start_background_session":
        return void this.#launch(message);
      case "error": return this.#log(`server: ${message.message}`);
    }
  }

  /** The new session reports its own success by connecting; the server takes failures only from here. */
  async #launch({ requestId, cwd, createNew, runtime }) {
    const onFailed = (error) => {
      this.#log(`launch: ${error.message}`);
      this.#connection.send({ type: "runner_status", requestId, status: "error", error: error.message });
    };
    try {
      if (!this.#canLaunch || createNew !== true) throw new Error("This session cannot do that");
      if (runtime) throw new Error(`An ${this.#session.agentName} session cannot start ${runtime}`);
      const { command, args } = this.#session;
      await launchAgent({ command, args, cwd, launchId: requestId, url: this.#url, onFailed });
    } catch (error) {
      onFailed(error);
    }
  }

  #control(message) {
    const reply = (data) => this.#connection.send({ type: "control_response", requestId: message.requestId, success: true, data });
    const fail = (code, text) => this.#connection.send({ type: "control_response", requestId: message.requestId, success: false, error: { code, message: text } });
    if (message.sessionGuid !== this.#guid) return fail("session_changed", "Session changed before execution");
    try {
      switch (message.operation) {
        case "send":
          if (typeof message.inputId !== "string" || !message.inputId) return fail("invalid_request", "inputId must be a non-empty string");
          return this.#dispatch(message.inputId, String(message.text ?? ""), String(message.mode ?? "prompt"));
        case "history": return reply({ history: this.#historyPage(message) });
        case "abort":
          reply({ status: "requested" });
          return void this.#session.abort();
        case "terminate":
          reply({ status: "requested" });
          return this.onTerminate();
        default: return fail("unsupported", "Unsupported control operation");
      }
    } catch (error) {
      return fail(error?.code === "cursor_not_found" ? "cursor_not_found" : "runtime_error", "Operation failed; inspect session state before retrying");
    }
  }

  #historyPage({ since, before, last }) {
    if (typeof before === "string") return buildEarlierPage(this.#messages, { leafId: this.#messages.at(-1)?.entryId ?? null, before, last });
    const rows = this.#messages.map((message) => ({
      type: "message", id: message.entryId, ...(message.timestamp ? { timestamp: new Date(message.timestamp).toISOString() } : {}),
      message: {
        role: message.role, content: message.text, timestamp: message.timestamp,
        ...(message.role === "assistant" ? { stopReason: message.stopReason } : {}),
        ...(message.role === "toolResult" ? { toolName: message.toolName, isError: message.isError } : {}),
      },
    }));
    return buildHistoryPage(rows, { source: "runtime-branch", leafId: rows.at(-1)?.id ?? null, ...(typeof since === "string" ? { since } : {}), last: typeof last === "number" ? last : 100 });
  }

  async #sessionRequest(message) {
    const session = this.#session;
    const answer = (result) => this.#connection.send({ type: "session_response", requestId: message.requestId, sessionGuid: message.sessionGuid, ...result });
    const fail = (code, text) => answer({ success: false, error: { code, message: text } });
    if (message.sessionGuid !== this.#guid) return fail("session_changed", "Session changed; inspect state before retrying");
    // The web wants at least one level per model, so agents without the setting offer only "off".
    const models = session.models().map((model) => ({ ...model, thinkingLevels: model.thinkingLevels.length ? model.thinkingLevels : ["off"] }));
    const configuration = () => session.configuration();
    if (message.operation === "get_config") return answer({ success: true, data: { configuration: configuration() } });
    if (message.operation === "get_models") {
      return answer({ success: true, data: { configuration: configuration(), models: models.map(({ provider, id, name, thinkingLevels }) => ({ provider, id, name, thinkingLevels })) } });
    }
    if (message.operation !== "configure") return fail("unsupported", "Unknown session operation");
    if (session.busy || session.queue.length > 0 || this.#configuring) return fail("busy", "Session is busy or has queued input; wait or abort first");
    const current = configuration();
    const target = models.find((model) => model.provider === (message.provider ?? current.provider) && model.id === (message.modelId ?? current.modelId));
    if (!target) return fail("unavailable_model", "Model is not available in this session");
    const level = message.thinkingLevel;
    if (level !== undefined && !target.thinkingLevels.includes(level)) return fail("unsupported_level", `Thinking level ${level} is not supported by ${target.name}`);
    this.#configuring = true;
    try {
      if (message.modelId !== undefined) await session.setOption("model", target.value);
      if (level !== undefined && configuration().thinkingLevel !== level && session.option("thought_level")) await session.setThinking(level);
      answer({ success: true, data: { configuration: configuration() } });
    } catch (error) {
      this.#log(`configure: ${error.message}`);
      fail("runtime_error", `The agent refused: ${cap(String(error.message), 300)}. Configuration may have changed; inspect state before retrying.`);
    } finally {
      this.#configuring = false;
      this.#emitConfiguration();
    }
  }
}
