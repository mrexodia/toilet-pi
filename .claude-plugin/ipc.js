/**
 * How a hook finds its session's bridge. Claude Code starts the bridge (an MCP server) and every hook as its own
 * children, so the bridge listens on an endpoint named after its parent's pid (the `claude` process), and a hook
 * looks for the endpoint of the Claude process it belongs to: `CLAUDE_PID`, which Claude Code gives every hook.
 * The bridge also listens on an endpoint named after the session it is bound to, which a hook knows from its input:
 * that one still works when something (a `node` shim such as Scoop's or Volta's) sits between Claude and the bridge.
 * Two Claude sessions in the same folder never cross.
 *
 * Endpoints are Unix sockets on macOS and Linux and named pipes on Windows.
 */

import { execFile, execFileSync } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const WINDOWS = process.platform === "win32";
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SECRET_HEX_RE = /^[0-9a-f]{64}$/i;

const SENSITIVE_ENV_KEYS = [
	"TOILET_PI_CLAUDE_CONNECT_URL",
	"TOILET_PI_SERVER_URL",
	"TOILET_PI_ADMIN_TOKEN",
	"TOILET_PI_ORCHESTRATOR_TOKEN",
];

/** Copy `baseEnv` without Toilet-Pi secrets before spawning auxiliary tools (npm, ps, PowerShell). */
export function sanitizedChildEnv(baseEnv = process.env) {
	const env = { ...baseEnv };
	for (const key of SENSITIVE_ENV_KEYS) delete env[key];
	return env;
}

/** Whether `sessionId` is a safe session identifier (1–64 ASCII letters, digits, `_` or `-`). */
export function isValidSessionId(sessionId) {
	return typeof sessionId === "string" && SESSION_ID_RE.test(sessionId);
}

export function runDir() {
	return process.env.TOILET_PI_CLAUDE_RUN_DIR || join(homedir(), ".claude", "toilet-pi", "run");
}

/**
 * Ensure `runDir()` exists, is a real directory (never a symlink), and on POSIX is owned by the current user with
 * `0o700` permissions.
 */
export function ensureRunDir() {
	const dir = runDir();
	let st;
	try {
		st = lstatSync(dir);
	} catch (error) {
		if (error?.code !== "ENOENT") throw error;
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		st = lstatSync(dir);
	}
	if (st.isSymbolicLink() || !st.isDirectory()) {
		throw new Error(`IPC run directory is not a regular directory: ${dir}`);
	}
	if (!WINDOWS) {
		if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
			throw new Error(`IPC run directory is not owned by the current user: ${dir}`);
		}
		chmodSync(dir, 0o700);
	}
	return dir;
}

function readSecretFile(secretPath) {
	let st;
	try {
		st = lstatSync(secretPath);
	} catch (error) {
		if (error?.code === "ENOENT") return null;
		throw error;
	}
	if (st.isSymbolicLink() || !st.isFile()) {
		throw new Error(`IPC secret path is not a regular file: ${secretPath}`);
	}
	const fd = openSync(secretPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const fst = fstatSync(fd);
		if (!fst.isFile()) throw new Error(`IPC secret is not a regular file: ${secretPath}`);
		if (!WINDOWS && typeof process.getuid === "function" && fst.uid !== process.getuid()) {
			throw new Error(`IPC secret is not owned by the current user: ${secretPath}`);
		}
		const buf = Buffer.alloc(256);
		const n = readSync(fd, buf, 0, buf.length, 0);
		const secret = buf.subarray(0, n).toString("utf8").trim();
		if (!SECRET_HEX_RE.test(secret)) {
			throw new Error(`IPC secret file is malformed: ${secretPath}`);
		}
		return secret;
	} finally {
		closeSync(fd);
	}
}

/**
 * Per-user 32-byte hex secret stored atomically (`mode: 0o600`) inside `runDir()`. Shared between `bridge.js` and
 * `hook.js` to authenticate every local IPC message and derive unpredictable Windows named-pipe names.
 */
export function ipcSecret() {
	const dir = ensureRunDir();
	const secretPath = join(dir, "ipc.secret");
	const existing = readSecretFile(secretPath);
	if (existing !== null) return existing;
	const fresh = randomBytes(32).toString("hex");
	try {
		const fd = openSync(secretPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
		try {
			writeSync(fd, fresh, undefined, "utf8");
		} finally {
			closeSync(fd);
		}
		if (!WINDOWS) chmodSync(secretPath, 0o600);
		return fresh;
	} catch (error) {
		if (error?.code === "EEXIST") {
			const raced = readSecretFile(secretPath);
			if (raced !== null) return raced;
		}
		throw error;
	}
}

/** Constant-time verification of a received IPC auth token against the per-user secret. */
export function verifyIpcAuth(received, expected = ipcSecret()) {
	if (typeof received !== "string" || typeof expected !== "string") return false;
	const a = Buffer.from(received, "utf8");
	const b = Buffer.from(expected, "utf8");
	if (a.length === 0 || a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

function pipeTag() {
	return createHmac("sha256", ipcSecret()).update("toilet-pi-pipe-v1").digest("hex").slice(0, 16);
}

/** Where the bridge of the Claude Code process `claudePid` listens. */
export function endpoint(claudePid) {
	if (WINDOWS) return `\\\\.\\pipe\\toilet-pi-claude-${pipeTag()}-${claudePid}`;
	return join(runDir(), `${claudePid}.sock`);
}

/** Where the bridge bound to Claude Code session `sessionId` also listens. */
export function sessionEndpoint(sessionId) {
	if (!isValidSessionId(sessionId)) throw new Error("Invalid session id");
	if (WINDOWS) return `\\\\.\\pipe\\toilet-pi-claude-${pipeTag()}-s-${sessionId}`;
	return join(runDir(), `s-${sessionId}.sock`);
}

/** Endpoints are files only on POSIX: there a stale one is removed before listening. */
export const endpointIsFile = !WINDOWS;

/** The parent of `pid`, or null. Linux reads /proc; macOS and the BSDs ask `ps`. Not available on Windows. */
export function parentOf(pid) {
	if (!Number.isInteger(pid) || pid <= 1) return null;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		// The command name is parenthesized and may itself contain spaces or parentheses.
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		const parent = Number(fields[1]);
		return Number.isInteger(parent) && parent > 1 ? parent : null;
	} catch {
		// no procfs
	}
	if (WINDOWS) return null;
	try {
		const parent = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, env: sanitizedChildEnv() }).trim());
		return Number.isInteger(parent) && parent > 1 ? parent : null;
	} catch {
		return null;
	}
}

/**
 * The endpoints a hook should try, best first: the one for `CLAUDE_PID`, then the one for the hook's own parent
 * (Claude Code itself for an exec-form hook), then the session endpoint, then, on POSIX, any that exist for its
 * further ancestors, which covers a hook run through a shell by a Claude Code without `CLAUDE_PID`.
 */
export function bridgeCandidates(env = process.env, startPid = process.ppid, sessionId = undefined, maxDepth = 8) {
	const out = [];
	const addPath = (path) => {
		if (!out.includes(path)) out.push(path);
	};
	const add = (pid) => addPath(endpoint(pid));
	const claudePid = Number(env.CLAUDE_PID);
	if (Number.isInteger(claudePid) && claudePid > 1) add(claudePid);
	if (Number.isInteger(startPid) && startPid > 1) add(startPid);
	if (isValidSessionId(sessionId)) addPath(sessionEndpoint(sessionId));
	if (WINDOWS || !Number.isInteger(startPid) || startPid <= 1) return out;
	let pid = parentOf(startPid);
	for (let depth = 1; pid && depth < maxDepth; depth++) {
		if (existsSync(endpoint(pid))) add(pid);
		pid = parentOf(pid);
	}
	return out;
}

const CLAUDE_BIN_RE = /(^|[\\/])claude(\.exe)?$/i;
const CLAUDE_SCRIPT_RE = /(^|[\\/])claude(\.exe|\.js|\.mjs|\.cjs)?$/i;
const CLAUDE_PKG_RE = /(^|[\\/])@anthropic-ai[\\/]claude-code([\\/]|$)/i;
const JS_RUNTIME_RE = /(^|[\\/])(node|bun|deno)(\.exe)?$/i;
const ENV_BIN_RE = /(^|[\\/])env$/i;
const RUNTIME_VALUE_FLAGS = new Set([
	"-r", "--require", "--import", "--loader", "--experimental-loader",
	"-C", "--conditions", "--env-file", "--env-file-if-exists",
	"--diagnostic-dir", "--redirect-warnings", "--title",
	"--heapsnapshot-signal", "--cpu-prof-dir", "--heap-prof-dir", "--inspect-port",
]);
const RUNTIME_EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);

/** Split a Windows command line respecting double-quoted arguments. */
function splitWindowsCommandLine(cmdLine) {
	const tokens = [];
	let current = "";
	let inQuotes = false;
	for (let i = 0; i < cmdLine.length; i++) {
		const ch = cmdLine[i];
		if (ch === '"') {
			inQuotes = !inQuotes;
			continue;
		}
		if (!inQuotes && /\s/.test(ch)) {
			if (current !== "") {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current !== "") tokens.push(current);
	return tokens;
}

/**
 * Pure check for whether a parsed command line belongs to the Claude Code CLI, handling paths with spaces and
 * Node/Bun/Deno runtime flags without matching inline `-e`/`--eval` scripts.
 */
export function isClaudeCommandLine(argv, comm = null, whitespaceSplit = false) {
	if (typeof comm === "string" && CLAUDE_BIN_RE.test(comm.trim())) return true;
	if (!Array.isArray(argv) || argv.length === 0) return false;
	let idx = 0;
	if (ENV_BIN_RE.test(argv[0])) {
		idx = 1;
		while (idx < argv.length && (argv[idx].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[idx]))) idx += 1;
		if (idx >= argv.length) return false;
	}
	if (CLAUDE_BIN_RE.test(argv[idx])) return true;
	if (!JS_RUNTIME_RE.test(argv[idx])) return false;
	for (let i = idx + 1; i < argv.length; i++) {
		const arg = argv[i];
		if (RUNTIME_EVAL_FLAGS.has(arg)) return false;
		if (arg === "--") {
			const script = argv[i + 1];
			return typeof script === "string" && (CLAUDE_SCRIPT_RE.test(script) || CLAUDE_PKG_RE.test(script));
		}
		if (RUNTIME_VALUE_FLAGS.has(arg)) {
			i += 1;
			continue;
		}
		if (arg.startsWith("-")) continue;
		if (CLAUDE_SCRIPT_RE.test(arg) || CLAUDE_PKG_RE.test(arg)) return true;
		if (whitespaceSplit) {
			// Rejoin path segments that `ps -o command=` split on spaces, stopping at the next option flag.
			const parts = [arg];
			for (let j = i + 1; j < argv.length && !argv[j].startsWith("-"); j++) {
				parts.push(argv[j]);
				const joined = parts.join(" ");
				if (CLAUDE_SCRIPT_RE.test(joined) || CLAUDE_PKG_RE.test(joined)) return true;
			}
		}
		return false;
	}
	return false;
}

/** Whether a Windows process `Name`/`CommandLine` from Win32_Process is already Claude Code itself. */
export function isWindowsClaudeProcess(name, cmdLine) {
	if (typeof name === "string" && /^claude(\.exe)?$/i.test(name.trim())) return true;
	if (typeof cmdLine === "string" && cmdLine.trim() !== "") {
		const tokens = splitWindowsCommandLine(cmdLine);
		if (isClaudeCommandLine(tokens, name)) return true;
	}
	return false;
}

/**
 * Windows only: the parent of `pid`, asked of PowerShell once (Node has no API for it). Returns null when `pid` is
 * already Claude Code (avoiding binding the grandparent IDE/terminal PID) or on any failure.
 */
export function windowsParentOf(pid) {
	return new Promise((resolve) => {
		if (!WINDOWS || !Number.isInteger(pid) || pid <= 4) return resolve(null);
		const command = `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress`;
		execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { timeout: 10_000, windowsHide: true, env: sanitizedChildEnv() }, (error, stdout) => {
			if (error) return resolve(null);
			try {
				const raw = String(stdout).trim();
				if (!raw) return resolve(null);
				const parsed = JSON.parse(raw);
				const info = Array.isArray(parsed) ? parsed[0] : parsed;
				if (!info || typeof info !== "object") return resolve(null);
				if (isWindowsClaudeProcess(info.Name, info.CommandLine)) return resolve(null);
				const parent = Number(info.ParentProcessId);
				resolve(Number.isInteger(parent) && parent > 4 ? parent : null);
			} catch {
				resolve(null);
			}
		});
	});
}

/** The command line of `pid` as argv, or null when it can't be read (always on Windows). */
export function commandLine(pid) {
	if (!Number.isInteger(pid) || pid <= 1) return null;
	try {
		return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
	} catch {
		// no procfs
	}
	if (WINDOWS) return null;
	try {
		const raw = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, env: sanitizedChildEnv() }).trim();
		return raw ? raw.split(/\s+/) : null;
	} catch {
		return null;
	}
}

/**
 * Whether `pid` is the Claude Code CLI: its executable or script is named `claude` (the native build) or lives in
 * the `@anthropic-ai/claude-code` package (an npm install). Checked before signalling it, so a bridge started any
 * other way (a test harness, a wrapper) never ends a process that isn't Claude Code.
 */
export function isClaudeCode(pid) {
	if (!Number.isInteger(pid) || pid <= 1 || WINDOWS) return false;
	try {
		const argv = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
		return isClaudeCommandLine(argv);
	} catch {
		// no procfs
	}
	try {
		const env = sanitizedChildEnv();
		const comm = execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, env }).trim();
		const raw = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, env }).trim();
		return isClaudeCommandLine(raw ? raw.split(/\s+/) : [], comm, true);
	} catch {
		return false;
	}
}
