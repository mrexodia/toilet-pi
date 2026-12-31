/**
 * The editor front: speaks ACP on our own stdin and stdout, so an editor or a terminal such as Tern can start
 * `toilet-pi acp agy` as its agent. Everything passes through unchanged; the conversation is mirrored to the web, and
 * messages and answers from the web are shown in the editor.
 */

import { HubRunner } from "./hub.js";
import { RpcError, RpcPeer } from "./rpc.js";
import { AcpSession } from "./session.js";

const OPENING = new Set(["session/new", "session/load", "session/resume"]);

export class EditorFront {
  #peer;
  #agent;
  #hubOptions;
  #settings;
  #log;
  #session = null;
  #hub = null;
  /** Agent request id → ours, for cancelling it. */
  #forwarded = new Map();
  /** Permission key → our request to the editor. */
  #asked = new Map();
  #webTurn = false;
  /** Whether `#session` holds the conversation that is mirrored to the web. */
  #claimed = false;
  #finish;

  /** @param {{ input?: import("node:stream").Readable, output?: import("node:stream").Writable, agent: { name: string, command: string, args: string[], cwd: string }, hub?: object | null, settings?: object, log: (text: string) => void }} options */
  constructor({ input = process.stdin, output = process.stdout, agent, hub = {}, settings = {}, log }) {
    this.#agent = agent;
    this.#hubOptions = hub;
    this.#settings = settings;
    this.#log = log;
    this.done = new Promise((resolve) => { this.#finish = resolve; });
    this.#peer = new RpcPeer(input, output);
    this.#peer.onRequest = (method, params) => this.#onRequest(method, params);
    this.#peer.onNotification = (method, params) => this.#onNotification(method, params);
    this.#peer.onClose = () => void this.stop(0);
  }

  async stop(code) {
    this.#hub?.stop();
    await this.#session?.close();
    this.#finish(code);
  }

  // --- from the editor

  async #onRequest(method, params) {
    if (method === "initialize") return this.#initialize(params);
    const session = this.#session;
    if (!session) throw new RpcError(-32002, "Not initialized");
    // One conversation is mirrored. An editor that opens more in the same process still gets them, without the web.
    if (OPENING.has(method) && !this.#claimed) return this.#open(method, params);
    if (method === "session/prompt" && this.#mirrors(params)) {
      const text = (Array.isArray(params.prompt) ? params.prompt : []).map((block) => block?.text ?? (block?.type === "resource_link" ? `@${block.name ?? block.uri}` : `[${block?.type}]`)).join("");
      return session.submit({ text, blocks: params.prompt, source: "front", meta: params._meta }).done;
    }
    const result = await session.request(method, params);
    if (this.#mirrors(params)) {
      if (method === "session/set_config_option") session.noteOptions(result);
      if (method === "session/close") {
        this.#hub?.stop();
        this.#hub = null;
        session.state.sessionId = null;
        this.#claimed = false;
      }
    }
    return result;
  }

  #mirrors(params) { return this.#session?.sessionId != null && params?.sessionId === this.#session.sessionId; }

  async #initialize(params) {
    if (this.#session) throw new RpcError(-32600, "Already initialized");
    const { clientInfo, clientCapabilities: { auth, ...clientCapabilities } = {} } = params;
    // An editor would add a terminal sign-in's arguments to our command instead of the agent's.
    if (auth) clientCapabilities.auth = { ...auth, terminal: false };
    const session = this.#session = new AcpSession({ ...this.#agent, clientInfo, clientCapabilities });
    session.front = this;
    session.on("closed", ({ expected }) => {
      if (expected) return;
      this.#log(`${this.#agent.name} stopped${session.stderr ? `: ${session.stderr}` : ""}`);
      void this.stop(1);
    });
    session.on("item", (item, change) => this.#onItem(item, change));
    session.on("busy", (busy) => this.#onBusy(busy));
    session.on("permission", (entry) => this.#ask(entry));
    session.on("permission_closed", (entry, _option, by) => {
      const id = this.#asked.get(entry.key);
      this.#asked.delete(entry.key);
      if (by !== "front") this.#peer.cancel(id);
    });
    session.on("config", (own) => { if (own) this.#update({ sessionUpdate: "config_option_update", configOptions: session.state.options }); });
    return session.start();
  }

  async #open(method, params) {
    const { cwd, sessionId = null, ...rest } = params;
    this.#claimed = true;
    let result;
    try {
      result = await this.#session.open({ sessionId, cwd, method, params: rest });
      await this.#session.configure(this.#settings);
      if (result.configOptions) result = { ...result, configOptions: this.#session.state.options };
    } catch (error) {
      this.#claimed = false;
      throw error;
    }
    if (this.#hubOptions === null) return result;
    this.#hub = new HubRunner({ ...this.#hubOptions, session: this.#session, log: this.#log });
    void this.#hub.start().catch((error) => this.#log(error.message));
    return result;
  }

  #onNotification(method, params) {
    if (method === "session/cancel" && this.#mirrors(params)) {
      this.#session.unqueue("front");
      this.#session.abort();
    } else if (method !== "$/cancel_request") this.#session?.notify(method, params);
  }

  // --- from the agent, for the editor

  notification(method, params) {
    if (method !== "$/cancel_request") return this.#peer.notify(method, params);
    this.#peer.cancel(this.#forwarded.get(params.requestId));
  }

  async request(method, params, id) {
    const answer = this.#peer.request(method, params);
    this.#forwarded.set(id, answer.id);
    try { return await answer; } finally { this.#forwarded.delete(id); }
  }

  #ask(entry) {
    const answer = this.#peer.request("session/request_permission", entry.params);
    this.#asked.set(entry.key, answer.id);
    answer.then(
      ({ outcome }) => this.#session.answerPermission(entry.key, outcome?.outcome === "selected" ? outcome.optionId : null, "front"),
      // An editor that cannot ask leaves the question to the web.
      (error) => this.#log(`The editor did not answer a permission request: ${error.message}`),
    );
  }

  // --- from the web, for the editor

  #update(update) { this.#peer.notify("session/update", { sessionId: this.#session.sessionId, update }); }

  #onItem(item, change) {
    if (item.type !== "user" || change !== "add" || item.source !== "remote") return;
    this.#update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: item.text }, messageId: item.id });
    if (item.steered) return;
    // ACP has no way to say that a turn began without the editor. Tern understands this extension; others ignore it.
    this.#webTurn = true;
    this.#peer.notify("_qwencode/start_turn", { sessionId: this.#session.sessionId, source: "toilet-pi" });
  }

  #onBusy(busy) {
    if (busy || !this.#webTurn) return;
    this.#webTurn = false;
    this.#peer.notify("_qwencode/end_turn", { sessionId: this.#session.sessionId, source: "toilet-pi", reason: "end_turn" });
  }
}
