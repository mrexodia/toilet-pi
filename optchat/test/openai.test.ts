// The OpenAI-compatible endpoint: request parsing, the event mapping, and whole turns over HTTP with a faux model.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall, type FauxResponseFactory, type Message } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import type { AgentEvent } from "../src/events.ts";
import type { Agent } from "../src/host.ts";
import { EventMapper, isLoopback, isTaskPrompt, lastUserInput, lastUserText, type Piece, pictureNote, savePictures, startOpenAI } from "../src/openai.ts";
import { Optchat, tree } from "../src/optchat/index.ts";
import { contentText } from "../src/optchat/memory.ts";

const context = BACKGROUND_CONTEXT;

test("the newest user message is the turn, with its pictures", () => {
	assert.equal(lastUserText([{ role: "user", content: "old" }, { role: "assistant", content: "hi" }, { role: "user", content: "new" }]), "new");
	const input = lastUserInput([
		{ role: "system", content: "s" },
		{
			role: "user",
			content: [
				{ type: "text", text: "look" },
				{ type: "image_url", image_url: { url: "data:image/png;base64,iVBO\nRw0=" } },
				{ type: "image_url", image_url: { url: "https://example.com/cat.jpg" } },
			],
		},
	]);
	assert.deepEqual(input, { text: "look", pictures: [{ mimeType: "image/png", data: "iVBORw0=" }], links: ["https://example.com/cat.jpg"] });
	assert.equal(lastUserText([{ role: "assistant", content: "x" }]), undefined);
	assert.equal(lastUserText("nope"), undefined);
});

test("pictures are saved in the inbox and named in the message", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "optchat-pictures-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const paths = await savePictures(home, [{ mimeType: "image/png", data: Buffer.from("png bytes").toString("base64") }], new Date(2027, 0, 2, 3, 4, 5));
	assert.equal(paths.length, 1);
	assert.match(paths[0]!, /^inbox\/2027-01-02\/030405-[0-9a-f]{4}-1\.png$/);
	assert.equal(await readFile(join(home, paths[0]!), "utf8"), "png bytes");
	assert.equal(pictureNote(paths, [], true), `\n\n[The user attached a picture, saved as ${paths[0]}; read the file to see it again later]`);
	assert.match(pictureNote(paths, ["https://x/y.png"], false), /can't see pictures[\s\S]*from https:\/\/x\/y\.png/);
	assert.equal(pictureNote([], [], true), "");
});

test("Open WebUI's background prompts are recognized", () => {
	assert.ok(isTaskPrompt("### Task:\nGenerate a concise, 3-5 word title"));
	assert.ok(!isTaskPrompt("Can you check my site? ### Task: later"));
	assert.ok(isLoopback("127.0.0.1") && isLoopback("localhost") && isLoopback("[::1]"));
	assert.ok(!isLoopback("0.0.0.0"));
});

const assistant = (content: unknown[], extra: Record<string, unknown> = {}) =>
	({ role: "assistant", content, stopReason: "stop", timestamp: 0, ...extra }) as never;
const entry = (message: unknown) => ({ model: [message] }) as never;

test("a run maps to reasoning, status and content, with messages joined", () => {
	const mapper = new EventMapper();
	const events: AgentEvent[] = [
		{ type: "message_start", message: assistant([{ type: "thinking", thinking: "plan" }]) },
		{ type: "message_update", changes: [{ type: "text_start", contentIndex: 1, block: { type: "text", text: "" } }, { type: "text_delta", contentIndex: 1, delta: "Checking." }] },
		{ type: "message_end", entry: entry(assistant([], { stopReason: "toolUse" })) },
		{ type: "tool_execution_start", toolCallId: "1", toolName: "bash", args: { command: "wrangler deploy" } },
		{ type: "tool_execution_end", toolCallId: "1", toolName: "bash", entry: entry({ role: "toolResult", content: [{ type: "text", text: "Deployed\nmore" }] }) },
		{ type: "message_start", message: assistant([{ type: "thinking", thinking: "ok" }]) },
		{ type: "message_update", changes: [{ type: "text_start", contentIndex: 1, block: { type: "text", text: "Done" } }] },
		{ type: "message_end", entry: entry(assistant([{ type: "thinking", thinking: "ok" }, { type: "text", text: "Done, deployed." }])) },
	];
	const pieces: Piece[] = events.flatMap((event) => mapper.map(event));
	pieces.push(...mapper.finish());
	assert.equal(mapper.content, "Checking.\n\nDone, deployed.");
	assert.equal(mapper.reasoning, "plan\n\n» bash {\"command\":\"wrangler deploy\"}\n← Deployed… (13 characters)\n\nok");
	const statuses = pieces.flatMap((p) => (p.kind === "status" ? [p.description] : []));
	assert.deepEqual(statuses, ["Running bash: wrangler deploy", "Thinking…", "Done"]);
	assert.equal((pieces.at(-1) as { done: boolean }).done, true);
});

test("a model error is shown at the end of the answer", () => {
	const mapper = new EventMapper();
	mapper.map({ type: "message_start", message: assistant([{ type: "text", text: "Partial" }]) });
	mapper.map({ type: "message_end", entry: entry(assistant([], { stopReason: "error", errorMessage: "rate limited" })) });
	const pieces = mapper.finish();
	assert.deepEqual(pieces[0], { kind: "content", text: "\n\nError: rate limited" });
	assert.equal(mapper.content, "Partial\n\nError: rate limited");
});

function text(message: Message | undefined): string {
	return message === undefined || message.role === "system" ? "" : contentText(message.content as Message["content"]);
}

/** A faux model: summaries for compactions; for turns, a thought and a `date` call, then an answer. */
function fauxModels(seen: Message[] = []) {
	const factory: FauxResponseFactory = async (transcript, options) => {
		const messages = transcript.messages;
		const last = messages[messages.length - 1];
		const body = text(last);
		if (last?.role === "user") seen.push(last);
		if (last?.role === "user" && body.includes("slow")) {
			// Hangs until the run is aborted, like a long tool call.
			await new Promise<void>((resolve) => {
				if (options?.signal?.aborted) return resolve();
				options?.signal?.addEventListener("abort", () => resolve(), { once: true });
				setTimeout(resolve, 10_000).unref();
			});
			return fauxAssistantMessage("finally", { stopReason: options?.signal?.aborted ? "aborted" : "stop" });
		}
		if (body.startsWith("Too long")) return fauxAssistantMessage("short");
		if (body.startsWith("<chat>\n") && body.includes("\nCompaction: ")) return fauxAssistantMessage(tree.cut(`S[${tree.flat(body.split("<input>\n", 2)[1] ?? "")}`.slice(0, 400)));
		if (last?.role === "toolResult") return fauxAssistantMessage("All done.");
		return fauxAssistantMessage([fauxThinking("let me check"), fauxToolCall("date", { id: 0 })], { stopReason: "toolUse" });
	};
	const faux = fauxProvider();
	faux.appendResponses(Array.from({ length: 500 }, () => factory));
	const models = createModels();
	models.setProvider(faux.provider);
	return models;
}

async function openTestAgent(t: { after: (fn: () => Promise<void>) => void }, options: { vision?: boolean } = {}) {
	const home = await mkdtemp(join(tmpdir(), "optchat-openai-"));
	const registry = createRegistry();
	Optchat.install(registry, { home });
	const seen: Message[] = [];
	const harness = await Harness.open(new MemoryStorage(), { models: fauxModels(seen), registry, onReport: () => {} }, context);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: home } });
	const optchat = new Optchat(harness, root, { home, onReport: () => {} });
	harness.resume();
	await optchat.start();
	const tasks: string[] = [];
	const agent = {
		home,
		harness,
		root,
		optchat,
		modelRuntime: {
			getModel: () => ({ id: "faux-1", input: options.vision ? ["text", "image"] : ["text"] }),
			completeSimple: async (_model: unknown, ctx: { messages: { content: string }[] }) => {
				tasks.push(ctx.messages[0]!.content);
				return { stopReason: "stop", content: [{ type: "text", text: '{"title":"Site check"}' }] };
			},
		},
	} as unknown as Agent;
	t.after(async () => {
		await optchat.stop();
		await harness.close(context);
		await rm(home, { recursive: true, force: true });
	});
	return { agent, optchat, tasks, seen, home };
}

async function post(url: string, body: unknown, key?: string): Promise<Response> {
	return fetch(`${url}/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json", ...(key === undefined ? {} : { authorization: `Bearer ${key}` }) },
		body: JSON.stringify(body),
	});
}

function parseSse(raw: string): { chunks: Record<string, unknown>[]; done: boolean; pings: number } {
	const chunks: Record<string, unknown>[] = [];
	let done = false;
	let pings = 0;
	for (const block of raw.split("\n\n")) {
		if (block === ": ping") pings++;
		else if (block === "data: [DONE]") done = true;
		else if (block.startsWith("data: ")) chunks.push(JSON.parse(block.slice(6)));
	}
	return { chunks, done, pings };
}

test("a streamed turn over HTTP: status events, reasoning, content, [DONE]", async (t) => {
	const { agent, optchat, tasks } = await openTestAgent(t);
	const server = await startOpenAI({ agent, port: 0, key: "secret", pingMs: 5 });
	t.after(() => server.close());

	assert.equal((await fetch(`${server.url}/models`)).status, 401);
	const models = await (await fetch(`${server.url}/models`, { headers: { authorization: "Bearer secret" } })).json();
	assert.equal((models as { data: { id: string }[] }).data[0]!.id, "optchat");

	const history = [{ role: "user", content: "an old message the agent already has" }, { role: "assistant", content: "old answer" }];
	const res = await post(server.url, { model: "optchat", stream: true, messages: [...history, { role: "user", content: "what day is it?" }] }, "secret");
	assert.equal(res.status, 200);
	assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
	const { chunks, done } = parseSse(await res.text());
	assert.ok(done);
	const deltas = chunks.flatMap((c) => ((c.choices as { delta: Record<string, string> }[])[0]?.delta ? [(c.choices as { delta: Record<string, string> }[])[0]!.delta] : []));
	const content = deltas.map((d) => d.content ?? "").join("");
	const reasoning = deltas.map((d) => d.reasoning_content ?? "").join("");
	assert.equal(content, "All done.");
	assert.match(reasoning, /let me check/);
	assert.match(reasoning, /» date \{"id":0\}/);
	const statuses = chunks.flatMap((c) => (c.event ? [(c.event as { data: { description: string; done: boolean } }).data] : []));
	assert.ok(statuses.some((s) => s.description.startsWith("Running date")));
	assert.deepEqual(statuses.at(-1), { description: "Done", done: true });
	assert.equal(chunks.at(-1)!.object, "chat.completion.chunk");
	assert.ok(chunks.every((c) => !JSON.stringify(c).includes("tool_calls")));

	// Only the newest message became a turn; the resent history did not.
	const transcript = await optchat.render();
	assert.ok(!transcript.includes("an old message the agent already has"));
	assert.equal(await optchat.busy(), false);

	// A non-streamed turn returns one body.
	const json = (await (await post(server.url, { messages: [{ role: "user", content: "again" }] }, "secret")).json()) as {
		choices: { message: { content: string; reasoning_content?: string } }[];
	};
	assert.equal(json.choices[0]!.message.content, "All done.");
	assert.match(json.choices[0]!.message.reasoning_content ?? "", /» date/);

	// Background prompts are answered without a turn.
	const before = await optchat.state();
	const title = (await (await post(server.url, { messages: [{ role: "user", content: "### Task:\nGenerate a title" }] }, "secret")).json()) as {
		choices: { message: { content: string } }[];
	};
	assert.equal(title.choices[0]!.message.content, '{"title":"Site check"}');
	assert.deepEqual(tasks, ["### Task:\nGenerate a title"]);
	assert.equal((await optchat.state()).count, before.count);
});

test("a non-loopback host needs a key", async (t) => {
	const { agent } = await openTestAgent(t);
	await assert.rejects(startOpenAI({ agent, host: "0.0.0.0", port: 0 }), /OPTCHAT_OPENAI_KEY/);
});

test("a message while a turn runs steers it", async (t) => {
	const { agent } = await openTestAgent(t);
	const steered: string[] = [];
	const busyAgent = { ...agent, optchat: { busy: async () => true, steer: async (text: string) => void steered.push(text) } } as unknown as Agent;
	const server = await startOpenAI({ agent: busyAgent, port: 0 });
	t.after(() => server.close());
	const res = (await (await post(server.url, { messages: [{ role: "user", content: "also check the logs" }] })).json()) as {
		choices: { message: { content: string } }[];
	};
	assert.deepEqual(steered, ["also check the logs"]);
	assert.match(res.choices[0]!.message.content, /Added to what I'm working on/);
});

test("the Stop button (the client going away) aborts the turn", async (t) => {
	const { agent, optchat } = await openTestAgent(t);
	const server = await startOpenAI({ agent, port: 0 });
	t.after(() => server.close());
	const stop = new AbortController();
	const res = await fetch(`${server.url}/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "a slow job" }] }),
		signal: stop.signal,
	});
	const reader = res.body!.getReader();
	let seen = "";
	while (!seen.includes("Thinking")) seen += new TextDecoder().decode((await reader.read()).value);
	const deadline = Date.now() + 3000;
	while (!(await optchat.busy())) {
		assert.ok(Date.now() < deadline, "the turn never started");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	stop.abort();
	while (await optchat.busy()) {
		assert.ok(Date.now() < deadline + 3000, "the turn was not aborted");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
});

for (const vision of [true, false]) {
	test(`a picture is saved, and ${vision ? "shown to a model that sees" : "only named for a model that can't see"}`, async (t) => {
		const { agent, seen, home } = await openTestAgent(t, { vision });
		const server = await startOpenAI({ agent, port: 0 });
		t.after(() => server.close());
		const png = Buffer.from("fake png").toString("base64");
		const res = (await (
			await post(server.url, { messages: [{ role: "user", content: [{ type: "text", text: "what is this?" }, { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } }] }] })
		).json()) as { choices: { message: { content: string } }[] };
		assert.equal(res.choices[0]!.message.content, "All done.");
		const [day] = await readdir(join(home, "inbox"));
		const [file] = await readdir(join(home, "inbox", day!));
		assert.equal(await readFile(join(home, "inbox", day!, file!), "utf8"), "fake png");
		const first = seen[0]!;
		assert.ok(text(first).includes(`what is this?\n\n[The user attached a picture, saved as inbox/${day}/${file}`));
		const blocks = Array.isArray(first.content) ? first.content : [];
		assert.equal(blocks.some((b) => b.type === "image"), vision);
	});
}
