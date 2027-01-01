/** Small helpers for showing the agent's events, shared by the terminal printer and the OpenAI endpoint. */

import type { EntryRecord } from "@earendil-works/pi-durable";
import { contentText } from "./optchat/memory.ts";

/** The first line of a tool result, at most 200 characters, with the full length when it was cut. */
export function resultHead(entry: EntryRecord | undefined): string {
	const message = entry?.model?.[0];
	if (message === undefined || message.role !== "toolResult") return "";
	const text = contentText(message.content);
	const head = text.trim().split("\n")[0]!.slice(0, 200);
	return head + (text.length > head.length ? `… (${text.length} characters)` : "");
}
