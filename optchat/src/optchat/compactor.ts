/**
 * The compactor: the indexer that turns transcript entries into numbered messages, the pump that starts what is ready
 * to build, and the durable `Build` task that makes one node with a model call (optchat.md, section 4).
 */

import type { Context } from "@earendil-works/chord";
import type { AssistantMessage, Message, SystemMessage, ThinkingLevel, UserMessage, Usage as AiUsage } from "@earendil-works/pi-ai";
import {
	type Agent,
	type Conversation,
	type ConversationId,
	defineTask,
	type EntryId,
	type EntryRecord,
	type Harness,
	ProviderDoc,
	type TaskRuntime,
} from "@earendil-works/pi-durable";
import { ChatDoc, type ChatState, MessageDoc, type MessageState, NodeDoc } from "./docs.ts";
import {
	appendMessages,
	before,
	blocksOf,
	built,
	candidates,
	first,
	fit,
	mergeSource,
	pageText,
	pagesOf,
	running,
	show,
	storeNode,
	taskOf,
} from "./memory.ts";
import { tooLong } from "./prompt.ts";
import { chatBlock, ctx, cut, flat, halves, JOBS, key, lines, nbytes, NODE, type Part, ref, TRIES } from "./tree.ts";

// ---------------------------------------------------------------- the indexer

/** Index the entries appended since the last run, in batches; returns how many messages were added. */
export async function index(harness: Harness, root: Conversation, context: Context): Promise<number> {
	let added = 0;
	for (;;) {
		const known = await harness.snapshot(ChatDoc, root.id, context);
		const indexed = known?.indexed ?? 0;
		const result = await root.commit(async (tx) => {
			const page = await tx.scanEntries(
				{ conversationId: root.id, minEntryId: (indexed + 1) as EntryId, order: "ascending" },
				128,
			);
			const chat = await tx.doc(ChatDoc, root.id);
			if (chat.indexed !== indexed) return { added: 0, more: true };
			if (page.items.length === 0) return { added: 0, more: false };
			let n = 0;
			for (const entry of page.items) {
				for (const block of blocksOf(entry)) {
					for (const state of pagesOf(entry.id, block)) {
						await tx.doc(MessageDoc, root.id, String(chat.count + n), state);
						n += 1;
					}
				}
			}
			if (n > 0) appendMessages(chat, n);
			chat.indexed = page.items[page.items.length - 1]!.id;
			return { added: n, more: page.next !== undefined };
		}, context);
		added += result.added;
		if (!result.more) return added;
	}
}

// ---------------------------------------------------------------- the pump

/** A failed call is retried only after new transcript entries or a change to the effective model/thinking level. */
function retryKey(chat: ChatState, agent: Agent): string {
	const model = chat.compactor ?? agent.model;
	// Task bookkeeping also advances `indexed`; only actual messages should enable another attempt.
	return JSON.stringify([chat.count, model?.provider, model?.modelId, chat.compactor?.thinkingLevel ?? agent.thinkingLevel]);
}

/** A failed frontier with no work left running must not leave a turn waiting forever. */
export function blocked(chat: ChatState, agent: Agent): boolean {
	const retry = retryKey(chat, agent);
	const next = candidates(chat);
	return running(chat) === 0 && next.length > 0 && next.every((p) => chat.failed?.[key(p)] === retry);
}

/**
 * Start the ready nodes' compactions, up to JOBS at once, and store the ones that need no call (a source within
 * NODE bytes is its own node). Repeats while free nodes complete new pairs.
 */
export async function pump(harness: Harness, root: Conversation, context: Context): Promise<void> {
	for (;;) {
		const chat = await harness.snapshot(ChatDoc, root.id, context);
		if (chat === undefined) return;
		const agent = await root.agent(context);
		const retry = retryKey(chat, agent);
		const picked = candidates(chat).filter((p) => chat.failed?.[key(p)] !== retry).slice(0, 64);
		if (picked.length === 0) return;
		// Read existing MessageDoc/NodeDoc snapshots before entering commit so missing docs are never seeded.
		const leafRecords = new Map<string, MessageState>();
		const mergeSources = new Map<string, string>();
		for (const p of picked) {
			const [l, i] = p;
			if (l === 0) {
				const record = await harness.snapshot(MessageDoc, root.id, String(i), context);
				if (record !== undefined && record.entry !== 0) leafRecords.set(key(p), record);
			} else {
				const texts: string[] = [];
				let ok = true;
				for (const half of halves(p)) {
					const node = await harness.snapshot(NodeDoc, root.id, key(half), context);
					if (node === undefined || node.text === "") {
						ok = false;
						break;
					}
					texts.push(node.text);
				}
				if (ok) mergeSources.set(key(p), mergeSource(texts[0]!, texts[1]!));
			}
		}
		const stored = await root.commit(async (tx) => {
			const sources = new Map<string, string>(mergeSources);
			for (const [k, record] of leafRecords) {
				const entry = await tx.entry(record.entry as EntryId);
				if (entry === undefined) continue;
				const text = pageText(entry, record);
				if (text !== undefined) sources.set(k, show(record.kind, text));
			}
			const live = await tx.doc(ChatDoc, root.id);
			let stored = 0;
			for (const p of picked) {
				const k = key(p);
				const source = sources.get(k);
				if (source === undefined || built(live, p) || k in live.busy || live.failed?.[k] === retryKey(live, agent)) continue;
				if (nbytes(source) <= NODE) {
					const node = await tx.doc(NodeDoc, root.id, k, { text: source, size: nbytes(source) });
					node.text = source;
					node.size = nbytes(source);
					storeNode(live, p, source);
					stored += 1;
				} else if (running(live) < JOBS) {
					const id = await tx.createTask(
						Build,
						{ l: p[0], i: p[1], source },
						{ ownership: { kind: "conversation" }, background: true },
					);
					live.busy[k] = id as number;
				}
			}
			fit(live);
			return stored;
		}, context);
		if (stored === 0) return;
	}
}

// ---------------------------------------------------------------- the build task

export type BuildInput = { l: number; i: number; source: string };
type BuildState = { phase: "call"; attempt: number } | { phase: "wait"; attempt: number; until: number };
type Runtime = TaskRuntime<BuildInput, BuildState, null, object>;

function user(text: string, timestamp: number): UserMessage {
	return { role: "user", content: text, timestamp };
}

function textOf(message: AssistantMessage): string {
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("")
		.trim();
}

/** Keep the turn's system sections and environment, but expose no callable tools to a compaction (as in UniiChat). */
export async function systemMessage(
	agent: Agent,
	conversationId: ConversationId,
	read: Runtime | { snapshot: Runtime["snapshot"]; snapshotAsOf: Runtime["snapshotAsOf"] },
	timestamp: number,
	context: Context,
): Promise<SystemMessage> {
	const sections: Record<string, string> = {};
	const env = "env" in read ? await read.env(context) : undefined;
	for (const section of agent.sections) {
		const text = await section.render({ conversationId, agent, env, shown: {}, read }, context);
		if (text === undefined) continue;
		sections[section.key] = section.tag === false ? text : `<${section.key}>\n${text}\n</${section.key}>`;
	}
	return { role: "system", content: "", sections, timestamp };
}

function addUsage(total: AiUsage | undefined, usage: AiUsage): AiUsage {
	if (total === undefined) return { ...usage, cost: { ...usage.cost } };
	return {
		input: total.input + usage.input,
		output: total.output + usage.output,
		cacheRead: total.cacheRead + usage.cacheRead,
		cacheWrite: total.cacheWrite + usage.cacheWrite,
		totalTokens: total.totalTokens + usage.totalTokens,
		cost: {
			input: total.cost.input + usage.cost.input,
			output: total.cost.output + usage.cost.output,
			cacheRead: total.cost.cacheRead + usage.cost.cacheRead,
			cacheWrite: total.cost.cacheWrite + usage.cost.cacheWrite,
			total: total.cost.total + usage.cost.total,
		},
	};
}

/** One compaction: the compactions' view up to the node, the task, up to TRIES lines; keep the shortest. */
async function compact(
	runtime: Runtime,
	p: Part,
	source: string,
	context: Context,
): Promise<{ line: string; usage: AiUsage | undefined; calls: number }> {
	const conversationId = runtime.conversationId;
	const chat = await runtime.snapshot(ChatDoc, conversationId, context);
	if (chat === undefined) throw new Error("the chat has no memory document");
	const upto = Math.min(ctx(p), first(chat));
	const parts = before(chat.seen.parts, upto);
	const texts = new Map<string, string>();
	for (const q of parts) {
		const node = await runtime.snapshot(NodeDoc, conversationId, key(q), context);
		if (node !== undefined) texts.set(key(q), node.text);
	}
	const view = chatBlock(lines(parts, upto, (q) => texts.get(key(q))));
	const agent = await runtime.agent(context);
	const choice = chat.compactor ?? agent.model;
	if (choice === undefined) throw new Error("the chat has no model");
	const model = runtime.models.getModel(choice.provider, choice.modelId);
	if (model === undefined) throw new Error(`no model ${choice.provider}/${choice.modelId}`);
	const reasoning = chat.compactor?.thinkingLevel ?? agent.thinkingLevel;
	const sessionId = (await runtime.snapshot(ProviderDoc, conversationId, context))?.sessionId;
	const system = await systemMessage(agent, conversationId, runtime, runtime.now(), context);
	const safeSource = source.replace(/<\/input>/gi, "<\\/input>");
	const base: Message[] = [system, user(`${view}${taskOf(p)}${safeSource}\n</input>`, runtime.now())];
	let messages = base;
	const found: string[] = [];
	let bestBytes = Number.POSITIVE_INFINITY;
	let stalled = 0;
	let usage: AiUsage | undefined;
	let calls = 0;
	for (let tries = 0; tries < TRIES; tries++) {
		const stream = runtime.models.streamSimple(
			model,
			{ messages },
			{
				...runtime.settings.stream,
				signal: runtime.signal,
				...(sessionId === undefined ? {} : { sessionId }),
				...(reasoning === "off" || reasoning === undefined ? {} : { reasoning: reasoning as ThinkingLevel }),
			},
		);
		const reply = await stream.result();
		calls += 1;
		usage = addUsage(usage, reply.usage);
		if (reply.stopReason === "error" || reply.stopReason === "aborted") {
			if (runtime.signal.aborted || found.length === 0) throw new Error(reply.errorMessage ?? `the model stopped: ${reply.stopReason}`);
			break; // A later failure must not discard a line we already paid for.
		}
		const text = textOf(reply);
		if (text === "" && reply.content.some((block) => block.type === "toolCall")) {
			messages = [...base, user("You called a tool. Call no tools: output only the line, for the same <input>.", runtime.now())];
			continue;
		}
		if (text === "") {
			messages = [...base, user("Your reply was empty. Output only the summary line, for the same <input>.", runtime.now())];
			continue;
		}
		found.push(text);
		const size = nbytes(text);
		if (size <= NODE) break;
		if (size < bestBytes) {
			bestBytes = size;
			stalled = 0;
		} else {
			stalled += 1;
		}
		// Stop burning retries when we already have a near-limit line that stopped shrinking or is within ~6% slack after 3 tries.
		if ((bestBytes <= NODE + 88 && stalled >= 2) || (tries >= 2 && bestBytes <= NODE + 32)) break;
		// Retry the original input with one bounded note, never prior answers, thoughts or tool calls.
		messages = [...base, user(tooLong(text), runtime.now())];
	}
	if (found.length === 0) {
		runtime.report(new Error(`compactor: node ${ref(p)}: an empty line; clipped`));
		return { line: cut(flat(source)), usage, calls };
	}
	return { line: found.reduce((a, b) => (nbytes(b) < nbytes(a) ? b : a)), usage, calls };
}

export const Build = defineTask<BuildInput, BuildState, null>({
	name: "optchat.build",
	version: 1,
	initial: () => ({ phase: "call", attempt: 1 }),
	phases: {
		call: async (task, runtime, context) => {
			const p: Part = [task.input.l, task.input.i];
			const chat = await runtime.snapshot(ChatDoc, runtime.conversationId, context);
			const agent = await runtime.agent(context);
			const retry = chat === undefined ? undefined : retryKey(chat, agent);
			let made: Awaited<ReturnType<typeof compact>>;
			try {
				made = await compact(runtime, p, task.input.source, context);
			} catch (error) {
				if (runtime.signal.aborted) throw error;
				runtime.report(error);
				// Free the slot, but don't let this failure's document update schedule the same call again.
				// The node stays ready for the next message or model change (optchat.md, section 4).
				const message = error instanceof Error ? error.message : String(error);
				await runtime.commit(async (tx) => {
					const chat = await tx.doc(ChatDoc, runtime.conversationId);
					delete chat.busy[key(p)];
					if (retry !== undefined) chat.failed = { ...chat.failed, [key(p)]: retry };
					return { status: "terminal", outcome: { status: "failed", error: { message } } };
				}, context);
				return;
			}
			await runtime.commit(async (tx) => {
				const chat = await tx.doc(ChatDoc, runtime.conversationId);
				const k = key(p);
				if (!built(chat, p)) {
					const node = await tx.doc(NodeDoc, runtime.conversationId, k, { text: made.line, size: nbytes(made.line) });
					node.text = made.line;
					node.size = nbytes(made.line);
				}
				storeNode(chat, p, made.line);
				chat.usage.calls += made.calls;
				if (made.usage !== undefined) {
					chat.usage.input += made.usage.input;
					chat.usage.output += made.usage.output;
					chat.usage.cacheRead += made.usage.cacheRead;
					chat.usage.cacheWrite += made.usage.cacheWrite;
					chat.usage.cost += made.usage.cost.total;
				}
				fit(chat);
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, context);
		},
		wait: async (task, runtime, context) => {
			await runtime.sleep(task.state.checkpoint.until, context);
			await runtime.commit(
				() => ({ status: "running", checkpoint: { phase: "call", attempt: task.state.checkpoint.attempt } }),
				context,
			);
		},
	},
	abort: async (task, runtime, context) => {
		await runtime.commit(async (tx) => {
			const chat = await tx.doc(ChatDoc, runtime.conversationId);
			delete chat.busy[key([task.input.l, task.input.i])];
			return { status: "terminal", outcome: { status: "aborted" } };
		}, context);
	},
});

/** Whether every message before `end` is summarized, as the state says. */
export function settled(chat: ChatState | undefined, end: number): boolean {
	return chat === undefined ? end === 0 : first(chat) >= end;
}

export type { EntryRecord };
