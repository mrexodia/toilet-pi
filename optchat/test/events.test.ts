import assert from "node:assert/strict";
import { test } from "node:test";
import { EventDiffer } from "../src/events.ts";

const view = (entries: unknown[], live: Record<string, unknown> = {}, agent: unknown = { thinkingLevel: "low" }) =>
	({ entries, docs: { "pi.live": live, "pi.agent": agent } }) as never;
const user = { id: 1, model: [{ role: "user", content: "hi", timestamp: 0 }] };
const call = { id: 2, model: [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }], stopReason: "toolUse" }] };
const result = { id: 3, model: [{ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "a.txt" }] }] };
const answer = { id: 4, model: [{ role: "assistant", content: [{ type: "text", text: "One file." }], stopReason: "stop" }] };
const run = { taskId: 9, inputs: [5], turns: 0 };

test("successive views become the old event stream, in order", async () => {
	const looked: unknown[] = [];
	const differ = new EventDiffer(view([]), async (id) => (looked.push(id), { id, type: "input" }) as never);
	const types = async (v: unknown) => (await differ.next(v as never)).map((e) => e.type);

	assert.deepEqual(await types(view([user], { run })), ["submission", "run_start", "message_end"]);
	assert.deepEqual(looked, [5]);
	const partial = { role: "assistant", content: [{ type: "text", text: "Look" }] };
	assert.deepEqual(await types(view([user], { run, generation: { attempt: 1, message: partial } })), ["message_start"]);
	assert.deepEqual(
		await types(view([user], { run, generation: { attempt: 1, message: { ...partial, content: [{ type: "text", text: "Looking" }] } } })),
		["message_update"],
	);
	// The call is appended and its tool starts in the same change: the tool's args come from the call.
	const events = await differ.next(view([user, call], { run, tools: [{ callId: "c1", name: "bash", status: "running" }] }));
	assert.deepEqual(events.map((e) => e.type), ["tool_execution_start", "message_end"]);
	assert.deepEqual((events[0] as { args: unknown }).args, { command: "ls" });
	const done = await differ.next(view([user, call, result], { run, tools: [{ callId: "c1", name: "bash", status: "done", entry: 3 }] }));
	assert.deepEqual(done.map((e) => e.type), ["message_end", "tool_execution_end"]);
	assert.equal((done[1] as { entry?: { id: number } }).entry?.id, 3);
	assert.deepEqual(
		await types(view([user, call, result], { run, generation: { attempt: 2, retry: { from: 0, at: 5, error: "overloaded" } } })),
		["auto_retry_start"],
	);
	assert.deepEqual(await types(view([user, call, result, answer], {}, { thinkingLevel: "high" })), ["message_end", "agent_changed", "run_end"]);
	assert.deepEqual(await types(view([user, call, result, answer], { runFailure: { taskId: 10, inputs: [6], reason: "aborted" } }, { thinkingLevel: "high" })), ["task_failed"]);
});

test("a run that ends and another that starts within one change still end and start", async () => {
	const differ = new EventDiffer(view([], { run: { ...run, first: 1 } }), async () => undefined);
	const events = await differ.next(view([], { run: { taskId: 11, inputs: [7], turns: 0, first: 8 } }));
	assert.deepEqual(events.map((e) => e.type), ["run_end", "run_start"]);
});
