/** The agent's own settings, kept in `optchat.json` in its home directory. Flags and environment override them for one run. */

import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export type ChildRuntime = "pi" | "omp";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevelName = (typeof THINKING_LEVELS)[number];

export function parseChildRuntime(value: unknown = "pi"): ChildRuntime {
	if (value === "pi" || value === "omp") return value;
	throw new Error("childRuntime must be pi or omp (optchat.json, --child-runtime, or OPTCHAT_CHILD_RUNTIME)");
}

export function parseThinkingLevel(value: unknown, field = "thinking"): ThinkingLevelName {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if ((THINKING_LEVELS as readonly string[]).includes(trimmed)) return trimmed as ThinkingLevelName;
	}
	throw new Error(`${field} must be one of: ${THINKING_LEVELS.join(", ")}`);
}

export type AgentConfig = {
	/** The session's name on the hub. */
	name?: string;
	/** The turns' model, as provider/modelId. */
	model?: string;
	thinking?: string;
	/** The compactions' model, as provider/modelId; the turns' model when absent. */
	compactor?: string;
	compactorThinking?: string;
	/** Default runtime for agent_new and children launched by this runner; Pi when absent. */
	childRuntime?: ChildRuntime;
	/** Record every model request in `.optchat/requests.sqlite` for the visualizer; on when absent. */
	recordRequests?: boolean;
	/** The request log's size limit in megabytes; the oldest requests go first. 256 when absent. */
	requestLogMB?: number;
	/** Offer the tools that drive other hub sessions (agents, agent_send, ...); on when absent, off for `openai`. */
	hubTools?: boolean;
	/** The model id the `openai` endpoint lists and answers as; "optchat" when absent. */
	openaiModel?: string;
};

export const CONFIG_FILE = "optchat.json";

export function configPath(home: string): string {
	return join(home, CONFIG_FILE);
}

const configLocks = new Map<string, Promise<void>>();

async function withConfigLock<T>(home: string, run: () => Promise<T>): Promise<T> {
	const key = resolve(home);
	const prev = configLocks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((done) => {
		release = done;
	});
	const tail = prev.then(() => current);
	configLocks.set(key, tail);
	await prev;
	try {
		return await run();
	} finally {
		release();
		if (configLocks.get(key) === tail) configLocks.delete(key);
	}
}

export async function readConfig(home: string): Promise<AgentConfig> {
	let raw: string;
	try {
		raw = await readFile(configPath(home), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new Error(`invalid ${CONFIG_FILE}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`invalid ${CONFIG_FILE}: expected a JSON object`);
	}
	const record = parsed as Record<string, unknown>;
	const config: AgentConfig = {};
	for (const key of ["name", "model", "compactor", "openaiModel"] as const) {
		const value = record[key];
		if (typeof value === "string" && value.trim() !== "") config[key] = value.trim();
	}
	for (const key of ["thinking", "compactorThinking"] as const) {
		const value = record[key];
		if (typeof value === "string" && value.trim() !== "") config[key] = parseThinkingLevel(value, key);
	}
	if (record.childRuntime !== undefined) config.childRuntime = parseChildRuntime(record.childRuntime);
	if (typeof record.recordRequests === "boolean") config.recordRequests = record.recordRequests;
	if (typeof record.hubTools === "boolean") config.hubTools = record.hubTools;
	if (typeof record.requestLogMB === "number" && Number.isFinite(record.requestLogMB) && record.requestLogMB > 0) {
		config.requestLogMB = record.requestLogMB;
	}
	return config;
}

async function writeConfigUnlocked(home: string, config: AgentConfig): Promise<void> {
	if (config.childRuntime !== undefined) parseChildRuntime(config.childRuntime);
	if (config.thinking !== undefined && config.thinking !== "") parseThinkingLevel(config.thinking, "thinking");
	if (config.compactorThinking !== undefined && config.compactorThinking !== "") {
		parseThinkingLevel(config.compactorThinking, "compactorThinking");
	}
	const clean = Object.fromEntries(
		Object.entries(config).filter(
			([, value]) => (typeof value === "string" && value !== "") || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)),
		),
	);
	const file = configPath(home);
	const tmp = `${file}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, `${JSON.stringify(clean, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		await rename(tmp, file);
	} catch (error) {
		await unlink(tmp).catch(() => {});
		throw error;
	}
}

export async function writeConfig(home: string, config: AgentConfig): Promise<void> {
	await withConfigLock(home, () => writeConfigUnlocked(home, config));
}

/** The saved config with a patch applied and written back, serialized per home. */
export async function updateConfig(home: string, patch: AgentConfig): Promise<AgentConfig> {
	return withConfigLock(home, async () => {
		const next = { ...(await readConfig(home)), ...patch };
		await writeConfigUnlocked(home, next);
		return next;
	});
}
