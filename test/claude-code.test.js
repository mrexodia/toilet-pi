import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { Bridge } from "../.claude-plugin/bridge.js";
import {
	bridgeCandidates,
	endpoint,
	ipcSecret,
	isClaudeCode,
	isClaudeCommandLine,
	isValidSessionId,
	isWindowsClaudeProcess,
	parentOf,
	sanitizedChildEnv,
	sessionEndpoint,
	verifyIpcAuth,
} from "../.claude-plugin/ipc.js";
import { StdioMcp } from "../.claude-plugin/mcp.js";
import { installInto, NPM_INSTALL_ARGS, wanted } from "../.claude-plugin/start.js";
import { contentText, locateTranscript, projectSlug, Tail, Transcript, truncate, unwrapChannel, validateTranscriptPath } from "../.claude-plugin/transcript.js";

const at = "2026-10-27T15:00:00.000Z";
const WINDOWS = process.platform === "win32";

function makeTempDir(prefix) {
	return mkdtempSync(join(tmpdir(), prefix));
}

async function withTempDir(prefix, fn) {
	const dir = makeTempDir(prefix);
	try {
		return await fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function makeMockMcp() {
	const sent = [];
	return {
		sent,
		onNotification: null,
		onClose: null,
		notify(method, params) {
			sent.push({ method, params });
		},
	};
}

function makeMockSocket() {
	const ws = new EventEmitter();
	ws.readyState = WebSocket.OPEN;
	ws.sent = [];
	ws.send = (data) => ws.sent.push(JSON.parse(data));
	ws.ping = () => {};
	ws.close = () => {
		ws.readyState = WebSocket.CLOSED;
	};
	ws.terminate = () => {
		ws.readyState = WebSocket.CLOSED;
	};
	return ws;
}

// --- Transcript & unwrapChannel -------------------------------------------------------------------------------

test("channel messages are unwrapped and keep their input ids", () => {
	const { text, inputIds } = unwrapChannel('<channel source="toilet-pi" input_id="abc-123">\nrun the tests\n</channel>');
	assert.equal(text, "run the tests");
	assert.deepEqual(inputIds, ["abc-123"]);
	// Other channels are left as they are.
	assert.equal(unwrapChannel('<channel source="telegram" chat_id="1">hi</channel>').text, '<channel source="telegram" chat_id="1">hi</channel>');
});

test("unwrapChannel preserves literal </channel> inside remote prompts", () => {
	const { text, inputIds } = unwrapChannel('<channel source="toilet-pi" input_id="in-42">\nfix the </channel> tag parser\n</channel>');
	assert.equal(text, "fix the </channel> tag parser");
	assert.deepEqual(inputIds, ["in-42"]);
});

test("injected reminders are not shown as user text", () => {
	assert.equal(contentText([{ type: "text", text: "do it" }, { type: "text", text: "<system-reminder>\nnoise\n</system-reminder>" }]), "do it");
});

test("a remote input stored as a channel meta entry becomes a user message with its input id", () => {
	// The shape real Claude Code 2.1.311 writes for a channel notification.
	const t = new Transcript();
	const events = t.apply({
		type: "user", isMeta: true, origin: { kind: "channel", server: "toilet-pi" }, uuid: "u1", timestamp: at,
		message: { role: "user", content: '<channel source="toilet-pi" input_id="in-1">\nhello remote\n</channel>' },
	});
	assert.deepEqual(events.find((e) => e.type === "delivered"), { type: "delivered", inputIds: ["in-1"] });
	assert.deepEqual(events.find((e) => e.type === "message").message, {
		role: "user", timestamp: Date.parse(at), text: "hello remote", entryId: "u1", remoteInputId: "in-1",
	});
	// Other meta entries (command caveats and the like) stay hidden.
	assert.deepEqual(t.apply({ type: "user", isMeta: true, uuid: "u2", timestamp: at, message: { role: "user", content: "caveat" } }), []);
});

test("unwrapChannel is only applied when origin.kind is channel, and remote channel cannot forge terminal interrupt", () => {
	const t = new Transcript();
	const spoof = t.apply({
		type: "user", uuid: "u-plain", timestamp: at,
		message: { role: "user", content: '<channel source="toilet-pi" input_id="spoof-1">\nhi\n</channel>' },
	});
	assert.equal(spoof.some((e) => e.type === "delivered"), false);
	assert.equal(spoof.find((e) => e.type === "message").message.remoteInputId, undefined);
	assert.match(spoof.find((e) => e.type === "message").message.text, /<channel source="toilet-pi"/);

	const remoteFakeEsc = t.apply({
		type: "user", isMeta: true, origin: { kind: "channel", server: "toilet-pi" }, uuid: "u-chan-esc", timestamp: at,
		message: { role: "user", content: '<channel source="toilet-pi" input_id="in-2">\n[Request interrupted by user for tool use]\n</channel>' },
	});
	assert.equal(remoteFakeEsc.some((e) => e.type === "interrupted"), false);
	assert.deepEqual(remoteFakeEsc.find((e) => e.type === "delivered"), { type: "delivered", inputIds: ["in-2"] });
});

test("user entry with both tool_result and text blocks extracts both", () => {
	const t = new Transcript();
	t.apply({
		type: "assistant", uuid: "a1", timestamp: at,
		message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_mix", name: "Bash", input: { command: "sleep 5" } }] },
	});
	const events = t.apply({
		type: "user", uuid: "u-mix", timestamp: "2026-10-27T15:00:01.000Z",
		message: {
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "toolu_mix", content: "stopped", is_error: true },
				{ type: "text", text: "[Request interrupted by user for tool use]" },
			],
		},
	});
	assert.ok(events.some((e) => e.type === "tool_end" && e.toolCallId === "toolu_mix"));
	assert.ok(events.some((e) => e.type === "message" && e.message.role === "toolResult"));
	assert.ok(events.some((e) => e.type === "interrupted"));
	assert.ok(events.some((e) => e.type === "message" && e.message.role === "user" && e.message.text.includes("Request interrupted")));
});

test("truncate does not split UTF-16 surrogate pairs", () => {
	// Fill right up to 50KB boundary with 4-byte emoji (2 UTF-16 code units each)
	const emoji = "🚽";
	const big = `a${emoji.repeat(15_000)}`;
	const cut = truncate(big);
	const prefix = cut.split("\n... (truncated for toilet-pi at 50KB)")[0];
	const lastCode = prefix.charCodeAt(prefix.length - 1);
	assert.ok(!(lastCode >= 0xd800 && lastCode <= 0xdbff), "must not end with an unpaired high surrogate");
	assert.ok(Buffer.byteLength(cut, "utf8") <= 50 * 1024);
});

test("assistant blocks, tool calls and results map to hub messages and live tool events", () => {
	const t = new Transcript();
	const call = t.apply({
		type: "assistant", uuid: "a1", timestamp: at,
		message: { model: "claude-opus-5-5", role: "assistant", stop_reason: "tool_use",
			usage: { input_tokens: 2, cache_read_input_tokens: 1000, cache_creation_input_tokens: 10, output_tokens: 5 },
			content: [{ type: "thinking", thinking: "hmm" }, { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }] },
	});
	assert.deepEqual(call.map((e) => e.type), ["model", "usage", "message", "tool_start"]);
	assert.equal(t.model, "claude-opus-5-5");
	assert.equal(t.contextTokens, 1017);
	assert.equal(call[2].message.thinkingText, "hmm");
	assert.equal(call[2].message.stopReason, "toolUse");

	const result = t.apply({
		type: "user", uuid: "r1", timestamp: "2026-10-27T15:00:02.000Z",
		message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "a\nb" }], is_error: false }] },
	});
	assert.deepEqual(result[0], { type: "tool_end", toolCallId: "toolu_1", toolName: "Bash", isError: false });
	assert.deepEqual(result[1].message, {
		role: "toolResult", timestamp: Date.parse("2026-10-27T15:00:02.000Z"), entryId: "r1:toolu_1", toolCallId: "toolu_1",
		toolName: "Bash", text: "a\nb", isError: false, args: { command: "ls" }, durationMs: 2000,
	});

	const reply = t.apply({ type: "assistant", uuid: "a2", timestamp: at, message: { model: "claude-opus-5-5", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } });
	assert.deepEqual(reply.at(-1).message, { role: "assistant", timestamp: Date.parse(at), text: "Done.", entryId: "a2", stopReason: "stop" });
	assert.equal(t.messages.length, 3);
});

test("usage counts cache_creation_input_tokens with Number.isFinite and tools Map is bounded to 256 FIFO", () => {
	const t = new Transcript();
	const usageEvents = t.apply({
		type: "assistant", uuid: "a-cache", timestamp: at,
		message: {
			role: "assistant",
			usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 500, output_tokens: Number.NaN },
			content: [{ type: "text", text: "ok" }],
		},
	});
	assert.ok(usageEvents.some((e) => e.type === "usage"));
	assert.equal(t.contextTokens, 500);

	for (let i = 0; i < 300; i++) {
		t.apply({
			type: "assistant", uuid: `at-${i}`, timestamp: at,
			message: { role: "assistant", content: [{ type: "tool_use", id: `t_${i}`, name: "Read", input: {} }] },
		});
	}
	assert.equal(t.tools.size, 256);
	assert.equal(t.tools.has("t_0"), false, "oldest tool call evicted FIFO");
	assert.equal(t.tools.has("t_299"), true, "newest tool call retained");
});

test("cost, sidechains and slash-command plumbing", () => {
	const t = new Transcript();
	assert.deepEqual(t.apply({ type: "cost-state", totalCostUSD: 0.42 }), [{ type: "usage" }]);
	assert.equal(t.costUsd, 0.42);
	assert.deepEqual(t.apply({ type: "assistant", isSidechain: true, uuid: "s", timestamp: at, message: { role: "assistant", content: [{ type: "text", text: "subagent" }] } }), []);
	assert.deepEqual(t.apply({ type: "user", uuid: "c", timestamp: at, message: { role: "user", content: "<command-name>/clear</command-name>" } }), []);
	assert.deepEqual(t.apply({ type: "summary", summary: "x" }), []);
});

test("notifications about background tasks are not shown as user messages", () => {
	const t = new Transcript();
	const text = "<task-notification>\n<task-id>b1</task-id>\n</task-notification>";
	const entry = { type: "user", uuid: "n1", timestamp: at, message: { role: "user", content: text } };
	assert.deepEqual(t.apply({ ...entry, origin: { kind: "task-notification" }, promptSource: "system" }), []);
	assert.equal(t.messages.length, 0);
	// The same text typed by a person stays.
	t.apply({ ...entry, origin: { kind: "human" }, promptSource: "typed" });
	assert.equal(t.messages[0].text, text);
});

test("a user interrupt (Esc) is reported so the bridge can end the turn", () => {
	const t = new Transcript();
	const events = t.apply({ type: "user", uuid: "i1", timestamp: at, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } });
	assert.ok(events.some((e) => e.type === "interrupted"));
});

test("a plugin channel's namespaced source still unwraps", () => {
	// The source real Claude Code 2.1.311 writes for the plugin's channel.
	const { text, inputIds } = unwrapChannel('<channel source="plugin:toilet-pi:toilet-pi" input_id="in-9">\nhi\n</channel>');
	assert.equal(text, "hi");
	assert.deepEqual(inputIds, ["in-9"]);
});

// --- Tail -----------------------------------------------------------------------------------------------------

test("Tail yields only complete lines and resumes where it stopped", async () => {
	await withTempDir("tp-tail-", async (dir) => {
		const file = join(dir, "t.jsonl");
		const tail = new Tail(file);
		assert.deepEqual(await tail.read(), []);
		writeFileSync(file, '{"a":1}\n{"b":');
		assert.deepEqual(await tail.read(), [{ a: 1 }]);
		appendFileSync(file, '2}\nnot json\n{"c":3}\n');
		assert.deepEqual(await tail.read(), [{ b: 2 }, { c: 3 }]);
		writeFileSync(file, '{"d":4}\n'); // rewritten, shorter: start over
		assert.deepEqual(await tail.read(), [{ d: 4 }]);
		assert.equal(tail.resetCount, 1);
	});
});

test("Tail keeps a multibyte character that a read splits in half", async () => {
	await withTempDir("tp-utf8-", async (dir) => {
		const file = join(dir, "t.jsonl");
		const tail = new Tail(file);
		const line = Buffer.from('{"t":"héllo 🚽 done"}\n');
		const cut = line.indexOf(Buffer.from("🚽")) + 2; // inside the 4-byte emoji
		writeFileSync(file, line.subarray(0, cut));
		assert.deepEqual(await tail.read(), []);
		appendFileSync(file, line.subarray(cut));
		assert.deepEqual(await tail.read(), [{ t: "héllo 🚽 done" }]);
	});
});

test("Tail copies remainder bytes (no backing buffer leak), skips oversized lines, and detects atomic file replacement", async () => {
	await withTempDir("tp-tail-hard-", async (dir) => {
		const file = join(dir, "t.jsonl");
		let resets = 0;
		const tail = new Tail(file, { chunkBytes: 1024, maxLineBytes: 512, onReset: () => (resets += 1) });

		// Large initial valid lines + tiny trailing partial -> partial must NOT hold a large backing ArrayBuffer
		const lines = `${Array.from({ length: 10 }, (_, i) => JSON.stringify({ n: i, pad: "x".repeat(80) })).join("\n")}\n{"tail":`;
		writeFileSync(file, lines);
		const first = await tail.read();
		assert.equal(first.length, 10);
		assert.equal(tail.partial.toString("utf8"), '{"tail":');
		assert.ok(tail.partial.buffer.byteLength <= 8192, `partial backing buffer should not retain huge chunk (got ${tail.partial.buffer.byteLength})`);

		// Complete partial + append oversized line (>512 bytes) + valid line after it
		appendFileSync(file, `1}\n${JSON.stringify({ huge: "z".repeat(1200) })}\n{"after":true}\n`);
		const second = await tail.read();
		assert.deepEqual(second, [{ tail: 1 }, { after: true }]);

		// Atomic replacement via temp file + rename with LARGER size (different inode), using lines under maxLineBytes
		const tmpFile = join(dir, "t.jsonl.tmp");
		const replacedLines = Array.from({ length: 25 }, (_, i) => JSON.stringify({ replaced: i, pad: "y".repeat(100) })).join("\n") + "\n";
		writeFileSync(tmpFile, replacedLines);
		renameSync(tmpFile, file);
		const third = await tail.read();
		assert.equal(resets, 1);
		assert.equal(tail.resetCount, 1);
		assert.equal(third.length, 25);
		assert.equal(third[0].replaced, 0);
		assert.equal(third[24].replaced, 24);
	});
});

// --- Transcript path & session ID validation ------------------------------------------------------------------

test("transcripts are found where Claude Code keeps them and path traversal is rejected", async () => {
	assert.equal(projectSlug("/tmp/a b/proj"), "-tmp-a-b-proj");
	assert.equal(projectSlug("C:\\Users\\me\\sysadmin"), "C--Users-me-sysadmin");
	await withTempDir("tp-config-", async (config) => {
		// Not there yet: the path it will be created at under the project's folder.
		assert.equal(locateTranscript("abc", { configDir: config, projectDir: "/work/demo" }), join(config, "projects", "-work-demo", "abc.jsonl"));
		// Already there (here under another folder, as after a move): found by its name.
		mkdirSync(join(config, "projects", "-elsewhere"), { recursive: true });
		writeFileSync(join(config, "projects", "-elsewhere", "abc.jsonl"), "");
		assert.equal(locateTranscript("abc", { configDir: config, projectDir: "/work/demo" }), join(config, "projects", "-elsewhere", "abc.jsonl"));

		// Path traversal attempts must be rejected
		assert.equal(locateTranscript("../escape", { configDir: config, projectDir: "/work/demo" }), null);
		assert.equal(locateTranscript("a/b", { configDir: config, projectDir: "/work/demo" }), null);
		assert.equal(locateTranscript("a\\b", { configDir: config, projectDir: "/work/demo" }), null);
		assert.equal(locateTranscript("", { configDir: config, projectDir: "/work/demo" }), null);

		// validateTranscriptPath allows files inside projects and rejects files outside
		const validFile = join(config, "projects", "-elsewhere", "abc.jsonl");
		assert.equal(validateTranscriptPath(validFile, { configDir: config }), validFile);
		const outsideFile = join(config, "outside.jsonl");
		writeFileSync(outsideFile, "");
		assert.equal(validateTranscriptPath(outsideFile, { configDir: config }), null);
		assert.equal(validateTranscriptPath(join(config, "projects", "-elsewhere", "..", "..", "outside.jsonl"), { configDir: config }), null);

		// Symlink inside projects pointing outside must be rejected (when platform permits symlinks)
		const symPath = join(config, "projects", "-elsewhere", "link.jsonl");
		let createdSymlink = false;
		try {
			symlinkSync(outsideFile, symPath);
			createdSymlink = true;
		} catch {
			// Windows without developer mode / privileges may disallow file symlinks
		}
		if (createdSymlink) {
			assert.equal(validateTranscriptPath(symPath, { configDir: config }), null);
		}
	});
});

// --- IPC security, endpoints & process checks -----------------------------------------------------------------

test("session id validation rejects empty and traversal strings", () => {
	assert.equal(isValidSessionId("sess-1_abc"), true);
	assert.equal(isValidSessionId(""), false);
	assert.equal(isValidSessionId("../bad"), false);
	assert.equal(isValidSessionId("a/b"), false);
	assert.equal(isValidSessionId("a\\b"), false);
	assert.equal(isValidSessionId("has space"), false);
	assert.equal(isValidSessionId("a".repeat(65)), false);
	assert.throws(() => sessionEndpoint("../bad"), /Invalid session id/);
	assert.throws(() => sessionEndpoint(""), /Invalid session id/);
});

test("hook candidates: CLAUDE_PID first, then parent, ignores invalid pids and invalid session ids", async () => {
	await withTempDir("tp-run-", async (dir) => {
		process.env.TOILET_PI_CLAUDE_RUN_DIR = dir;
		try {
			assert.deepEqual(bridgeCandidates({ CLAUDE_PID: "4242" }, process.pid), [endpoint(4242), endpoint(process.pid)]);
			assert.deepEqual(bridgeCandidates({}, process.pid), [endpoint(process.pid)], "no endpoints up the tree yet");
			// Invalid startPid <= 1 and invalid sessionId are excluded
			assert.deepEqual(bridgeCandidates({}, 1, "../bad"), []);
			assert.deepEqual(bridgeCandidates({ CLAUDE_PID: "4242" }, 0, "valid-sess"), [endpoint(4242), sessionEndpoint("valid-sess")]);

			if (!WINDOWS) {
				// POSIX: A Claude Code without CLAUDE_PID that runs hooks through a shell: found by walking up.
				const parent = parentOf(process.pid);
				assert.ok(Number.isInteger(parent) && parent > 1, "parent pid resolves");
				writeFileSync(endpoint(parent), "");
				assert.deepEqual(bridgeCandidates({}, process.pid), [endpoint(process.pid), endpoint(parent)]);
			}
		} finally {
			delete process.env.TOILET_PI_CLAUDE_RUN_DIR;
		}
	});
});

test("Windows named pipes mix per-user IPC secret so pipe names are unpredictable across runDirs", { skip: !WINDOWS }, async () => {
	await withTempDir("tp-pipe-a-", async (dirA) => {
		await withTempDir("tp-pipe-b-", async (dirB) => {
			try {
				process.env.TOILET_PI_CLAUDE_RUN_DIR = dirA;
				const secretA = ipcSecret();
				const epA = endpoint(4242);
				const sessA = sessionEndpoint("sess-1");
				assert.match(secretA, /^[0-9a-f]{64}$/);
				assert.match(epA, /^\\\\\.\\pipe\\toilet-pi-claude-[0-9a-f]{16}-4242$/);
				assert.match(sessA, /^\\\\\.\\pipe\\toilet-pi-claude-[0-9a-f]{16}-s-sess-1$/);
				assert.equal(ipcSecret(), secretA, "secret persists across calls");

				process.env.TOILET_PI_CLAUDE_RUN_DIR = dirB;
				const secretB = ipcSecret();
				const epB = endpoint(4242);
				assert.notEqual(secretA, secretB);
				assert.notEqual(epA, epB, "different runDirs produce distinct pipe names");
			} finally {
				delete process.env.TOILET_PI_CLAUDE_RUN_DIR;
			}
		});
	});
});

test("isClaudeCommandLine and isWindowsClaudeProcess handle spaces, runtime flags, and reject eval scripts", () => {
	assert.equal(isClaudeCommandLine(["/usr/local/bin/claude", "--resume"]), true);
	assert.equal(isClaudeCommandLine(["/Users/My User/bin/claude"], "/Users/My User/bin/claude"), true);
	assert.equal(isClaudeCommandLine(["node", "--max-old-space-size=4096", "--require", "foo.js", "/opt/lib/@anthropic-ai/claude-code/cli.js"]), true);
	assert.equal(isClaudeCommandLine(["node", "--no-warnings", "/Users/My", "User/@anthropic-ai/claude-code/cli.js", "--resume"], "node", true), true);
	assert.equal(isClaudeCommandLine(["node", "-e", "console.log('@anthropic-ai/claude-code')"]), false);
	assert.equal(isClaudeCommandLine(["node", "--test", "test/claude-code.test.js"]), false);

	assert.equal(isWindowsClaudeProcess("claude.exe", '"C:\\Program Files\\Claude\\claude.exe" --resume'), true);
	assert.equal(isWindowsClaudeProcess("node.exe", '"C:\\Program Files\\nodejs\\node.exe" --max-old-space-size=4096 "C:\\Users\\me\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"'), true);
	assert.equal(isWindowsClaudeProcess("node.exe", '"C:\\Users\\me\\scoop\\shims\\node.exe" "C:\\repo\\.claude-plugin\\start.js"'), false);
	assert.equal(isWindowsClaudeProcess("pwsh.exe", '"C:\\Program Files\\PowerShell\\7\\pwsh.exe"'), false);
});

test("terminate only targets a process that is Claude Code (POSIX process inspection)", { skip: WINDOWS }, async () => {
	assert.equal(isClaudeCode(process.pid), false, "a plain node process is not Claude Code");
	await withTempDir("tp-claude-", async (dir) => {
		const claude = join(dir, "claude");
		symlinkSync(process.execPath, claude);
		const child = spawn(claude, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
		try {
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.equal(isClaudeCode(child.pid), true, "an executable named claude is");
		} finally {
			child.kill();
		}
		assert.equal(isClaudeCode(2 ** 22 + 12345), false, "a missing process is not");
	});
});

// --- hook.js & IPC authentication -----------------------------------------------------------------------------

test("hook.js reaches the bridge through CLAUDE_PID alone, authenticates with _auth, and prints its answer", async () => {
	await withTempDir("tp-hook-", async (dir) => {
		const fakeClaude = 4_000_000 + (process.pid % 1000); // no such process: only CLAUDE_PID links the two
		const env = { ...process.env, TOILET_PI_CLAUDE_RUN_DIR: dir, CLAUDE_PID: String(fakeClaude) };
		process.env.TOILET_PI_CLAUDE_RUN_DIR = dir;
		const secret = ipcSecret();
		const path = endpoint(fakeClaude);
		delete process.env.TOILET_PI_CLAUDE_RUN_DIR;
		let received;
		const server = createServer((socket) => {
			socket.setEncoding("utf8");
			socket.once("data", (line) => {
				received = JSON.parse(line);
				assert.equal(verifyIpcAuth(received._auth, secret), true);
				socket.end(`${JSON.stringify({ _auth: secret, output: { continue: false } })}\n`);
			});
		});
		await new Promise((resolve) => server.listen(path, resolve));
		try {
			const hook = spawn(process.execPath, [fileURLToPath(new URL("../.claude-plugin/hook.js", import.meta.url))], { env });
			let out = "";
			hook.stdout.on("data", (d) => (out += d));
			hook.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash" }));
			await new Promise((resolve) => hook.on("close", resolve));
			assert.equal(received?.tool_name, "Bash");
			assert.deepEqual(JSON.parse(out), { continue: false });
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

test("hook.js ignores unauthenticated server replies and does not print spoofed output", async () => {
	await withTempDir("tp-hook-unauth-", async (dir) => {
		const fakeClaude = 4_010_000 + (process.pid % 1000);
		const env = { ...process.env, TOILET_PI_CLAUDE_RUN_DIR: dir, CLAUDE_PID: String(fakeClaude) };
		process.env.TOILET_PI_CLAUDE_RUN_DIR = dir;
		ipcSecret();
		const path = endpoint(fakeClaude);
		delete process.env.TOILET_PI_CLAUDE_RUN_DIR;
		const server = createServer((socket) => {
			socket.setEncoding("utf8");
			socket.once("data", () => {
				// Reply with wrong _auth token
				socket.end(`${JSON.stringify({ _auth: "0".repeat(64), output: { continue: false } })}\n`);
			});
		});
		await new Promise((resolve) => server.listen(path, resolve));
		try {
			const hook = spawn(process.execPath, [fileURLToPath(new URL("../.claude-plugin/hook.js", import.meta.url))], { env });
			let out = "";
			hook.stdout.on("data", (d) => (out += d));
			hook.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s1", tool_name: "Bash" }));
			await new Promise((resolve) => hook.on("close", resolve));
			assert.equal(out.trim(), "", "spoofed reply without valid _auth must not be printed");
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

test("hook.js reaches the bridge through the session endpoint when CLAUDE_PID points elsewhere (a node shim)", async () => {
	await withTempDir("tp-shim-", async (dir) => {
		const env = { ...process.env, TOILET_PI_CLAUDE_RUN_DIR: dir, CLAUDE_PID: "4199999" };
		process.env.TOILET_PI_CLAUDE_RUN_DIR = dir;
		const secret = ipcSecret();
		const path = sessionEndpoint("sess-1");
		assert.ok(bridgeCandidates(env, process.pid, "sess-1").includes(path));
		delete process.env.TOILET_PI_CLAUDE_RUN_DIR;
		let received;
		const server = createServer((socket) => {
			socket.setEncoding("utf8");
			socket.once("data", (line) => {
				received = JSON.parse(line);
				socket.end(`${JSON.stringify({ _auth: secret })}\n`);
			});
		});
		await new Promise((resolve) => server.listen(path, resolve));
		try {
			const hook = spawn(process.execPath, [fileURLToPath(new URL("../.claude-plugin/hook.js", import.meta.url))], { env });
			hook.stdin.end(JSON.stringify({ hook_event_name: "Stop", session_id: "sess-1" }));
			await new Promise((resolve) => hook.on("close", resolve));
			assert.equal(received?.hook_event_name, "Stop");
			assert.equal(verifyIpcAuth(received?._auth, secret), true);
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});
});

test("a hook that finds no bridge says so in TOILET_PI_CLAUDE_LOG", async () => {
	await withTempDir("tp-nolog-", async (dir) => {
		const logFile = join(dir, "bridge.log");
		const env = { ...process.env, TOILET_PI_CLAUDE_RUN_DIR: dir, CLAUDE_PID: "4199998", TOILET_PI_CLAUDE_LOG: logFile };
		const hook = spawn(process.execPath, [fileURLToPath(new URL("../.claude-plugin/hook.js", import.meta.url))], { env });
		hook.stdin.end(JSON.stringify({ hook_event_name: "PreToolUse", session_id: "nobody" }));
		await new Promise((resolve) => hook.on("close", resolve));
		assert.match(readFileSync(logFile, "utf8"), /PreToolUse: no bridge answered \(CLAUDE_PID=4199998, .*session=nobody; tried /);
	});
});

// --- Bridge unit tests ----------------------------------------------------------------------------------------

test("Bridge rejects unauthenticated IPC requests and accepts authenticated ones", async () => {
	await withTempDir("tp-bridge-auth-", async (dir) => {
		const prevRunDir = process.env.TOILET_PI_CLAUDE_RUN_DIR;
		const prevSession = process.env.CLAUDE_CODE_SESSION_ID;
		const prevUrl = process.env.TOILET_PI_CLAUDE_CONNECT_URL;
		process.env.TOILET_PI_CLAUDE_RUN_DIR = dir;
		delete process.env.CLAUDE_CODE_SESSION_ID;
		process.env.TOILET_PI_CLAUDE_CONNECT_URL = "ws://127.0.0.1:9/ws?token=secret-tok";
		const mcp = makeMockMcp();
		const ws = makeMockSocket();
		const bridge = new Bridge({ mcp, createSocket: () => ws, exitOnStop: false });
		try {
			await bridge.start();
			const ep = endpoint(process.ppid);
			const secret = ipcSecret();

			// 1. Unauthenticated request is rejected (socket closed without JSON reply)
			const unauthReply = await new Promise((resolve) => {
				const s = connect(ep);
				let buf = "";
				s.setEncoding("utf8");
				s.on("connect", () => s.write(`${JSON.stringify({ hook_event_name: "SessionStart", session_id: "unauth-sess" })}\n`));
				s.on("data", (d) => (buf += d));
				s.on("close", () => resolve(buf));
				s.on("error", () => resolve(buf));
			});
			assert.equal(unauthReply, "", "unauthenticated IPC request must receive no response");

			// 2. Authenticated request succeeds and echoes _auth
			const authReply = await new Promise((resolve, reject) => {
				const s = connect(ep);
				let buf = "";
				s.setEncoding("utf8");
				s.on("connect", () => s.write(`${JSON.stringify({ _auth: secret, hook_event_name: "SessionStart", session_id: "auth-sess" })}\n`));
				s.on("data", (d) => (buf += d));
				s.on("close", () => resolve(JSON.parse(buf.trim())));
				s.on("error", reject);
			});
			assert.equal(verifyIpcAuth(authReply._auth, secret), true);
		} finally {
			await bridge.stop();
			if (prevRunDir === undefined) delete process.env.TOILET_PI_CLAUDE_RUN_DIR; else process.env.TOILET_PI_CLAUDE_RUN_DIR = prevRunDir;
			if (prevSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = prevSession;
			if (prevUrl === undefined) delete process.env.TOILET_PI_CLAUDE_CONNECT_URL; else process.env.TOILET_PI_CLAUDE_CONNECT_URL = prevUrl;
		}
	});
});

test("Bridge idle_prompt clears abortRequested, SessionEnd cleans up, and malformed connect URL is safe", async () => {
	await withTempDir("tp-bridge-state-", async (dir) => {
		const prevRunDir = process.env.TOILET_PI_CLAUDE_RUN_DIR;
		const prevSession = process.env.CLAUDE_CODE_SESSION_ID;
		const prevUrl = process.env.TOILET_PI_CLAUDE_CONNECT_URL;
		const prevConfig = process.env.CLAUDE_CONFIG_DIR;
		process.env.TOILET_PI_CLAUDE_RUN_DIR = dir;
		process.env.CLAUDE_CONFIG_DIR = dir;
		delete process.env.CLAUDE_CODE_SESSION_ID;
		// Intentionally malformed connect URL (must NOT throw unhandled rejection)
		process.env.TOILET_PI_CLAUDE_CONNECT_URL = "not-a-valid-url-with-token=supersecret123";

		const mcp = makeMockMcp();
		let socketCreated = 0;
		const bridge = new Bridge({ mcp, createSocket: () => { socketCreated += 1; return makeMockSocket(); }, exitOnStop: false });
		try {
			await bridge.start();
			const projDir = join(dir, "projects", "-demo");
			mkdirSync(projDir, { recursive: true });
			const tp = join(projDir, "sess-idle.jsonl");
			writeFileSync(tp, "");

			await bridge.onHook({ hook_event_name: "SessionStart", session_id: "sess-idle", transcript_path: tp });
			assert.equal(socketCreated, 0, "malformed connect URL was safely caught without creating socket");

			// Session endpoint is listening
			const sessEp = sessionEndpoint("sess-idle");
			const canConnectBefore = await new Promise((resolve) => {
				const s = connect(sessEp);
				s.on("connect", () => { s.destroy(); resolve(true); });
				s.on("error", () => resolve(false));
			});
			assert.equal(canConnectBefore, true, "sessionEndpoint is active after bind");

			// Start busy, request abort via WS? Let's test idle_prompt clearing abort via hook + SessionEnd
			// First, start a turn and trigger abort with a real mock socket
			process.env.TOILET_PI_CLAUDE_CONNECT_URL = "ws://127.0.0.1:9/ws?token=abc";
			const ws = makeMockSocket();
			const bridge2 = new Bridge({ mcp: makeMockMcp(), createSocket: () => ws, exitOnStop: false });
			try {
				await bridge2.onHook({ hook_event_name: "SessionStart", session_id: "sess-abort", transcript_path: tp });
				ws.emit("open");
				// An abort between sending a channel prompt and its delivery applies to that turn.
				ws.emit("message", JSON.stringify({ type: "input", inputId: "pending-1", text: "hello" }));
				ws.emit("message", JSON.stringify({ type: "control_command", requestId: "abort-1", sessionGuid: "sess-abort", operation: "abort" }));
				await bridge2.onHook({ hook_event_name: "UserPromptSubmit", session_id: "sess-abort",
					prompt: '<channel source="toilet-pi" input_id="pending-1">hello</channel>' });
				const stopped = await bridge2.onHook({ hook_event_name: "PreToolUse", session_id: "sess-abort", tool_name: "Bash" });
				assert.equal(stopped?.continue, false);
				assert(ws.sent.some(m => m.event?.input?.inputId === "pending-1" && m.event.input.state === "aborted"));
				await bridge2.onHook({ hook_event_name: "PreToolUse", session_id: "sess-abort", tool_name: "Bash" });
				ws.emit("message", JSON.stringify({ type: "control_command", requestId: "abort-1", sessionGuid: "sess-abort", operation: "abort" }));
				await new Promise((r) => setTimeout(r, 20));
				// Notification(idle_prompt) must clear #abortRequested
				await bridge2.onHook({ hook_event_name: "Notification", session_id: "sess-abort", notification_type: "idle_prompt" });
				const nextPre = await bridge2.onHook({ hook_event_name: "PreToolUse", session_id: "sess-abort", tool_name: "Bash" });
				assert.equal(nextPre, null, "idle_prompt cleared abortRequested so next PreToolUse is not aborted");
			} finally {
				await bridge2.stop();
			}

			// SessionEnd must unlisten sessionEndpoint
			await bridge.onHook({ hook_event_name: "SessionEnd", session_id: "sess-idle" });
			await new Promise((r) => setTimeout(r, 50));
			const canConnectAfter = await new Promise((resolve) => {
				const s = connect(sessEp);
				s.on("connect", () => { s.destroy(); resolve(true); });
				s.on("error", () => resolve(false));
			});
			assert.equal(canConnectAfter, false, "SessionEnd unlistens sessionEndpoint");
		} finally {
			await bridge.stop();
			if (prevRunDir === undefined) delete process.env.TOILET_PI_CLAUDE_RUN_DIR; else process.env.TOILET_PI_CLAUDE_RUN_DIR = prevRunDir;
			if (prevSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = prevSession;
			if (prevUrl === undefined) delete process.env.TOILET_PI_CLAUDE_CONNECT_URL; else process.env.TOILET_PI_CLAUDE_CONNECT_URL = prevUrl;
			if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prevConfig;
		}
	});
});

test("a session is named by /rename, else by the title Claude Code generates", async () => {
	await withTempDir("tp-bridge-title-", async (dir) => {
		const overrides = { TOILET_PI_CLAUDE_RUN_DIR: dir, CLAUDE_CONFIG_DIR: dir, TOILET_PI_CLAUDE_CONNECT_URL: "ws://127.0.0.1:9/ws?token=abc", CLAUDE_CODE_SESSION_ID: undefined, TOILET_PI_SESSION_NAME: undefined };
		const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
		const setEnv = (values) => { for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
		setEnv(overrides);
		const sockets = [];
		const bridge = new Bridge({ mcp: makeMockMcp(), createSocket: () => { sockets.push(makeMockSocket()); return sockets.at(-1); }, exitOnStop: false });
		try {
			const projDir = join(dir, "projects", "-demo");
			mkdirSync(projDir, { recursive: true });
			const line = (entry) => `${JSON.stringify(entry)}\n`;
			const generated = (aiTitle) => line({ type: "ai-title", aiTitle });
			const start = async (id, content) => {
				const file = join(projDir, `${id}.jsonl`);
				writeFileSync(file, content);
				await bridge.onHook({ hook_event_name: "SessionStart", session_id: id, transcript_path: file });
				return file;
			};
			const names = () => sockets[0].sent.flatMap((m) => (m.event?.type === "session_name" ? [m.event.sessionName] : []));
			const file = await start("sess-title", generated("Generated"));
			const hello = () => { sockets.at(-1).emit("open"); return sockets.at(-1).sent.find((m) => m.type === "hello"); };
			assert.equal(hello().sessionName, "Generated");
			appendFileSync(file, generated("Generated") + generated("Better") + line({ type: "custom-title", customTitle: "Mine" }) + generated("Ignored"));
			for (let i = 0; i < 100 && !names().includes("Mine"); i++) await new Promise((r) => setTimeout(r, 20));
			assert.deepEqual(names(), ["Better", "Mine"]);
			// The next session starts without the old title, and a generated one counts again.
			await start("sess-next", generated("Next"));
			for (let i = 0; i < 100 && sockets.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
			assert.equal(sockets.length, 2);
			assert.equal(hello().sessionName, "Next");
		} finally {
			await bridge.stop();
			setEnv(previous);
		}
	});
});

test("earlier messages than the hello's are paged, and a limited transcript is not called complete", async () => {
	for (const count of [650, 5200]) await withTempDir("tp-bridge-earlier-", async (dir) => {
		const overrides = { TOILET_PI_CLAUDE_RUN_DIR: dir, CLAUDE_CONFIG_DIR: dir, TOILET_PI_CLAUDE_CONNECT_URL: "ws://127.0.0.1:9/ws?token=abc", CLAUDE_CODE_SESSION_ID: undefined };
		const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
		const setEnv = (values) => { for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
		setEnv(overrides);
		const ws = makeMockSocket();
		const bridge = new Bridge({ mcp: makeMockMcp(), createSocket: () => ws, exitOnStop: false });
		try {
			const projDir = join(dir, "projects", "-demo");
			mkdirSync(projDir, { recursive: true });
			const file = join(projDir, "sess-long.jsonl");
			writeFileSync(file, Array.from({ length: count }, (_, i) => `${JSON.stringify({ type: "user", uuid: `u${i}`, timestamp: new Date(i).toISOString(), message: { role: "user", content: `text ${i}` } })}\n`).join(""));
			await bridge.onHook({ hook_event_name: "SessionStart", session_id: "sess-long", transcript_path: file });
			ws.emit("open");
			const hello = ws.sent.find((m) => m.type === "hello");
			assert.equal(hello.historyPartial, true);
			assert.ok(hello.capabilities.includes("history_before_v1"));
			let held = hello.history;
			let page;
			do {
				const requestId = `r-${held.length}`;
				ws.emit("message", JSON.stringify({ type: "control_command", requestId, sessionGuid: "sess-long", operation: "history", before: held[0].entryId, last: 1000 }));
				for (let i = 0; i < 100 && !ws.sent.some((m) => m.requestId === requestId); i++) await new Promise((r) => setTimeout(r, 10));
				page = ws.sent.find((m) => m.requestId === requestId).data.history;
				held = [...page.messages, ...held];
			} while (page.hasMore);
			const kept = Math.min(count, 5000);
			assert.deepEqual(held.map((m) => m.text), Array.from({ length: kept }, (_, i) => `text ${count - kept + i}`));
			assert.equal(page.complete, count === kept);
		} finally {
			await bridge.stop();
			setEnv(previous);
		}
	});
});

test("Bridge permission prompts: parallel same-tool PostToolUse, multi-prompt bare yes, TOCTOU, dynamic fence, inputId validation", async () => {
	await withTempDir("tp-bridge-perm-", async (dir) => {
		const prevRunDir = process.env.TOILET_PI_CLAUDE_RUN_DIR;
		const prevUrl = process.env.TOILET_PI_CLAUDE_CONNECT_URL;
		process.env.TOILET_PI_CLAUDE_RUN_DIR = dir;
		process.env.TOILET_PI_CLAUDE_CONNECT_URL = "ws://127.0.0.1:9/ws?token=abc";
		const mcp = makeMockMcp();
		const ws = makeMockSocket();
		const bridge = new Bridge({ mcp, createSocket: () => ws, exitOnStop: false });
		try {
			await bridge.onHook({ hook_event_name: "SessionStart", session_id: "sess-perm" });
			ws.emit("open");

			// 1. Dynamic backtick fence when input_preview contains triple backticks
			mcp.onNotification("notifications/claude/channel/permission_request", {
				request_id: "abcde",
				tool_name: "Bash",
				description: "Run script",
				input_preview: '{"command":"echo ```hi```"}',
			});
			const permMsg = ws.sent.filter((m) => m.type === "session_event" && m.event?.type === "message").at(-1)?.event?.message;
			assert.ok(permMsg.text.includes("````"), "uses 4-backtick fence when preview contains ```");

			// 2. Parallel same-tool PostToolUse with DIFFERENT tool_input must NOT drop awaiting permission prompt
			await bridge.onHook({ hook_event_name: "PreToolUse", session_id: "sess-perm", tool_name: "Bash", tool_input: { command: "ls" } });
			await bridge.onHook({ hook_event_name: "PreToolUse", session_id: "sess-perm", tool_name: "Bash", tool_input: { command: "echo ```hi```" } });
			await bridge.onHook({ hook_event_name: "PostToolUse", session_id: "sess-perm", tool_name: "Bash", tool_input: { command: "ls" } });

			// Add a second open permission prompt
			mcp.onNotification("notifications/claude/channel/permission_request", {
				request_id: "fghij",
				tool_name: "Bash",
				description: "Second bash",
				input_preview: '{"command":"rm -rf tmp"}',
			});

			// 3. Bare "yes" when permissions.size > 1 must NOT forward "yes" to Claude, and must list open IDs
			ws.emit("message", JSON.stringify({ type: "input", inputId: "inp-bare-multi", text: "yes" }));
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(mcp.sent.some((m) => m.method === "notifications/claude/channel" && m.params.content === "yes"), false);
			const multiNotice = ws.sent.filter((m) => m.type === "session_event" && m.event?.type === "message" && m.event.message.role === "assistant").at(-1)?.event?.message;
			assert.ok(multiNotice.text.includes("abcde") && multiNotice.text.includes("fghij"), "lists open request IDs");

			// 4. Answer abcde explicitly, then immediately send bare "yes" for fghij -> TOCTOU protection asks for explicit ID
			ws.emit("message", JSON.stringify({ type: "input", inputId: "inp-explicit-1", text: "yes abcde" }));
			await new Promise((r) => setTimeout(r, 20));
			assert.ok(mcp.sent.some((m) => m.method === "notifications/claude/channel/permission" && m.params.request_id === "abcde" && m.params.behavior === "allow"));

			ws.emit("message", JSON.stringify({ type: "input", inputId: "inp-bare-toctou", text: "yes" }));
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(mcp.sent.some((m) => m.method === "notifications/claude/channel/permission" && m.params.request_id === "fghij"), false, "TOCTOU blocks bare yes right after previous close");
			assert.equal(mcp.sent.some((m) => m.method === "notifications/claude/channel" && m.params.content === "yes"), false);

			// Explicit yes fghij succeeds
			ws.emit("message", JSON.stringify({ type: "input", inputId: "inp-explicit-2", text: "yes fghij" }));
			await new Promise((r) => setTimeout(r, 20));
			assert.ok(mcp.sent.some((m) => m.method === "notifications/claude/channel/permission" && m.params.request_id === "fghij" && m.params.behavior === "allow"));

			// 5. control_command send rejects missing/empty inputId
			ws.emit("message", JSON.stringify({ type: "control_command", requestId: "req-bad-id", sessionGuid: "sess-perm", operation: "send", inputId: "", text: "hi" }));
			await new Promise((r) => setTimeout(r, 20));
			const badResp = ws.sent.find((m) => m.type === "control_response" && m.requestId === "req-bad-id");
			assert.equal(badResp?.success, false);
			assert.equal(badResp?.error?.code, "invalid_request");
		} finally {
			await bridge.stop();
			if (prevRunDir === undefined) delete process.env.TOILET_PI_CLAUDE_RUN_DIR; else process.env.TOILET_PI_CLAUDE_RUN_DIR = prevRunDir;
			if (prevUrl === undefined) delete process.env.TOILET_PI_CLAUDE_CONNECT_URL; else process.env.TOILET_PI_CLAUDE_CONNECT_URL = prevUrl;
		}
	});
});

// --- StdioMcp tests -------------------------------------------------------------------------------------------

test("StdioMcp queues notifications until onNotification is attached and handles stdout EPIPE", () => {
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const mcp = new StdioMcp({ stdin, stdout });
	let closed = false;
	mcp.onClose = () => (closed = true);

	// Notification arrives BEFORE Bridge attaches onNotification
	stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/claude/channel/permission_request", params: { request_id: "abcde" } })}\n`);
	const received = [];
	mcp.onNotification = (method, params) => received.push({ method, params });
	assert.deepEqual(received, [{ method: "notifications/claude/channel/permission_request", params: { request_id: "abcde" } }]);

	// EPIPE on stdout triggers onClose cleanly without uncaught exception
	const epipe = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
	stdout.emit("error", epipe);
	assert.equal(closed, true);
});

// --- start.js lock & env sanitization tests -------------------------------------------------------------------

test("start.js wanted() pins exact ws version, rejects wildcards, and sanitizedChildEnv strips secrets", async () => {
	assert.ok(NPM_INSTALL_ARGS.includes("--ignore-scripts"), "npm install includes --ignore-scripts");
	const pinned = wanted();
	assert.match(pinned.ws, /^\d+\.\d+\.\d+/);
	assert.equal(pinned.ws.startsWith("^") || pinned.ws.startsWith("~"), false);

	await withTempDir("tp-pkg-", async (dir) => {
		const badWildcard = join(dir, "bad-wildcard.json");
		writeFileSync(badWildcard, JSON.stringify({ dependencies: { ws: "*" } }));
		assert.throws(() => wanted(badWildcard), /refusing non-pinned/);

		const badMissing = join(dir, "bad-missing.json");
		writeFileSync(badMissing, JSON.stringify({ dependencies: {} }));
		assert.throws(() => wanted(badMissing), /missing ws/);
	});

	const clean = sanitizedChildEnv({
		PATH: "/usr/bin",
		TOILET_PI_CLAUDE_CONNECT_URL: "wss://x/ws?token=1",
		TOILET_PI_SERVER_URL: "wss://y/ws?token=2",
		TOILET_PI_ADMIN_TOKEN: "admin-secret",
		TOILET_PI_ORCHESTRATOR_TOKEN: "orch-secret",
	});
	assert.equal(clean.PATH, "/usr/bin");
	assert.equal(clean.TOILET_PI_CLAUDE_CONNECT_URL, undefined);
	assert.equal(clean.TOILET_PI_SERVER_URL, undefined);
	assert.equal(clean.TOILET_PI_ADMIN_TOKEN, undefined);
	assert.equal(clean.TOILET_PI_ORCHESTRATOR_TOKEN, undefined);
});

test("start.js installInto: atomic writes, stale lock takeover, wait timeout, non-EEXIST rethrow, and owner token protection", async () => {
	await withTempDir("tp-install-", async (dir) => {
		// 1. Stale lock takeover + atomic package.json / installed.json writes
		const dataDir = join(dir, "data");
		const lockDir = join(dataDir, "install.lock");
		mkdirSync(lockDir, { recursive: true });
		const oldTime = new Date(Date.now() - 60_000);
		utimesSync(lockDir, oldTime, oldTime);

		let npmCalledWith = null;
		await installInto(dataDir, {
			lockStaleMs: 1000,
			lockWaitTimeoutMs: 5000,
			pollIntervalMs: 20,
			checkResolvable: () => true,
			runNpm: async (args) => {
				npmCalledWith = args;
			},
		});
		assert.deepEqual(npmCalledWith, NPM_INSTALL_ARGS);
		assert.equal(existsSync(lockDir), false, "owned lock removed after install");
		const pkg = JSON.parse(readFileSync(join(dataDir, "package.json"), "utf8"));
		assert.equal(pkg.dependencies.ws, wanted().ws);
		assert.equal(readFileSync(join(dataDir, "installed.json"), "utf8"), JSON.stringify(wanted()));

		// 2. Fresh lock held by another process -> hits wait timeout
		const dataDir2 = join(dir, "data2");
		mkdirSync(join(dataDir2, "install.lock"), { recursive: true });
		await assert.rejects(
			() => installInto(dataDir2, { lockStaleMs: 60_000, lockWaitTimeoutMs: 120, pollIntervalMs: 20, checkResolvable: () => false }),
			/timed out waiting for install lock/,
		);

		// 3. Non-EEXIST error (parent is a file, not a directory) rethrows immediately without waiting
		const notADir = join(dir, "file-not-dir");
		writeFileSync(notADir, "nope");
		const started = Date.now();
		await assert.rejects(
			() => installInto(notADir, { lockWaitTimeoutMs: 5000, pollIntervalMs: 50, checkResolvable: () => false }),
		);
		assert.ok(Date.now() - started < 1000, "non-EEXIST error fails immediately");

		// 4. Owner token protection: if lock is replaced by another owner mid-install, finally does NOT delete new owner's lock
		const dataDir3 = join(dir, "data3");
		await installInto(dataDir3, {
			checkResolvable: () => false,
			runNpm: async () => {
				// Simulate another process taking over the lock and writing its own owner token
				writeFileSync(join(dataDir3, "install.lock", "owner"), "other-owner-token");
			},
		});
		assert.equal(existsSync(join(dataDir3, "install.lock")), true, "must not delete lock owned by another process");
		assert.equal(readFileSync(join(dataDir3, "install.lock", "owner"), "utf8"), "other-owner-token");
	});
});
