#!/usr/bin/env node
/**
 * Entry point of the plugin's `toilet-pi` MCP server (see .claude-plugin/plugin.json).
 *
 * The MCP handshake is answered first, so Claude Code never waits on the network. Then the bridge's one runtime
 * dependency (`ws`) is found in the checkout (Claude Code usually installs the repository's dependencies with the
 * plugin, and a development checkout has run `npm install`), or else installed once into ${CLAUDE_PLUGIN_DATA},
 * which survives plugin updates, with module resolution falling back to it. Then the bridge starts.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as mod from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sanitizedChildEnv } from "./ipc.js";
import { log } from "./log.js";
import { StdioMcp } from "./mcp.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = ["ws"];
const LOCK_STALE_MS = 5 * 60_000;
const LOCK_WAIT_TIMEOUT_MS = 180_000;
const SEMVER_EXACT_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const NPM_INSTALL_ARGS = ["install", "--omit=dev", "--no-audit", "--no-fund", "--ignore-scripts"];

function resolvableFrom(directory, name) {
	try {
		mod.createRequire(join(directory, "package.json")).resolve(name);
		return true;
	} catch {
		return false;
	}
}

/** Write a file atomically via a sibling temp file and rename. */
export function writeFileAtomic(filePath, content) {
	const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
	writeFileSync(tmp, content, { mode: 0o600 });
	try {
		renameSync(tmp, filePath);
	} catch (error) {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// ignore cleanup failure
		}
		throw error;
	}
}

/** Exact pinned versions this checkout asks for, stripping `^`/`~` from root package.json (never `"*"`). */
export function wanted(pkgJsonPath = join(ROOT, "package.json")) {
	const { dependencies = {} } = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
	const out = {};
	for (const name of PACKAGES) {
		const raw = dependencies[name];
		if (typeof raw !== "string") throw new Error(`missing ${name} dependency in ${pkgJsonPath}`);
		const exact = raw.trim().replace(/^[\^~]/, "");
		if (!SEMVER_EXACT_RE.test(exact)) {
			throw new Error(`refusing non-pinned version for ${name}: ${raw}`);
		}
		out[name] = exact;
	}
	return out;
}

function npm(args, cwd, { onChild } = {}) {
	return new Promise((resolvePromise, reject) => {
		// npm is a .cmd script on Windows, which Node only runs through a shell.
		const windows = process.platform === "win32";
		const child = execFile(
			windows ? "npm.cmd" : "npm",
			args,
			{
				cwd,
				shell: windows,
				windowsHide: true,
				timeout: 120_000,
				env: { ...sanitizedChildEnv(), npm_config_update_notifier: "false" },
			},
			(error, _stdout, stderr) => {
				onChild?.(null);
				error
					? reject(new Error(`npm ${args[0]} failed: ${String(stderr || error.message).trim().split("\n").slice(-3).join(" ")}`))
					: resolvePromise();
			},
		);
		onChild?.(child);
	});
}

/** Install the dependencies into `data` unless the installed set already matches; one session at a time. */
export async function installInto(
	data,
	{
		pkgJsonPath = join(ROOT, "package.json"),
		lockStaleMs = LOCK_STALE_MS,
		lockWaitTimeoutMs = LOCK_WAIT_TIMEOUT_MS,
		pollIntervalMs = 200,
		runNpm = npm,
		onCleanup = null,
		onChild = null,
		isAborted = () => false,
		checkResolvable = resolvableFrom,
	} = {},
) {
	const want = JSON.stringify(wanted(pkgJsonPath));
	const marker = join(data, "installed.json");
	const current = () => {
		try {
			return readFileSync(marker, "utf8") === want && PACKAGES.every((name) => checkResolvable(data, name));
		} catch {
			return false;
		}
	};
	if (current()) return;
	mkdirSync(data, { recursive: true });
	const lock = join(data, "install.lock");
	const ownerFile = join(lock, "owner");
	const ownerToken = `${process.pid}-${randomUUID()}`;
	let ownedLock = false;
	const releaseLock = () => {
		if (!ownedLock) return;
		ownedLock = false;
		try {
			if (readFileSync(ownerFile, "utf8") === ownerToken) {
				rmSync(lock, { recursive: true, force: true });
			}
		} catch {
			// lock already removed or taken over by another process
		}
	};
	const waitDeadline = Date.now() + lockWaitTimeoutMs;
	for (;;) {
		if (isAborted()) throw new Error("dependency install aborted");
		try {
			mkdirSync(lock);
			try {
				writeFileSync(ownerFile, ownerToken, { mode: 0o600 });
			} catch (error) {
				try {
					rmSync(lock, { recursive: true, force: true });
				} catch {
					// ignore
				}
				throw error;
			}
			ownedLock = true;
			onCleanup?.(releaseLock);
			break;
		} catch (error) {
			if (error?.code !== "EEXIST") throw error;
			// Another session is installing: wait for it, or atomically take over a stale lock.
			try {
				if (Date.now() - statSync(lock).mtimeMs > lockStaleMs) {
					const stale = `${lock}.stale-${process.pid}-${randomUUID()}`;
					try {
						renameSync(lock, stale);
						rmSync(stale, { recursive: true, force: true });
					} catch {
						// another session won the rename or it vanished
					}
				}
			} catch {
				// gone already
			}
			if (Date.now() >= waitDeadline) throw new Error(`timed out waiting for install lock ${lock}`);
			await new Promise((r) => setTimeout(r, pollIntervalMs));
			if (current()) return;
		}
	}
	try {
		if (isAborted()) throw new Error("dependency install aborted");
		if (current()) return;
		log(`installing ${PACKAGES.join(", ")} into ${data}`);
		writeFileAtomic(join(data, "package.json"), `${JSON.stringify({ private: true, dependencies: JSON.parse(want) }, null, 2)}\n`);
		await runNpm(NPM_INSTALL_ARGS, data, { onChild });
		if (isAborted()) throw new Error("dependency install aborted");
		writeFileAtomic(marker, want);
	} finally {
		onCleanup?.(null);
		releaseLock();
	}
}

/** Resolve bare package imports from ${CLAUDE_PLUGIN_DATA} when the checkout itself has no node_modules. */
function fallBackTo(data) {
	if (typeof mod.registerHooks !== "function") {
		throw new Error(`Node.js >= 22.19 is required for automatic plugin dependency fallback (running ${process.version}); run npm install in ${ROOT}`);
	}
	const parentURL = pathToFileURL(join(data, "package.json")).href;
	mod.registerHooks({
		resolve(specifier, context, nextResolve) {
			try {
				return nextResolve(specifier, context);
			} catch (error) {
				if (!PACKAGES.some((name) => specifier === name || specifier.startsWith(`${name}/`))) throw error;
				return nextResolve(specifier, { ...context, parentURL });
			}
		},
	});
}

async function main() {
	const mcp = new StdioMcp();
	if (process.env.TOILET_PI_CLAUDE === "0") return;
	let shuttingDown = false;
	let activeChild = null;
	let activeCleanup = null;
	let bridge = null;
	const shutdown = () => {
		if (shuttingDown) return;
		shuttingDown = true;
		if (activeChild) {
			try {
				activeChild.kill();
			} catch {
				// already exited
			}
			activeChild = null;
		}
		if (activeCleanup) {
			try {
				activeCleanup();
			} catch {
				// ignore
			}
			activeCleanup = null;
		}
		if (bridge) void bridge.stop();
		else setTimeout(() => process.exit(0), 50).unref();
	};
	mcp.onClose = shutdown;
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, shutdown);
	if (!PACKAGES.every((name) => resolvableFrom(ROOT, name))) {
		const data = process.env.CLAUDE_PLUGIN_DATA;
		if (!data) throw new Error(`missing ${PACKAGES.join(", ")}: run npm install in ${ROOT}`);
		await installInto(data, {
			onChild: (child) => {
				activeChild = child;
			},
			onCleanup: (fn) => {
				activeCleanup = fn;
			},
			isAborted: () => shuttingDown,
		});
		if (shuttingDown) return;
		fallBackTo(data);
	}
	if (shuttingDown) return;
	const { Bridge } = await import("./bridge.js");
	if (shuttingDown) return;
	bridge = new Bridge({ mcp });
	await bridge.start();
}

function isMainModule() {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
	}
}

if (isMainModule()) {
	main().catch((error) => {
		// Stay up as an inert MCP server: a failed server would only add noise to Claude Code's /mcp list.
		log(`not started: ${error instanceof Error ? error.message : String(error)}`);
	});
}
