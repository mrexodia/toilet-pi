/**
 * The host: pi's model runtime, logins and settings, a durable Harness over SQLite in the agent's home directory,
 * pi-durable's coding tools, and the optchat memory on the root conversation.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import {
	type AgentState,
	type Conversation,
	type ConversationId,
	createRegistry,
	defineExtension,
	type EntryId,
	Harness,
	type HarnessSettings,
	type ModelRef,
	wrapTool,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { DatabaseSync } from "node:sqlite";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { createBashTool, createCodingTools } from "@earendil-works/pi-durable/tools";
import { type AgentConfig, parseChildRuntime, parseThinkingLevel, readConfig, updateConfig } from "./config.ts";
import { Home, type Reload, selfExtension } from "./home.ts";
import { withMemoryCache } from "./optchat/cache.ts";
import { type ModelChoice, Optchat } from "./optchat/index.ts";
import { agentsExtension } from "./orchestrate.ts";
import { recordRequests, RequestLog, REQUESTS_FILE } from "./requests.ts";
import { DurableReader } from "./viz/store.ts";

export type AgentOptions = {
	/** The agent's working directory; its memory lives in `.optchat/` under it, its settings in `optchat.json`. */
	readonly home: string;
	/** The session's name on the hub. */
	readonly name?: string;
	/** `provider/modelId` for the turns; pi's default model when absent. */
	readonly model?: string;
	/** `provider/modelId` for the compactions; the turns' model when absent. */
	readonly compactor?: string;
	readonly thinking?: string;
	readonly compactorThinking?: string;
	/** Default runtime for new child sessions: pi (default) or omp. */
	readonly childRuntime?: string;
	readonly context?: Context;
	readonly onReport?: (error: unknown) => void;
	/** Only read: no indexing, no compactions, no task scheduling. For status and view beside a running agent. */
	readonly readonly?: boolean;
	/** Whether to offer the hub tools when optchat.json does not say; default true. */
	readonly hubTools?: boolean;
};

export type Agent = {
	readonly harness: Harness;
	readonly root: Conversation;
	readonly optchat: Optchat;
	readonly modelRuntime: ModelRuntime;
	readonly settings: SettingsManager;
	readonly home: string;
	/** The settings in effect: the home's `optchat.json` under the run's flags. */
	readonly config: AgentConfig;
	/** The session's name on the hub; without one, the hub shows the first message. */
	readonly name: string | undefined;
	/** Change and save the home's settings, for example after the hub switches the model. */
	saveConfig(patch: AgentConfig): Promise<AgentConfig>;
	/** A copy of process.env with variables loaded from `<home>/.env` stripped, for child sessions. */
	sanitizedEnv(): NodeJS.ProcessEnv;
	/** Load the home's .env, skills and extensions again, in place. */
	reload(): Promise<Reload>;
	close(): Promise<void>;
};

const LOCK_STALE_MS = 60_000;
const LOCK_BEAT_MS = 15_000;

/**
 * One process owns a chat: an exclusive lock file in the home, refreshed atomically while the process lives. A lock
 * whose process is gone, or that was not refreshed for a minute, is taken over.
 */
export async function takeLock(home: string): Promise<() => Promise<void>> {
	const file = join(home, ".optchat", "lock");
	const token = randomUUID();
	const tmp = `${file}.${token}.tmp`;
	const payload = () => JSON.stringify({ pid: process.pid, at: Date.now(), token });
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			await writeFile(file, payload(), { flag: "wx", mode: 0o600 });
			break;
		} catch (error) {
			if ((error as { code?: string }).code !== "EEXIST" || attempt === 2) throw error;
			let raw: string;
			try {
				raw = await readFile(file, "utf8");
			} catch (readError) {
				if ((readError as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw readError;
			}
			let held: { pid?: number; at?: number; token?: string } = {};
			try {
				held = JSON.parse(raw) as { pid?: number; at?: number; token?: string };
			} catch {
				// Re-read once in case an older non-atomic writer was mid-flush.
				await new Promise((r) => setTimeout(r, 25));
				const retryRaw = await readFile(file, "utf8").catch(() => "");
				if (retryRaw !== "" && retryRaw !== raw) continue;
			}
			let alive = false;
			if (typeof held.pid === "number" && Number.isInteger(held.pid) && held.pid > 0) {
				try {
					process.kill(held.pid, 0);
					alive = true;
				} catch (killError) {
					// EPERM means the process exists under another user/privilege; only ESRCH means dead.
					alive = (killError as NodeJS.ErrnoException).code !== "ESRCH";
				}
			}
			const fresh = typeof held.at === "number" && Date.now() - held.at < LOCK_STALE_MS;
			if (alive && fresh) {
				throw new Error(`another agent owns ${home} (process ${held.pid}); stop it first, or use another home`);
			}
			// Re-verify the lock file still holds the exact stale contents before unlinking, avoiding TOCTOU takeover Races.
			const currentRaw = await readFile(file, "utf8").catch(() => undefined);
			if (currentRaw === raw) await unlink(file).catch(() => {});
		}
	}
	let released = false;
	let beating = false;
	const beat = setInterval(() => {
		if (released || beating) return;
		beating = true;
		void (async () => {
			try {
				const current = JSON.parse(await readFile(file, "utf8")) as { token?: string };
				if (current.token !== token || released) return;
				await writeFile(tmp, payload(), { encoding: "utf8", mode: 0o600 });
				if (released) {
					await unlink(tmp).catch(() => {});
					return;
				}
				await rename(tmp, file);
			} catch {
				await unlink(tmp).catch(() => {});
			} finally {
				beating = false;
			}
		})();
	}, LOCK_BEAT_MS);
	beat.unref();
	return async () => {
		released = true;
		clearInterval(beat);
		await unlink(tmp).catch(() => {});
		try {
			const current = JSON.parse(await readFile(file, "utf8")) as { token?: string };
			if (current.token === token) await unlink(file).catch(() => {});
		} catch {}
	};
}

/** The coding tools with bash keeping its whole output, so the clip hook sees the head and the tail. */
const OutputLimits = defineExtension({
	name: "optchat-limits",
	wraps: [
		wrapTool(createBashTool(), (bash) => ({
			...bash,
			description:
				"Execute a bash command in the current working directory. Returns combined stdout and stderr, clipped to its " +
				"head and tail, 30,000 characters in all. Optionally provide a timeout in seconds.",
			outputLimits: { maxBytes: 8 * 1024 * 1024, maxLines: 1_000_000, retain: "head" },
		})),
	],
});

export function parseModel(spec: string | undefined): ModelRef | undefined {
	if (spec === undefined || spec === "") return undefined;
	const slash = spec.indexOf("/");
	if (slash <= 0) throw new Error(`a model is provider/modelId, not ${spec}`);
	return { provider: spec.slice(0, slash), modelId: spec.slice(slash + 1) };
}

/** Check catalog presence separately from credentials: getModel() also returns unconfigured providers' models. */
export function validateModel(
	runtime: Pick<ModelRuntime, "getModel" | "getProviderAuthStatus">,
	choice: ModelRef,
	role: "model" | "compactor",
	home: string,
): void {
	const setting = `${role} ${choice.provider}/${choice.modelId}`;
	const fix = `update ${role} in ${join(home, "optchat.json")} or pass --${role} provider/modelId`;
	if (runtime.getModel(choice.provider, choice.modelId) === undefined) {
		throw new Error(`${setting} is not available; ${fix}`);
	}
	if (!runtime.getProviderAuthStatus(choice.provider).configured) {
		throw new Error(`${setting}: provider ${choice.provider} is not configured; log in with pi, or ${fix}`);
	}
}

function harnessSettings(settings: SettingsManager): HarnessSettings {
	return {
		compaction: { enabled: false, backgroundTokens: 0 },
		get stream() {
			const provider = settings.getProviderRetrySettings();
			const idle = settings.getHttpIdleTimeoutMs();
			return {
				timeoutMs: provider.timeoutMs ?? (idle === 0 ? 2147483647 : idle),
				maxRetryDelayMs: provider.maxRetryDelayMs,
				...(provider.maxRetries === undefined ? {} : { maxRetries: provider.maxRetries }),
			};
		},
		get retry() {
			return settings.getRetrySettings();
		},
		steeringMode: "all",
		followUpMode: "all",
	};
}

/** The instructions that follow the system prompt: `instructions.md` in the home directory, if present. */
export async function readInstructions(home: string): Promise<string | undefined> {
	try {
		const text = (await readFile(join(home, "instructions.md"), "utf8")).trim();
		return text === "" ? undefined : text;
	} catch {
		return undefined;
	}
}

function openRequestLog(home: string, config: AgentConfig, report: (error: unknown) => void): RequestLog | undefined {
	try {
		return RequestLog.open(join(home, ".optchat", REQUESTS_FILE), { maxMB: config.requestLogMB, report });
	} catch (error) {
		report(new Error(`request log: not recording: ${error instanceof Error ? error.message : String(error)}`));
		return undefined;
	}
}

/**
 * A newer pi-durable upgrades the store in place and one way: the old version cannot open it after. Before that,
 * copy it, once per schema version, next to it as `agent.sqlite.schema-vN.bak`, so going back is a file copy.
 */
export async function backupBeforeUpgrade(file: string, report: (error: unknown) => void): Promise<string | undefined> {
	if (!existsSync(file)) return undefined;
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		const row = db.prepare("SELECT version FROM durable_schema").get() as { version: number } | undefined;
		if (row === undefined || row.version >= CURRENT_SQLITE_SCHEMA_VERSION) return undefined;
		const backup = `${file}.schema-v${row.version}.bak`;
		if (existsSync(backup)) return backup;
		// VACUUM INTO writes one consistent file, the WAL included.
		db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
		report(new Error(`upgrading the store from schema ${row.version} to ${CURRENT_SQLITE_SCHEMA_VERSION}; the old one is kept at ${backup}`));
		return backup;
	} catch (error) {
		// A store without the table is new or not durable's: let the open decide.
		if (error instanceof Error && /no such table/.test(error.message)) return undefined;
		throw error;
	} finally {
		db.close();
	}
}

async function openReadOnlyAgent(
	home: string,
	config: AgentConfig,
	context: Context,
	report: (error: unknown) => void,
): Promise<Agent> {
	const modelRuntime = await ModelRuntime.create();
	const settings = SettingsManager.create(home);
	const dbFile = join(home, ".optchat", "agent.sqlite");
	const reader = existsSync(dbFile) ? new DurableReader(dbFile) : undefined;
	const chosen = parseModel(config.model) ??
		(settings.getDefaultProvider() && settings.getDefaultModel()
			? { provider: settings.getDefaultProvider()!, modelId: settings.getDefaultModel()! }
			: undefined);
	const fallbackThinking = (config.thinking ?? settings.getDefaultThinkingLevel() ?? "medium") as ModelThinkingLevel;
	const readOnlyError = () => new Error("readonly agent cannot mutate the store");
	const readonlyHarness = {
		snapshot: async (token: { definition: { kind: string; family?: true } }, _conversationId: ConversationId, keyOrContext?: unknown) => {
			if (reader === undefined) return undefined;
			const def = token.definition;
			return reader.doc(def.kind, def.family ? String(keyOrContext) : undefined);
		},
		close: async () => {},
	} as unknown as Harness;
	const readonlyRoot = {
		id: (reader?.rootConversationId() ?? 1) as ConversationId,
		agent: async () => {
			const stored = reader?.doc<AgentState>("pi.agent");
			return {
				model: stored?.model ?? chosen,
				thinkingLevel: stored?.thinkingLevel ?? fallbackThinking,
				instructions: stored?.instructions,
				cwd: stored?.cwd ?? home,
			};
		},
		commit: async <T>(fn: (tx: { entry: (id: EntryId) => Promise<unknown> }) => Promise<T> | T): Promise<T> => {
			return fn({
				entry: async (id: EntryId) => reader?.entry(id as number),
			});
		},
		configure: async () => {
			throw readOnlyError();
		},
		submit: async () => {
			throw readOnlyError();
		},
		reset: async () => {
			throw readOnlyError();
		},
		abort: async () => {
			throw readOnlyError();
		},
	} as unknown as Conversation;
	const optchat = new Optchat(readonlyHarness, readonlyRoot, { home, context, onReport: report });
	return {
		harness: readonlyHarness,
		root: readonlyRoot,
		optchat,
		modelRuntime,
		settings,
		home,
		config,
		name: config.name,
		saveConfig: async () => {
			throw readOnlyError();
		},
		sanitizedEnv: () => ({ ...process.env }),
		reload: async () => {
			throw readOnlyError();
		},
		close: async () => {
			reader?.close();
		},
	};
}

export async function openAgent(options: AgentOptions): Promise<Agent> {
	const home = resolve(options.home);
	const context = options.context ?? BACKGROUND_CONTEXT;
	const report = options.onReport ?? ((error: unknown) => console.error(error));
	const saved = await readConfig(home);
	const config: AgentConfig = {
		...saved,
		...(options.name === undefined ? {} : { name: options.name }),
		...(options.model === undefined ? {} : { model: options.model }),
		...(options.thinking === undefined ? {} : { thinking: parseThinkingLevel(options.thinking, "--thinking") }),
		...(options.compactor === undefined ? {} : { compactor: options.compactor }),
		...(options.compactorThinking === undefined
			? {}
			: { compactorThinking: parseThinkingLevel(options.compactorThinking, "--compactor-thinking") }),
		childRuntime: parseChildRuntime(options.childRuntime ?? process.env.OPTCHAT_CHILD_RUNTIME ?? saved.childRuntime),
	};
	if (options.readonly) return openReadOnlyAgent(home, config, context, report);
	await mkdir(join(home, ".optchat"), { recursive: true, mode: 0o700 });
	const registry = createRegistry();
	const additions = new Home(home, registry, report);
	await additions.loadEnv();
	const modelRuntime = await ModelRuntime.create();
	const settings = SettingsManager.create(home);
	// `read` shows pictures to a model that can see them, shrunk to fit, in a worker thread that exits when idle.
	registry.install(createCodingTools({ images: await createNodePhotonImages() }));
	registry.install(OutputLimits);
	Optchat.install(registry, { home });
	if (config.hubTools ?? options.hubTools ?? true) registry.install(agentsExtension({ home, childRuntime: config.childRuntime }));
	// The home's own additions come last: the skills section, then the extensions. They reload in place.
	registry.install(selfExtension(additions));
	const initial = await additions.reload();
	for (const error of initial.errors) report(new Error(error));
	const env = new NodeExecutionEnv({ cwd: home });
	const lock = await takeLock(home);
	// Every model request, as sent, for the visualizer (`viz`); only the process holding the lock writes it.
	const requests = config.recordRequests === false ? undefined : openRequestLog(home, config, report);
	const release = async (): Promise<void> => {
		requests?.close();
		await lock();
	};
	let storage: Awaited<ReturnType<typeof openNodeSqliteStorage>> | undefined;
	let harness: Harness | undefined;
	try {
		const dbFile = join(home, ".optchat", "agent.sqlite");
		await backupBeforeUpgrade(dbFile, report);
		storage = await openNodeSqliteStorage(dbFile);
		const cached = withMemoryCache(modelRuntime, {
			// ChatGPT login rejects explicit cache options even for models whose API-key endpoint supports them.
			allowOpenAIExplicit: (model) => !modelRuntime.isUsingOAuth(model.provider),
		});
		harness = await Harness.open(
			storage,
			{ models: requests === undefined ? cached : recordRequests(cached, requests), registry, settings: harnessSettings(settings), env: () => env, onReport: report },
			context,
		);
		const chosen = parseModel(config.model) ?? {
			provider: settings.getDefaultProvider() ?? "",
			modelId: settings.getDefaultModel() ?? "",
		};
		if (chosen.provider === "" || chosen.modelId === "") throw new Error("no model: pass --model provider/modelId or set pi's default");
		if (modelRuntime.getModel(chosen.provider, chosen.modelId) === undefined) {
			throw new Error(`model ${chosen.provider}/${chosen.modelId} is not available; log in with pi, or pick another with --model`);
		}
		const thinking = (config.thinking ?? settings.getDefaultThinkingLevel() ?? "medium") as ModelThinkingLevel;
		const root = await harness.root(context, { agent: { cwd: home, model: chosen, thinkingLevel: thinking } });
		const agent = await root.agent(context);
		const instructions = await readInstructions(home);
		const change = {
			...(config.model !== undefined && (agent.model?.provider !== chosen.provider || agent.model.modelId !== chosen.modelId)
				? { model: chosen }
				: {}),
			...(config.thinking !== undefined && agent.thinkingLevel !== thinking ? { thinkingLevel: thinking } : {}),
			...(agent.instructions !== instructions ? { instructions: instructions ?? null } : {}),
			...(agent.cwd !== home ? { cwd: home } : {}),
		};
		if (Object.keys(change).length > 0) await root.configure(change, context);
		// instructions.md is re-read before each turn, so an edit takes effect without a restart.
		const refreshInstructions = async (): Promise<void> => {
			const text = await readInstructions(home);
			const current = await root.agent(context);
			if (current.instructions !== text) await root.configure({ instructions: text ?? null }, context);
		};
		const optchat = new Optchat(harness, root, { home, context, onReport: report, beforeTurn: refreshInstructions });
		const compactor = parseModel(config.compactor);
		const compactorChoice: ModelChoice | undefined =
			compactor === undefined
				? config.compactorThinking === undefined
					? undefined
					: { ...chosen, thinkingLevel: config.compactorThinking }
				: { ...compactor, ...(config.compactorThinking === undefined ? {} : { thinkingLevel: config.compactorThinking }) };
		// Validate the persisted turn model too: it can differ from pi's default on a resumed conversation.
		const current = await root.agent(context);
		validateModel(modelRuntime, current.model ?? chosen, "model", home);
		validateModel(modelRuntime, compactorChoice ?? current.model ?? chosen, "compactor", home);
		await optchat.configure(compactorChoice);
		harness.resume();
		await optchat.start();
		additions.watch((result) => {
			for (const error of result.errors) report(new Error(error));
		});
		const openedHarness = harness;
		return {
			harness: openedHarness,
			root,
			optchat,
			modelRuntime,
			settings,
			home,
			config,
			name: config.name,
			saveConfig: (patch) => updateConfig(home, patch),
			sanitizedEnv: () => additions.sanitizedEnv(),
			reload: () => additions.reload(),
			close: async () => {
				additions.stop();
				await optchat.stop();
				await openedHarness.close(context);
				await env.cleanup(context);
				await release();
			},
		};
	} catch (error) {
		additions.stop();
		if (harness !== undefined) await harness.close(context).catch(() => {});
		else await storage?.close(context).catch(() => {});
		await env.cleanup(context).catch(() => {});
		await release();
		throw error;
	}
}
