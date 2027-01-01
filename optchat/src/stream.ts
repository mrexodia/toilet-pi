/**
 * The in-flight assistant message, rebuilt from durable's message changes. Durable sends the first partial, and any
 * block it cannot express as an append, as a whole message or block; the rest as deltas. Tracking the blocks keeps
 * the streamed text exact, and `apply()` returns what was newly added, for printing.
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";

type Block = AssistantMessage["content"][number];

/** One change to the in-flight assistant message: the whole message, or an append to one of its blocks. */
export type MessageChange =
	| { type: "text_start" | "thinking_start" | "toolcall_start"; contentIndex: number; block: Block }
	| { type: "text_delta" | "thinking_delta"; contentIndex: number; delta: string }
	| { type: "block"; contentIndex: number; block: Block }
	| { type: "message"; message: AssistantMessage };

type Tracked = { kind: "text" | "thinking" | "other"; text: string };

export class StreamedMessage {
	#blocks = new Map<number, Tracked>();
	#shownText = "";
	#shownThinking = "";

	reset(): void {
		this.#blocks.clear();
		this.#shownText = "";
		this.#shownThinking = "";
	}

	/** Start from a message's content: the first partial arrives whole, in `message_start`, with no update for it. */
	start(message: { content: readonly { type: string; text?: string; thinking?: string }[] }): { text: string; thinking: string } {
		this.reset();
		return this.apply([{ type: "message", message: message as never }]);
	}

	get text(): string {
		return this.#join("text");
	}

	get thinking(): string {
		return this.#join("thinking");
	}

	#join(kind: "text" | "thinking"): string {
		return [...this.#blocks.entries()]
			.sort(([a], [b]) => a - b)
			.flatMap(([, block]) => (block.kind === kind ? [block.text] : []))
			.join(kind === "thinking" ? "\n\n" : "");
	}

	#set(index: number, block: { type: string; text?: string; thinking?: string }): void {
		const kind = block.type === "text" ? "text" : block.type === "thinking" ? "thinking" : "other";
		this.#blocks.set(index, { kind, text: kind === "text" ? (block.text ?? "") : kind === "thinking" ? (block.thinking ?? "") : "" });
	}

	/** Apply one batch of changes; returns the text and thinking added since the last call, when they only grew. */
	apply(changes: readonly MessageChange[]): { text: string; thinking: string } {
		for (const change of changes) {
			switch (change.type) {
				case "message":
					this.#blocks.clear();
					change.message.content.forEach((block, index) => this.#set(index, block));
					break;
				case "text_start":
				case "thinking_start":
				case "toolcall_start":
				case "block":
					this.#set(change.contentIndex, change.block);
					break;
				case "text_delta":
				case "thinking_delta": {
					const wantKind = change.type === "text_delta" ? "text" : "thinking";
					const block = this.#blocks.get(change.contentIndex);
					if (block === undefined || block.kind !== wantKind) {
						this.#blocks.set(change.contentIndex, { kind: wantKind, text: change.delta });
					} else {
						block.text += change.delta;
					}
					break;
				}
				default:
					break;
			}
		}
		const text = this.text;
		const thinking = this.thinking;
		const added = {
			text: text.startsWith(this.#shownText) ? text.slice(this.#shownText.length) : "",
			thinking: thinking.startsWith(this.#shownThinking) ? thinking.slice(this.#shownThinking.length) : "",
		};
		this.#shownText = text;
		this.#shownThinking = thinking;
		return added;
	}
}
