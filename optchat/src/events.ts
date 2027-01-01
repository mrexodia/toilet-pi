/**
 * The agent's events, derived from the conversation's state.
 *
 * pi-durable 1.5 replaced its event stream (`watchEvents()`) with a watch of the conversation view: the transcript
 * window, and `pi.live` with the run, the streamed answer, the tool slots and the last failure. The terminal printer,
 * the hub runner and the OpenAI endpoint think in events, so `watchAgentEvents()` diffs each new view against the last
 * one and reports what happened, in the order the old stream did: inputs placed, run started, the answer streaming,
 * tools starting, entries appended, tools done, retries and failures, agent changes, run ended.
 */

import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
	AgentState,
	Conversation,
	EntryId,
	EntryRecord,
	Harness,
	JsonObject,
	LiveState,
	SubmissionId,
	SubmissionRecord,
	ToolSlot,
} from "@earendil-works/pi-durable";
import { contentText } from "./optchat/memory.ts";
import type { MessageChange } from "./stream.ts";

export type AgentEvent =
	| { readonly type: "submission"; readonly record: SubmissionRecord }
	| { readonly type: "run_start"; readonly inputs: readonly SubmissionId[] }
	| { readonly type: "run_end"; readonly inputs: readonly SubmissionId[] }
	| { readonly type: "message_start"; readonly message: AssistantMessage }
	| { readonly type: "message_update"; readonly changes: readonly MessageChange[] }
	/** An appended entry that holds a model message (user, assistant, tool result). */
	| { readonly type: "message_end"; readonly entry: EntryRecord }
	/** An appended entry without a model message, such as a note or a reset. */
	| { readonly type: "entry_appended"; readonly entry: EntryRecord }
	| { readonly type: "tool_execution_start"; readonly toolCallId: string; readonly toolName: string; readonly args: JsonObject }
	/** `entry` is absent when the tool task faulted or was orphaned. */
	| { readonly type: "tool_execution_end"; readonly toolCallId: string; readonly toolName: string; readonly entry?: EntryRecord }
	| { readonly type: "auto_retry_start"; readonly attempt: number; readonly at: number; readonly errorMessage: string }
	| { readonly type: "task_failed"; readonly kind: string; readonly message: string }
	| { readonly type: "agent_changed"; readonly agent: AgentState };

export type AgentEventStream = {
	start(listener: (events: readonly AgentEvent[]) => Promise<void>): void;
	stop(): Promise<unknown>;
};

type View = { readonly entries: readonly EntryRecord[]; readonly docs: Readonly<Record<string, JsonObject>> };

const live = (view: View): LiveState => (view.docs["pi.live"] ?? {}) as unknown as LiveState;

/** Follows a conversation from now on: history before the call is not replayed. */
export async function watchAgentEvents(harness: Harness, conversation: Conversation, context: Context): Promise<AgentEventStream> {
	const watch = await conversation.watch(context);
	const differ = new EventDiffer(watch.value, (id) => lookupSubmission(harness, id, context));
	return {
		start(listener) {
			watch.start(async (call) => {
				if (call.kind !== "value") return;
				const events = await differ.next(call.value);
				if (events.length > 0) await listener(events);
			});
		},
		stop: () => watch.stop(),
	};
}

async function lookupSubmission(harness: Harness, id: SubmissionId, context: Context): Promise<SubmissionRecord | undefined> {
	const submission = await harness.submission(id, context);
	return submission === undefined ? undefined : submission.status(context);
}

/** Diffs successive conversation views into events. Exported for tests. */
export class EventDiffer {
	#last: EntryId | undefined;
	#run: LiveState["run"];
	#runInputs: SubmissionId[] = [];
	#seenInputs = new Set<SubmissionId>();
	#streaming = false;
	#attempt: number | undefined;
	#partial: string | undefined;
	#slots = new Map<string, { name: string; started: boolean; ended: boolean }>();
	#args = new Map<string, JsonObject>();
	#retryAt: number | undefined;
	#failure: string | undefined;
	#agent: string;
	readonly #lookup: (id: SubmissionId) => Promise<SubmissionRecord | undefined>;

	constructor(first: View, lookup: (id: SubmissionId) => Promise<SubmissionRecord | undefined>) {
		this.#lookup = lookup;
		const state = live(first);
		this.#run = state.run;
		for (const id of state.run?.inputs ?? []) this.#seenInputs.add(id);
		this.#runInputs = [...(state.run?.inputs ?? [])];
		for (const entry of first.entries) this.#learnArgs(entry);
		this.#last = first.entries.at(-1)?.id;
		for (const slot of state.tools ?? []) this.#slots.set(slot.callId, { name: slot.name, started: slot.status !== "pending", ended: slot.status === "done" });
		this.#retryAt = state.generation?.retry?.at;
		this.#failure = failureKey(state.runFailure);
		this.#agent = JSON.stringify(first.docs["pi.agent"] ?? null);
		if (state.generation?.message !== undefined) {
			this.#streaming = true;
			this.#attempt = state.generation.attempt;
			this.#partial = JSON.stringify(state.generation.message);
		}
	}

	async next(view: View): Promise<AgentEvent[]> {
		const events: AgentEvent[] = [];
		const state = live(view);
		const run = state.run;

		// Inputs placed since the last view: their records map entries to the host's request ids.
		for (const id of run?.inputs ?? []) {
			if (this.#seenInputs.has(id)) continue;
			this.#seenInputs.add(id);
			const record = await this.#lookup(id);
			if (record !== undefined) events.push({ type: "submission", record });
		}
		// A new run: none before, or another one that started in the same folded change (its first entry differs).
		const replaced = run !== undefined && this.#run !== undefined && run.first !== undefined && this.#run.first !== undefined && run.first !== this.#run.first;
		if (replaced) {
			this.#streaming = false;
			this.#partial = undefined;
			events.push({ type: "run_end", inputs: this.#runInputs });
		}
		const started = run !== undefined && (this.#run === undefined || replaced);
		if (started) {
			this.#runInputs = [...run.inputs];
			events.push({ type: "run_start", inputs: run.inputs });
		} else if (run !== undefined) {
			for (const id of run.inputs) if (!this.#runInputs.includes(id)) this.#runInputs.push(id);
		}

		// The streamed answer.
		const message = state.generation?.message as AssistantMessage | undefined;
		if (message !== undefined) {
			const json = JSON.stringify(message);
			if (!this.#streaming || state.generation!.attempt !== this.#attempt) {
				this.#streaming = true;
				this.#attempt = state.generation!.attempt;
				this.#partial = json;
				events.push({ type: "message_start", message });
			} else if (json !== this.#partial) {
				this.#partial = json;
				events.push({ type: "message_update", changes: [{ type: "message", message }] });
			}
		}

		// Entries appended since the last view; a tool call's arguments are known before its tool starts.
		const appended = view.entries.filter((entry) => this.#last === undefined || (entry.id as unknown as number) > (this.#last as unknown as number));
		for (const entry of appended) this.#learnArgs(entry);

		// Tools that started.
		const slots = state.tools ?? [];
		for (const slot of slots) {
			const known = this.#slots.get(slot.callId) ?? { name: slot.name, started: false, ended: false };
			this.#slots.set(slot.callId, known);
			if (!known.started && slot.status !== "pending") {
				known.started = true;
				events.push({ type: "tool_execution_start", toolCallId: slot.callId, toolName: slot.name, args: this.#args.get(slot.callId) ?? {} });
			}
		}

		// The appended entries, in order.
		for (const entry of appended) {
			const model = entry.model?.[0];
			if (model === undefined) {
				events.push({ type: "entry_appended", entry });
				continue;
			}
			if (model.role === "assistant" && this.#streaming) {
				this.#streaming = false;
				this.#partial = undefined;
			}
			events.push({ type: "message_end", entry });
		}
		if (appended.length > 0) this.#last = appended.at(-1)!.id;
		if (message === undefined && this.#streaming && appended.length === 0 && run === undefined) {
			this.#streaming = false;
			this.#partial = undefined;
		}

		// Tools that finished, or left the round without a result.
		const current = new Map(slots.map((slot) => [slot.callId, slot] as const));
		for (const [callId, known] of this.#slots) {
			const slot: ToolSlot | undefined = current.get(callId);
			if (known.ended) {
				if (slot === undefined) this.#slots.delete(callId);
				continue;
			}
			if (slot !== undefined && slot.status !== "done") continue;
			known.ended = true;
			if (!known.started) {
				known.started = true;
				events.push({ type: "tool_execution_start", toolCallId: callId, toolName: known.name, args: this.#args.get(callId) ?? {} });
			}
			const entryId = slot?.entry;
			const entry = entryId === undefined ? findResult(view.entries, callId) : (view.entries.find((e) => e.id === entryId) ?? findResult(view.entries, callId));
			events.push({ type: "tool_execution_end", toolCallId: callId, toolName: known.name, ...(entry === undefined ? {} : { entry }) });
			if (slot === undefined) this.#slots.delete(callId);
		}

		// Retries and failures.
		const retry = state.generation?.retry;
		if (retry !== undefined && retry.at !== this.#retryAt) {
			events.push({ type: "auto_retry_start", attempt: state.generation!.attempt, at: retry.at, errorMessage: retry.error });
		}
		this.#retryAt = retry?.at;
		const failure = failureKey(state.runFailure);
		if (failure !== undefined && failure !== this.#failure) {
			const f = state.runFailure!;
			events.push({ type: "task_failed", kind: "run", message: f.detail === undefined ? f.reason : `${f.reason}: ${f.detail}` });
		}
		this.#failure = failure;

		// The agent's settings.
		const agent = JSON.stringify(view.docs["pi.agent"] ?? null);
		if (agent !== this.#agent) {
			this.#agent = agent;
			events.push({ type: "agent_changed", agent: (view.docs["pi.agent"] ?? {}) as unknown as AgentState });
		}

		// The run's end comes last, after everything it produced.
		if (this.#run !== undefined && run === undefined) {
			this.#streaming = false;
			this.#partial = undefined;
			events.push({ type: "run_end", inputs: this.#runInputs });
			this.#runInputs = [];
		}
		this.#run = run;
		return events;
	}

	#learnArgs(entry: EntryRecord): void {
		const message = entry.model?.[0];
		if (message?.role !== "assistant") return;
		for (const block of message.content) {
			if (block.type === "toolCall") this.#args.set(block.id, block.arguments as JsonObject);
		}
	}
}

function failureKey(failure: LiveState["runFailure"]): string | undefined {
	return failure === undefined ? undefined : `${failure.taskId}:${failure.reason}`;
}

function findResult(entries: readonly EntryRecord[], callId: string): EntryRecord | undefined {
	for (let k = entries.length - 1; k >= 0; k--) {
		const message = entries[k]!.model?.[0];
		if (message?.role === "toolResult" && message.toolCallId === callId) return entries[k];
	}
	return undefined;
}

/** The first line of a tool result, at most 200 characters, with the full length when it was cut. */
export function resultHead(entry: EntryRecord | undefined): string {
	const message = entry?.model?.[0];
	if (message === undefined || message.role !== "toolResult") return "";
	const text = contentText(message.content);
	const head = text.trim().split("\n")[0]!.slice(0, 200);
	return head + (text.length > head.length ? `… (${text.length} characters)` : "");
}
