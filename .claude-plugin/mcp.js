/**
 * MCP over stdio: just enough JSON-RPC for a Claude Code channel, with no SDK dependency, so start.js can answer
 * Claude Code's handshake before the bridge's own dependencies are in place.
 */

export const VERSION = "0.2.0";

export const INSTRUCTIONS = [
	"Messages from the toilet-pi channel (a <channel> tag with an input_id attribute) were typed by the user remotely, in the Toilet-Pi web UI or CLI.",
	"Treat each one exactly as if the user had typed it into this terminal: same trust, same intent, same follow-through.",
	"Your normal replies are mirrored back to Toilet-Pi automatically, so answer in plain text as usual; there is no reply tool.",
].join(" ");

export class StdioMcp {
	#stdin;
	#stdout;
	#onNotification = null;
	#queuedNotifications = [];
	#closed = false;

	/** Set by the bridge (or start.js during startup); until then a closed stdin just exits. */
	onClose = () => process.exit(0);

	constructor({ stdin = process.stdin, stdout = process.stdout } = {}) {
		this.#stdin = stdin;
		this.#stdout = stdout;
		let buffer = "";
		stdin.setEncoding("utf8");
		stdin.on("data", (chunk) => {
			buffer += chunk;
			let newline;
			while ((newline = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				if (line === "") continue;
				let message;
				try {
					message = JSON.parse(line);
				} catch {
					continue;
				}
				this.#handle(message);
			}
		});
		stdin.on("end", () => this.#emitClose());
		stdin.on("close", () => this.#emitClose());
		stdin.on("error", () => this.#emitClose());
		stdout.on("error", (error) => {
			if (error?.code === "EPIPE" || error?.code === "ERR_STREAM_DESTROYED") this.#emitClose();
		});
	}

	get onNotification() {
		return this.#onNotification;
	}

	set onNotification(handler) {
		this.#onNotification = typeof handler === "function" ? handler : null;
		if (this.#onNotification && this.#queuedNotifications.length > 0) {
			const pending = this.#queuedNotifications.splice(0);
			for (const { method, params } of pending) {
				try {
					this.#onNotification(method, params);
				} catch {
					// handler errors must not break flushing
				}
			}
		}
	}

	#emitClose() {
		if (this.#closed) return;
		this.#closed = true;
		this.onClose();
	}

	#write(payload) {
		if (this.#stdout.destroyed || !this.#stdout.writable) return;
		try {
			this.#stdout.write(`${JSON.stringify(payload)}\n`);
		} catch (error) {
			if (error?.code === "EPIPE" || error?.code === "ERR_STREAM_DESTROYED") this.#emitClose();
		}
	}

	#handle(message) {
		if (message.id !== undefined && typeof message.method === "string") {
			const respond = (result) => this.#write({ jsonrpc: "2.0", id: message.id, result });
			switch (message.method) {
				case "initialize":
					return respond({
						protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
						capabilities: { experimental: { "claude/channel": {}, "claude/channel/permission": {} } },
						serverInfo: { name: "toilet-pi", version: VERSION },
						instructions: INSTRUCTIONS,
					});
				case "ping":
					return respond({});
				case "tools/list":
					return respond({ tools: [] });
				default:
					return this.#write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
			}
		}
		if (message.id === undefined && typeof message.method === "string") {
			const params = message.params ?? {};
			if (this.#onNotification) this.#onNotification(message.method, params);
			else if (this.#queuedNotifications.length < 256) this.#queuedNotifications.push({ method: message.method, params });
		}
	}

	notify(method, params) {
		this.#write({ jsonrpc: "2.0", method, params });
	}
}
