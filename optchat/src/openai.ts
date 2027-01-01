/**
 * The agent as an OpenAI-compatible endpoint (`/v1/models`, `/v1/chat/completions`) for Open WebUI and other chat
 * clients. Every request feeds the same forever memory: only the newest user message becomes a turn, and the history
 * a client resends is ignored, because the agent remembers it already. A request that arrives while a turn runs is
 * sent to it as steering.
 *
 * Progress streams in shapes Open WebUI shows without any plugin:
 * - the answer as `delta.content`;
 * - thinking, and a line for each tool call and its result, as `delta.reasoning_content` (the "Thought for…" block);
 * - a live status line as a top-level `event: { type: "status", ... }`, which Open WebUI passes to its event emitter.
 * Tool calls are never sent as `tool_calls`: the client would try to run them itself.
 */

import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { Submission, SubmissionId } from "@earendil-works/pi-durable";
import { type AgentEvent, resultHead, watchAgentEvents } from "./events.ts";
import type { Agent } from "./host.ts";
import { StreamedMessage } from "./stream.ts";

const context = BACKGROUND_CONTEXT;
const MAX_BODY = 64 * 1024 * 1024;
const STEERED = "(Added to what I'm working on now; the answer will continue in the chat where that started.)";

export type Piece =
	| { readonly kind: "content"; readonly text: string }
	| { readonly kind: "reasoning"; readonly text: string }
	| { readonly kind: "status"; readonly description: string; readonly done: boolean };

type ChatMessage = { role?: unknown; content?: unknown };

/** A picture sent in the message, as base64 data. */
export type Picture = { readonly mimeType: string; readonly data: string };

/** The newest user message: its text, the pictures sent inline, and links to pictures elsewhere. */
export function lastUserInput(messages: unknown): { text: string; pictures: Picture[]; links: string[] } | undefined {
	if (!Array.isArray(messages)) return undefined;
	for (let k = messages.length - 1; k >= 0; k--) {
		const message = messages[k] as ChatMessage | null;
		if (message === null || typeof message !== "object" || message.role !== "user") continue;
		const { content } = message;
		if (typeof content === "string") return { text: content, pictures: [], links: [] };
		if (!Array.isArray(content)) return undefined;
		const parts: string[] = [];
		const pictures: Picture[] = [];
		const links: string[] = [];
		for (const part of content as { type?: unknown; text?: unknown; image_url?: unknown }[]) {
			if (part?.type === "text" && typeof part.text === "string") parts.push(part.text);
			else if (part?.type === "image_url" || part?.type === "input_image") {
				const raw = part.image_url;
				const url = typeof raw === "string" ? raw : typeof (raw as { url?: unknown })?.url === "string" ? (raw as { url: string }).url : "";
				const data = /^data:(image\/[\w.+-]+);base64,([\s\S]*)$/.exec(url);
				if (data !== null) pictures.push({ mimeType: data[1]!, data: data[2]!.replace(/\s+/g, "") });
				else if (/^https?:\/\//.test(url)) links.push(url);
			}
		}
		return { text: parts.join("\n"), pictures, links };
	}
	return undefined;
}

/** The newest user message's text. */
export function lastUserText(messages: unknown): string | undefined {
	return lastUserInput(messages)?.text;
}

const EXTENSIONS: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg" };

/** Saves the pictures under `inbox/<date>/` in the home; returns their paths relative to it. */
export async function savePictures(home: string, pictures: readonly Picture[], now = new Date()): Promise<string[]> {
	if (pictures.length === 0) return [];
	const pad = (n: number) => String(n).padStart(2, "0");
	const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
	const stamp = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
	await mkdir(join(home, "inbox", day), { recursive: true });
	const paths: string[] = [];
	for (const [k, picture] of pictures.entries()) {
		const path = `inbox/${day}/${stamp}-${randomUUID().slice(0, 4)}-${k + 1}.${EXTENSIONS[picture.mimeType] ?? picture.mimeType.split("/")[1]!.replace(/\W/g, "")}`;
		await writeFile(join(home, path), Buffer.from(picture.data, "base64"));
		paths.push(path);
	}
	return paths;
}

/** The lines added to the message about its pictures, so the memory keeps where they are. */
export function pictureNote(paths: readonly string[], links: readonly string[], seen: boolean): string {
	const lines = [
		...paths.map((path) => `[The user attached a picture, saved as ${path}${seen ? "; read the file to see it again later" : "; your model can't see pictures, so use tools on the file"}]`),
		...links.map((url) => `[The user attached a picture from ${url}]`),
	];
	return lines.length === 0 ? "" : `\n\n${lines.join("\n")}`;
}

/** Open WebUI's background prompts (title, tags, follow-ups, search queries, autocomplete) all start like this. */
export function isTaskPrompt(text: string): boolean {
	return /^\s*### Task:/.test(text);
}

function brief(toolName: string, args: unknown): string {
	const record = (args ?? {}) as Record<string, unknown>;
	const pick = record.command ?? record.path ?? record.query ?? record.url ?? Object.values(record).find((v) => typeof v === "string");
	const text = typeof pick === "string" ? pick.replace(/\s+/g, " ").trim() : "";
	return text === "" ? toolName : `${toolName}: ${text.length > 80 ? `${text.slice(0, 79)}…` : text}`;
}

/**
 * Turns one run's agent events into pieces to stream. Pure apart from its own state, so it is tested on fake events.
 * Consecutive assistant messages of one run (text, then tools, then more text) are joined with a blank line.
 */
export class EventMapper {
	readonly #partial = new StreamedMessage();
	#content = "";
	#reasoning = "";
	#messageText = false;
	#messageThinking = false;
	/** The last assistant error of the run, shown at the end unless already shown. */
	error: string | undefined;

	get content(): string {
		return this.#content;
	}

	/** Whether an answer is streaming: its start was seen, its end not yet. */
	#open = false;

	get reasoning(): string {
		return this.#reasoning;
	}

	map(event: AgentEvent): Piece[] {
		switch (event.type) {
			case "message_start":
				if (event.message.role !== "assistant") return [];
				this.#messageText = false;
				this.#messageThinking = false;
				this.#open = true;
				return this.#added(this.#partial.start(event.message));
			case "message_update":
				return this.#added(this.#partial.apply(event.changes));
			case "message_end": {
				const message = event.entry.model?.[0];
				if (message?.role !== "assistant") return [];
				// The end of the answer, or all of a quick one, can arrive only with the finished message: show what the
				// stream has not shown yet.
				if (!this.#open) {
					this.#partial.reset();
					this.#messageText = false;
					this.#messageThinking = false;
				}
				this.#open = false;
				const pieces = this.#added(this.#partial.apply([{ type: "message", message }]));
				this.#partial.reset();
				if (message.stopReason === "error") this.error = message.errorMessage ?? "the model stopped with an error";
				return pieces;
			}
			case "tool_execution_start":
				return [
					{ kind: "status", description: `Running ${brief(event.toolName, event.args)}`, done: false },
					this.#line(`» ${event.toolName} ${JSON.stringify(event.args).slice(0, 300)}`),
				];
			case "tool_execution_end":
				return [this.#line(`← ${resultHead(event.entry) || "(no output)"}`), { kind: "status", description: "Thinking…", done: false }];
			case "auto_retry_start":
				return [{ kind: "status", description: `Retrying (attempt ${event.attempt}): ${event.errorMessage}`, done: false }];
			case "task_failed":
				return [this.#line(`(task ${event.kind} failed: ${event.message})`)];
			default:
				return [];
		}
	}

	/** The run's closing pieces: an error not yet shown, and the status marked done. */
	finish(unanswered?: string): Piece[] {
		const pieces: Piece[] = [];
		const problem = this.error ?? unanswered;
		if (problem !== undefined) pieces.push(this.#text(/^error\s*:/i.test(problem) ? problem : `Error: ${problem}`, true));
		pieces.push({ kind: "status", description: problem === undefined ? "Done" : "Stopped", done: true });
		return pieces;
	}

	#added(added: { text: string; thinking: string }): Piece[] {
		const pieces: Piece[] = [];
		if (added.thinking !== "") {
			const sep = !this.#messageThinking && this.#reasoning !== "" && !this.#reasoning.endsWith("\n\n") ? (this.#reasoning.endsWith("\n") ? "\n" : "\n\n") : "";
			this.#messageThinking = true;
			this.#reasoning += sep + added.thinking;
			pieces.push({ kind: "reasoning", text: sep + added.thinking });
		}
		if (added.text !== "") pieces.push(this.#text(added.text, false));
		return pieces;
	}

	#text(text: string, fresh: boolean): Piece {
		const sep = (fresh || !this.#messageText) && this.#content !== "" ? "\n\n" : "";
		this.#messageText = true;
		this.#content += sep + text;
		return { kind: "content", text: sep + text };
	}

	#line(line: string): Piece {
		const sep = this.#reasoning === "" || this.#reasoning.endsWith("\n") ? "" : "\n\n";
		this.#reasoning += `${sep}${line}\n`;
		// A tool line ends this message's thinking: thinking after it starts a new paragraph.
		this.#messageThinking = false;
		return { kind: "reasoning", text: `${sep}${line}\n` };
	}
}

/** Where a completion goes: an SSE stream, or one JSON body at the end. */
interface Sink {
	piece(piece: Piece): void;
	end(): void;
}

class SseSink implements Sink {
	readonly #res: ServerResponse;
	readonly #base: { id: string; object: string; created: number; model: string };
	readonly #ping: NodeJS.Timeout;
	#ended = false;

	constructor(res: ServerResponse, id: string, model: string, pingMs: number) {
		this.#res = res;
		this.#base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model };
		res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
		res.flushHeaders();
		this.#send({ choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
		// Comments keep proxies and idle timeouts from closing a stream while a long tool runs; clients skip them.
		this.#ping = setInterval(() => this.#write(": ping\n\n"), pingMs);
		this.#ping.unref();
	}

	#write(text: string): void {
		if (!this.#ended && !this.#res.destroyed) this.#res.write(text);
	}

	#send(chunk: Record<string, unknown>): void {
		this.#write(`data: ${JSON.stringify({ ...this.#base, ...chunk })}\n\n`);
	}

	piece(piece: Piece): void {
		if (piece.kind === "status") {
			this.#send({ choices: [], event: { type: "status", data: { description: piece.description, done: piece.done } } });
		} else {
			const delta = piece.kind === "content" ? { content: piece.text } : { reasoning_content: piece.text };
			this.#send({ choices: [{ index: 0, delta, finish_reason: null }] });
		}
	}

	end(): void {
		this.#send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
		this.#write("data: [DONE]\n\n");
		this.#ended = true;
		clearInterval(this.#ping);
		this.#res.end();
	}
}

class JsonSink implements Sink {
	readonly #res: ServerResponse;
	readonly #id: string;
	readonly #model: string;
	#content = "";
	#reasoning = "";

	constructor(res: ServerResponse, id: string, model: string) {
		this.#res = res;
		this.#id = id;
		this.#model = model;
	}

	piece(piece: Piece): void {
		if (piece.kind === "content") this.#content += piece.text;
		else if (piece.kind === "reasoning") this.#reasoning += piece.text;
	}

	end(): void {
		const message = { role: "assistant", content: this.#content, ...(this.#reasoning === "" ? {} : { reasoning_content: this.#reasoning }) };
		sendJson(this.#res, 200, {
			id: this.#id,
			object: "chat.completion",
			created: Math.floor(Date.now() / 1000),
			model: this.#model,
			choices: [{ index: 0, message, finish_reason: "stop" }],
		});
	}
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	if (res.headersSent || res.destroyed) return;
	const text = JSON.stringify(body);
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
	res.end(text);
}

function sendError(res: ServerResponse, status: number, message: string, type = "invalid_request_error"): void {
	sendJson(res, status, { error: { message, type } });
}

async function readBody(req: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of req) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY) throw Object.assign(new Error("request too large"), { status: 413 });
		chunks.push(chunk as Buffer);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw Object.assign(new Error("the body is not JSON"), { status: 400 });
	}
}

function authorized(req: IncomingMessage, key: string | undefined): boolean {
	if (key === undefined || key === "") return true;
	const header = req.headers.authorization ?? "";
	const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7).trim() : "");
	const wanted = Buffer.from(key);
	return given.length === wanted.length && timingSafeEqual(given, wanted);
}

export type OpenAIServerOptions = {
	readonly agent: Agent;
	readonly host?: string;
	readonly port?: number;
	/** Required bearer key; without one the server only accepts requests when bound to a loopback host. */
	readonly key?: string;
	/** The model id the endpoint lists and answers as; default "optchat". */
	readonly model?: string;
	readonly log?: (text: string) => void;
	/** Interval of the SSE keepalive comments; default 15 seconds. */
	readonly pingMs?: number;
};

export type OpenAIServer = { readonly url: string; readonly server: Server; close(): Promise<void> };

export function isLoopback(host: string): boolean {
	const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
	return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export async function startOpenAI(options: OpenAIServerOptions): Promise<OpenAIServer> {
	const { agent } = options;
	const host = options.host ?? "127.0.0.1";
	const key = options.key === "" ? undefined : options.key;
	if (key === undefined && !isLoopback(host)) {
		throw new Error(`openai: listening on ${host} needs a key: set OPTCHAT_OPENAI_KEY`);
	}
	const modelId = options.model ?? "optchat";
	const log = options.log ?? (() => {});
	const pingMs = options.pingMs ?? 15_000;

	/** A one-shot answer without memory or tools, for the client's own background prompts. */
	const taskReply = async (text: string): Promise<string> => {
		const chat = await agent.optchat.state();
		const ref = chat.compactor ?? (await agent.root.agent(context)).model;
		const model = ref === undefined ? undefined : agent.modelRuntime.getModel(ref.provider, ref.modelId);
		if (model === undefined) throw new Error("no model for background prompts");
		const reply = await agent.modelRuntime.completeSimple(model, { messages: [{ role: "user", content: text, timestamp: Date.now() }] });
		if (reply.stopReason === "error") throw new Error(reply.errorMessage ?? "the model failed");
		return reply.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
	};

	/** Whether the turns' model takes pictures. */
	const canSee = async (): Promise<boolean> => {
		const ref = (await agent.root.agent(context)).model;
		const model = ref === undefined ? undefined : agent.modelRuntime.getModel(ref.provider, ref.modelId);
		return model?.input?.includes("image") === true;
	};

	const runTurn = async (text: string, images: ImageContent[] | undefined, sink: Sink, res: ServerResponse): Promise<void> => {
		const mapper = new EventMapper();
		const stream = await watchAgentEvents(agent.harness, agent.root, context);
		let mine: SubmissionId | undefined;
		let active = false;
		let done = false;
		let finished!: () => void;
		const over = new Promise<void>((resolve) => {
			finished = resolve;
		});
		const buffered: AgentEvent[] = [];
		const handle = (event: AgentEvent): void => {
			if (done) return;
			if (event.type === "run_start" && event.inputs.includes(mine!)) active = true;
			if (!active) return;
			for (const piece of mapper.map(event)) sink.piece(piece);
			if (event.type === "run_end" && event.inputs.includes(mine!)) finished();
		};
		stream.start(async (events) => {
			if (mine === undefined) buffered.push(...events);
			else for (const event of events) handle(event);
		});
		// The Stop button closes the connection: abort the run it started.
		const onClose = () => {
			if (!done && mine !== undefined) {
				log(`client went away; aborting the turn`);
				void agent.root.abort(context).catch((error) => log(`abort failed: ${error instanceof Error ? error.message : String(error)}`));
			}
		};
		res.on("close", onClose);
		let submission: Submission;
		try {
			submission = await agent.optchat.turn(text, {
				...(images === undefined ? {} : { images }),
				onWait: () => sink.piece({ kind: "status", description: "Organizing my memory…", done: false }),
			});
		} catch (error) {
			await stream.stop();
			res.off("close", onClose);
			throw error;
		}
		mine = submission.id;
		sink.piece({ kind: "status", description: "Thinking…", done: false });
		for (const event of buffered.splice(0)) handle(event);
		let unanswered: string | undefined;
		void submission.wait(context).then(
			async (settled) => {
				if (settled.status === "unanswered") unanswered = settled.reason;
				// Let the run's last events arrive before closing, as when watching from a terminal.
				await new Promise((resolve) => setTimeout(resolve, 200));
				finished();
			},
			(error) => {
				unanswered = error instanceof Error ? error.message : String(error);
				finished();
			},
		);
		await over;
		done = true;
		res.off("close", onClose);
		await stream.stop();
		for (const piece of mapper.finish(unanswered === "aborted" ? undefined : unanswered)) sink.piece(piece);
		sink.end();
	};

	const chat = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		const body = (await readBody(req)) as { messages?: unknown; stream?: unknown; model?: unknown };
		const input = lastUserInput(body?.messages);
		if (input === undefined || (input.text.trim() === "" && input.pictures.length === 0 && input.links.length === 0)) {
			return sendError(res, 400, "no user message");
		}
		const model = typeof body.model === "string" && body.model !== "" ? body.model : modelId;
		const id = `chatcmpl-${randomUUID()}`;
		const sink: Sink = body.stream === true ? new SseSink(res, id, model, pingMs) : new JsonSink(res, id, model);
		const chatId = req.headers["x-openwebui-chat-id"];
		if (isTaskPrompt(input.text)) {
			const text = input.text;
			log(`background prompt${chatId ? ` (chat ${chatId})` : ""}: answered without memory`);
			try {
				sink.piece({ kind: "content", text: await taskReply(text) });
			} catch (error) {
				sink.piece({ kind: "content", text: "" });
				log(`background prompt failed: ${error instanceof Error ? error.message : String(error)}`);
			}
			return sink.end();
		}
		const seen = input.pictures.length > 0 && (await canSee());
		const paths = await savePictures(agent.home, input.pictures);
		const text = `${input.text}${pictureNote(paths, input.links, seen)}`.trim();
		const images = seen ? input.pictures.map((p) => ({ type: "image" as const, data: p.data, mimeType: p.mimeType })) : undefined;
		log(`message${chatId ? ` (chat ${chatId})` : ""}: ${text.replace(/\s+/g, " ").slice(0, 80)}`);
		const steer = async () => {
			await agent.optchat.steer(text, undefined, images);
			sink.piece({ kind: "content", text: STEERED });
			sink.end();
		};
		if (await agent.optchat.busy()) return steer();
		try {
			await runTurn(text, images, sink, res);
		} catch (error) {
			if (error instanceof Error && /already running/.test(error.message)) return steer();
			sink.piece({ kind: "content", text: `Error: ${error instanceof Error ? error.message : String(error)}` });
			sink.piece({ kind: "status", description: "Stopped", done: true });
			sink.end();
		}
	};

	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		const path = url.pathname.replace(/\/+$/, "");
		void (async () => {
			if (!authorized(req, key)) return sendError(res, 401, "invalid API key", "authentication_error");
			if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
				return sendJson(res, 200, { object: "list", data: [{ id: modelId, object: "model", created: 0, owned_by: "optchat" }] });
			}
			if (req.method === "POST" && (path === "/v1/chat/completions" || path === "/chat/completions")) return chat(req, res);
			return sendError(res, 404, `no route ${req.method} ${url.pathname}`);
		})().catch((error) => {
			const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 500;
			log(`request failed: ${error instanceof Error ? error.message : String(error)}`);
			if (!res.headersSent) sendError(res, status, error instanceof Error ? error.message : String(error));
			else res.end();
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 8080, host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address() as AddressInfo;
	const shown = address.family === "IPv6" ? `[${address.address}]` : address.address;
	return {
		url: `http://${shown}:${address.port}/v1`,
		server,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}
