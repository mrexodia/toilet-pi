/** Newline-delimited JSON-RPC 2.0, as ACP speaks it over stdio. Either side can send requests. */

import { createInterface } from "node:readline";

export class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

/** Errors as JSON-RPC sends them. Anything unexpected becomes an internal error. */
function toWireError(error) {
  const code = Number.isInteger(error?.code) ? error.code : -32603;
  return { code, message: String(error?.message || "Internal error"), ...(error?.data === undefined ? {} : { data: error.data }) };
}

export class RpcPeer {
  #output;
  #nextId = 1;
  #pending = new Map();
  #closed = false;
  #received = [];
  #waiting = false;
  #ended = false;

  /** (method, params, id) → result or promise; throw RpcError to refuse. */
  onRequest = (method) => { throw new RpcError(-32601, `Method not found: ${method}`); };
  onNotification = () => {};
  onClose = () => {};

  constructor(input, output) {
    this.#output = output;
    output.on?.("error", () => this.close());
    input.on?.("error", () => this.close());
    this.lines = createInterface({ input, crlfDelay: Infinity });
    this.lines.on("line", (line) => { this.#received.push(line); this.#read(); });
    this.lines.on("close", () => { this.#ended = true; this.#read(); });
  }

  get closed() { return this.#closed; }

  #write(message) {
    if (this.#closed || this.#output.destroyed || this.#output.writableEnded) return;
    this.#output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  /** The returned promise carries the request's `id`, for cancelling it. */
  request(method, params) {
    const id = this.#nextId++;
    const promise = new Promise((resolve, reject) => {
      if (this.#closed) return reject(new RpcError(-32000, "Connection closed"));
      this.#pending.set(id, { resolve, reject });
      this.#write({ id, method, params });
    });
    return Object.assign(promise, { id });
  }

  notify(method, params) { this.#write({ method, params }); }

  /** Tell the other side a request of ours is no longer needed, and stop waiting for it. */
  cancel(id) {
    if (!this.#pending.delete(id)) return;
    this.notify("$/cancel_request", { requestId: id });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const { reject } of pending) reject(new RpcError(-32000, "Connection closed"));
    this.lines.close();
    this.onClose();
  }

  /**
   * Whoever waits for a response must see it before the messages behind it, so reading pauses after each one. An
   * update about a new session is worthless to an editor that has not been told the session's id yet.
   */
  #read() {
    while (!this.#waiting && this.#received.length > 0) {
      if (!this.#onLine(this.#received.shift())) continue;
      this.#waiting = true;
      setImmediate(() => { this.#waiting = false; this.#read(); });
    }
    if (this.#ended && !this.#waiting) this.close();
  }

  /** @returns {boolean} whether the line was a response somebody waited for */
  #onLine(line) {
    if (!line.trim()) return false;
    let message;
    try { message = JSON.parse(line); } catch { return false; } // Some agents print banners on stdout.
    if (!message || typeof message !== "object" || Array.isArray(message)) return false;
    if (typeof message.method === "string") {
      if (message.id === undefined || message.id === null) {
        this.onNotification(message.method, message.params ?? {});
        return false;
      }
      const { id } = message;
      new Promise((resolve) => resolve(this.onRequest(message.method, message.params ?? {}, id))).then(
        (result) => this.#write({ id, result: result ?? {} }),
        (error) => this.#write({ id, error: toWireError(error) }),
      );
      return false;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return false;
    this.#pending.delete(message.id);
    if (message.error) pending.reject(new RpcError(message.error.code, message.error.message || "Request failed", message.error.data));
    else pending.resolve(message.result ?? {});
    return true;
  }
}
