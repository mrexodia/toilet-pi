/**
 * Claude Code transcript (`~/.claude/projects/<slug>/<session>.jsonl`) → Toilet-Pi sanitized messages.
 *
 * Claude Code writes one JSON entry per line. Assistant turns are split into one entry per content block, and tool
 * results come back as user entries carrying `tool_result` blocks. This module turns those entries into the hub's
 * user / assistant / toolResult messages, and reports the live signals the runner needs (tool start/end, model,
 * context size, cost). It is pure: the bridge feeds it lines, it returns what to publish.
 */

import { constants, lstatSync, readdirSync, realpathSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isValidSessionId } from "./ipc.js";

const MAX_TEXT_BYTES = 50 * 1024;
const MAX_TOOLS = 256;
const TAIL_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_TAIL_LINE_BYTES = 16 * 1024 * 1024;
const WINDOWS = process.platform === "win32";

/**
 * `<channel source="toilet-pi" input_id="…">text</channel>`: a message the bridge pushed into the session. As a
 * plugin server the source can carry a namespaced name (such as `plugin:toilet-pi:toilet-pi`), so any source that
 * mentions toilet-pi matches.
 */
const CHANNEL_OPEN_RE = /^(\s*)<channel\s+source="[^"]*toilet-pi[^"]*"([^>]*)>/;
const ATTR_RE = /([A-Za-z_][A-Za-z0-9_]*)="([^"]*)"/g;

export function truncate(text) {
	if (Buffer.byteLength(text, "utf8") <= MAX_TEXT_BYTES) return text;
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (Buffer.byteLength(text.slice(0, mid), "utf8") + 48 <= MAX_TEXT_BYTES) low = mid;
		else high = mid - 1;
	}
	if (low > 0) {
		const code = text.charCodeAt(low - 1);
		if (code >= 0xd800 && code <= 0xdbff) low -= 1;
	}
	return `${text.slice(0, low)}\n... (truncated for toilet-pi at 50KB)`;
}

function normalize(text) {
	return truncate(String(text ?? "").replace(/\r\n/g, "\n").trim());
}

function timestampOf(entry) {
	const value = Date.parse(entry?.timestamp ?? "");
	return Number.isFinite(value) ? value : Date.now();
}

/** Text of a user/tool_result content value (string or blocks), without Claude Code's injected reminders. */
export function contentText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((block) => {
			if (block?.type === "text" && typeof block.text === "string") return [block.text];
			if (block?.type === "image") return ["[image]"];
			return [];
		})
		.filter((text) => !/^\s*<system-reminder>/.test(text))
		.join("\n");
}

/**
 * Remote inputs arrive wrapped in an outer `<channel source="...toilet-pi..." ...>...</channel>` tag. Parse from
 * the opening tag to the final `</channel>` so literal `</channel>` text inside a prompt is preserved intact.
 */
export function unwrapChannel(text) {
	const str = String(text ?? "");
	const openMatch = CHANNEL_OPEN_RE.exec(str);
	if (!openMatch) return { text: str, inputIds: [] };
	const closeTag = "</channel>";
	const bodyStart = openMatch[0].length;
	const closeIdx = str.lastIndexOf(closeTag);
	if (closeIdx < bodyStart) return { text: str, inputIds: [] };
	if (str.slice(closeIdx + closeTag.length).trim() !== "") return { text: str, inputIds: [] };
	const inputIds = [];
	for (const [, key, value] of openMatch[2].matchAll(ATTR_RE)) {
		if (key === "input_id" && value) inputIds.push(value);
	}
	return { text: str.slice(bodyStart, closeIdx).trim(), inputIds };
}

/** Local slash-command plumbing that Claude Code stores as user entries; not conversation. */
function isPlumbing(text) {
	return /^\s*<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>/.test(text);
}

const STOP_REASONS = { end_turn: "stop", tool_use: "toolUse", max_tokens: "length", stop_sequence: "stop", refusal: "refusal", pause_turn: "stop" };

/** Claude Code's folder for a project: its path with every character other than a letter or digit as `-`. */
export function projectSlug(projectDir) {
	return String(projectDir).replace(/[^A-Za-z0-9]/g, "-");
}

function normCase(p) {
	return WINDOWS ? p.toLowerCase() : p;
}

function isInsideDir(root, target) {
	const rel = relative(normCase(root), normCase(target));
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function resolveWithRealAncestor(targetPath) {
	const resolved = resolve(targetPath);
	const tail = [];
	let cursor = resolved;
	for (;;) {
		try {
			const st = lstatSync(cursor);
			if (st.isSymbolicLink()) return null;
			const real = realpathSync(cursor);
			return tail.length > 0 ? join(real, ...tail.reverse()) : real;
		} catch (error) {
			if (error?.code !== "ENOENT") return null;
			const parent = dirname(cursor);
			if (parent === cursor) return resolved;
			tail.push(relative(parent, cursor));
			cursor = parent;
		}
	}
}

/**
 * Validate that `transcriptPath` resolves inside `CLAUDE_CONFIG_DIR/projects` (or `~/.claude/projects`, or an
 * explicit `allowDir`), does not escape via symlinks, and if it already exists is a regular file (not a symlink,
 * FIFO, socket, or device). Returns the resolved path, or `null` if invalid.
 */
export function validateTranscriptPath(transcriptPath, { configDir, allowDir } = {}) {
	if (typeof transcriptPath !== "string" || transcriptPath.trim() === "") return null;
	const roots = [];
	if (configDir) {
		roots.push(resolve(configDir, "projects"));
	} else {
		if (process.env.CLAUDE_CONFIG_DIR) roots.push(resolve(process.env.CLAUDE_CONFIG_DIR, "projects"));
		roots.push(resolve(homedir(), ".claude", "projects"));
	}
	const extraAllow = allowDir || process.env.TOILET_PI_CLAUDE_ALLOW_TRANSCRIPT_DIR;
	if (extraAllow) roots.push(resolve(extraAllow));

	const target = resolve(transcriptPath);
	let existingStat = null;
	try {
		existingStat = lstatSync(target);
	} catch (error) {
		if (error?.code !== "ENOENT") return null;
	}
	if (existingStat !== null) {
		if (existingStat.isSymbolicLink() || !existingStat.isFile()) return null;
	}

	const realTarget = existingStat !== null
		? (() => {
			try {
				return realpathSync(target);
			} catch {
				return null;
			}
		})()
		: resolveWithRealAncestor(target);
	if (realTarget === null) return null;

	for (const root of roots) {
		if (!isInsideDir(root, target)) continue;
		const realRoot = resolveWithRealAncestor(root);
		if (realRoot !== null && isInsideDir(realRoot, realTarget)) return target;
	}
	return null;
}

/**
 * Where Claude Code keeps the transcript of `sessionId`: the existing `<config>/projects/<any>/<id>.jsonl`, else
 * the path it will be created at under the project's folder (a new session writes it with its first message).
 * Returns `null` if `sessionId` fails validation (preventing path traversal).
 */
export function locateTranscript(sessionId, { configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd() } = {}) {
	if (!isValidSessionId(sessionId)) return null;
	const projects = resolve(configDir, "projects");
	const file = `${sessionId}.jsonl`;
	try {
		for (const folder of readdirSync(projects)) {
			const candidate = resolve(projects, folder, file);
			if (!isInsideDir(projects, candidate)) continue;
			try {
				const st = lstatSync(candidate);
				if (!st.isSymbolicLink() && st.isFile()) return candidate;
			} catch {
				// missing or unreadable
			}
		}
	} catch {
		// no projects folder yet
	}
	return join(projects, projectSlug(projectDir), file);
}

export class Transcript {
	constructor() {
		/** @type {Array<Record<string, unknown>>} */
		this.messages = [];
		/** Whether the session has earlier messages than `messages`. */
		this.dropped = false;
		/** toolCallId → what the hub needs to label its result. */
		this.tools = new Map();
		this.model = null;
		this.contextTokens = null;
		this.costUsd = null;
		this.cwd = null;
	}

	/**
	 * Apply one transcript entry. Returns events for the hub, in order:
	 * `{ type: "message", message }`, `{ type: "tool_start", … }`, `{ type: "tool_end", … }`,
	 * `{ type: "usage" }`, `{ type: "model" }`, `{ type: "delivered", inputIds }`, `{ type: "interrupted" }`.
	 */
	apply(entry) {
		const out = [];
		if (!entry || typeof entry !== "object") return out;
		if (entry.type === "cost-state" && Number.isFinite(entry.totalCostUSD)) {
			this.costUsd = entry.totalCostUSD;
			out.push({ type: "usage" });
			return out;
		}
		// Channel messages (including our own remote inputs) are stored as meta entries with a channel origin.
		const fromChannel = entry.origin?.kind === "channel";
		if (entry.isSidechain || entry.isCompactSummary || (entry.isMeta && !fromChannel)) return out;
		// Claude Code tells the model about finished background tasks in user entries; nobody typed those.
		if (entry.origin?.kind === "task-notification") return out;
		if (typeof entry.cwd === "string") this.cwd = entry.cwd;
		const message = entry.message;
		if (!message || (entry.type !== "user" && entry.type !== "assistant")) return out;
		const entryId = typeof entry.uuid === "string" ? entry.uuid : undefined;
		const timestamp = timestampOf(entry);

		if (entry.type === "assistant") {
			if (typeof message.model === "string" && message.model !== "<synthetic>" && message.model !== this.model) {
				this.model = message.model;
				out.push({ type: "model" });
			}
			const usage = message.usage;
			if (usage && typeof usage === "object") {
				const inputTokens = Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0;
				const cacheRead = Number.isFinite(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : 0;
				const cacheCreation = Number.isFinite(usage.cache_creation_input_tokens) ? usage.cache_creation_input_tokens : 0;
				const outputTokens = Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0;
				if (inputTokens > 0 || cacheRead > 0 || cacheCreation > 0) {
					this.contextTokens = inputTokens + cacheRead + cacheCreation + outputTokens;
					out.push({ type: "usage" });
				}
			}
			const blocks = Array.isArray(message.content) ? message.content : [{ type: "text", text: String(message.content ?? "") }];
			const text = normalize(blocks.flatMap((b) => (b?.type === "text" ? [b.text] : [])).join(""));
			const thinkingText = normalize(blocks.flatMap((b) => (b?.type === "thinking" ? [b.thinking] : [])).join("\n\n"));
			const stopReason = STOP_REASONS[message.stop_reason] ?? (typeof message.stop_reason === "string" ? message.stop_reason : undefined);
			if (text !== "" || thinkingText !== "") {
				out.push({ type: "message", message: {
					role: "assistant", timestamp, text, ...(entryId ? { entryId } : {}),
					...(thinkingText === "" ? {} : { thinkingText }),
					...(stopReason ? { stopReason } : {}),
				} });
			}
			for (const block of blocks) {
				if (block?.type !== "tool_use" || typeof block.id !== "string") continue;
				if (this.tools.has(block.id)) this.tools.delete(block.id);
				this.tools.set(block.id, { toolName: block.name || "tool", args: block.input, startedAt: timestamp });
				while (this.tools.size > MAX_TOOLS) {
					const oldest = this.tools.keys().next().value;
					this.tools.delete(oldest);
				}
				out.push({ type: "tool_start", toolCallId: block.id, toolName: block.name || "tool", args: block.input });
			}
			for (const each of out) if (each.type === "message") this.remember(each.message);
			return out;
		}

		// user
		const content = message.content;
		const results = Array.isArray(content) ? content.filter((b) => b?.type === "tool_result") : [];
		for (const block of results) {
			const started = this.tools.get(block.tool_use_id);
			this.tools.delete(block.tool_use_id);
			const isError = block.is_error === true;
			const result = {
				role: "toolResult", timestamp, ...(entryId ? { entryId: `${entryId}:${block.tool_use_id}` } : {}),
				toolCallId: String(block.tool_use_id ?? ""), toolName: started?.toolName || "tool",
				text: normalize(contentText(block.content)), isError,
				...(started?.args === undefined ? {} : { args: started.args }),
				...(started?.startedAt === undefined ? {} : { durationMs: Math.max(0, timestamp - started.startedAt) }),
			};
			out.push({ type: "tool_end", toolCallId: result.toolCallId, toolName: result.toolName, isError });
			out.push({ type: "message", message: result });
		}
		// Extract non-tool_result text blocks even when tool_result blocks are also present in the same entry.
		const raw = contentText(content);
		if (raw.trim() !== "" && !isPlumbing(raw)) {
			const { text, inputIds } = fromChannel ? unwrapChannel(raw) : { text: raw, inputIds: [] };
			if (inputIds.length > 0) out.push({ type: "delivered", inputIds });
			if (!fromChannel && /^\s*\[Request interrupted by user/.test(text)) out.push({ type: "interrupted" });
			const shown = normalize(text);
			if (shown !== "") {
				out.push({ type: "message", message: {
					role: "user", timestamp, text: shown, ...(entryId ? { entryId } : {}),
					...(inputIds.length > 0 ? { remoteInputId: inputIds[0] } : {}),
				} });
			}
		}
		for (const each of out) if (each.type === "message") this.remember(each.message);
		return out;
	}

	/** Keep a message for hello and history (the last 5000). */
	remember(message) {
		this.messages.push(message);
		if (this.messages.length <= 5000) return;
		this.messages.splice(0, this.messages.length - 5000);
		this.dropped = true;
	}
}

/** Follows a growing JSONL file from a byte offset, yielding whole lines only. */
export class Tail {
	constructor(path, { validatePath = null, onReset = null, chunkBytes = TAIL_CHUNK_BYTES, maxLineBytes = MAX_TAIL_LINE_BYTES } = {}) {
		this.path = path;
		this.offset = 0;
		this.ino = null;
		this.dev = null;
		this.resetCount = 0;
		this.skippingOversized = false;
		this.validatePath = validatePath;
		this.onReset = onReset;
		this.chunkBytes = chunkBytes;
		this.maxLineBytes = maxLineBytes;
		/** Bytes after the last newline: kept undecoded, since a read can end inside a multibyte character. */
		this.partial = Buffer.alloc(0);
	}

	#reset(ino, dev) {
		this.offset = 0;
		this.partial = Buffer.alloc(0);
		this.skippingOversized = false;
		this.ino = ino;
		this.dev = dev;
		this.resetCount += 1;
		this.onReset?.();
	}

	#consumeChunk(chunk, entries) {
		let slice = chunk;
		if (this.skippingOversized) {
			const nl = slice.indexOf(0x0a);
			if (nl < 0) return;
			this.skippingOversized = false;
			slice = slice.subarray(nl + 1);
			if (slice.length === 0) return;
		}
		if (this.partial.length + slice.length > this.maxLineBytes && slice.indexOf(0x0a) < 0) {
			this.partial = Buffer.alloc(0);
			this.skippingOversized = true;
			return;
		}
		const data = this.partial.length > 0 ? Buffer.concat([this.partial, slice]) : slice;
		let start = 0;
		for (;;) {
			const nl = data.indexOf(0x0a, start);
			if (nl < 0) break;
			if (nl - start <= this.maxLineBytes) {
				const line = data.subarray(start, nl).toString("utf8");
				if (line.trim() !== "") {
					try {
						entries.push(JSON.parse(line));
					} catch {
						// a corrupt line: skip it rather than stall the tail
					}
				}
			}
			start = nl + 1;
		}
		const remainder = data.subarray(start);
		if (remainder.length > this.maxLineBytes) {
			this.partial = Buffer.alloc(0);
			this.skippingOversized = true;
		} else {
			// Copy remainder bytes so we never retain the backing buffer of a large read chunk.
			this.partial = remainder.length > 0 ? Buffer.from(remainder) : Buffer.alloc(0);
		}
	}

	async read() {
		if (this.validatePath && !this.validatePath(this.path)) return [];
		let st;
		try {
			st = await lstat(this.path, { bigint: true });
		} catch {
			return [];
		}
		if (st.isSymbolicLink() || !st.isFile()) return [];
		const statSize = Number(st.size);
		const rotated = this.ino !== null && st.ino !== 0n && (st.ino !== this.ino || st.dev !== this.dev);
		if (rotated || statSize < this.offset) {
			// Rewritten, truncated, or atomically replaced underneath us: start over.
			this.#reset(st.ino, st.dev);
		} else if (this.ino === null) {
			this.ino = st.ino;
			this.dev = st.dev;
		}
		if (statSize === this.offset) return [];
		let handle;
		try {
			handle = await open(this.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		} catch (error) {
			if (error?.code === "ENOENT" || error?.code === "ELOOP") return [];
			throw error;
		}
		try {
			const fst = await handle.stat({ bigint: true });
			if (!fst.isFile()) return [];
			const targetSize = Number(fst.size);
			const openRotated = this.ino !== null && fst.ino !== 0n && (fst.ino !== this.ino || fst.dev !== this.dev);
			if (openRotated || targetSize < this.offset) {
				this.#reset(fst.ino, fst.dev);
			}
			if (targetSize <= this.offset) return [];
			const entries = [];
			const bufSize = Math.min(this.chunkBytes, targetSize - this.offset);
			const buffer = Buffer.allocUnsafe(bufSize);
			while (this.offset < targetSize) {
				const toRead = Math.min(bufSize, targetSize - this.offset);
				const { bytesRead } = await handle.read(buffer, 0, toRead, this.offset);
				if (bytesRead <= 0) break;
				this.offset += bytesRead;
				this.#consumeChunk(buffer.subarray(0, bytesRead), entries);
			}
			return entries;
		} finally {
			await handle.close();
		}
	}
}
