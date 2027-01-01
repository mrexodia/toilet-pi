import assert from "node:assert/strict";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { lineDiff } from "../acp/diff.js";
import { AcpSession } from "../acp/session.js";
import { clean, describeTool } from "../acp/tools.js";

const agent = fileURLToPath(new URL("./fixtures/acp-agent.js", import.meta.url));

async function open(t, { env, ...options } = {}) {
  if (env) for (const [key, value] of Object.entries(env)) process.env[key] = value;
  const session = new AcpSession({ name: "fake", command: process.execPath, args: [agent], cwd: process.cwd() });
  t.after(() => session.close());
  await session.start();
  if (env) for (const key of Object.keys(env)) delete process.env[key];
  await session.open(options);
  return session;
}

const shown = (session) => session.items.map((item) => [item.type, item.type === "tool" ? item.tool.toolName : item.text]);

test("a prompt streams into one message and settles", async (t) => {
  const session = await open(t);
  assert.deepEqual(session.commands.map((command) => command.name), ["compact"]);
  const states = [];
  session.on("input", (_, state) => states.push(state));
  const prompt = session.submit({ text: "echo hello" });
  assert.equal(session.busy, true);
  assert.equal((await prompt.done).stopReason, "end_turn");
  assert.equal(session.busy, false);
  assert.deepEqual(shown(session), [["user", "echo hello"], ["assistant", "You said: hello"]]);
  assert.deepEqual(states, ["submitted", "running", "settled"]);
  assert.equal(session.title, "Chat: echo");
  assert.deepEqual(session.usage, { used: 1000, size: 100000, cost: null });
  await session.submit({ text: "think" }).done;
  assert.equal(session.items.at(-1).thinking, "Hmm.");
});

test("prompts sent while busy wait for their turn, in order", async (t) => {
  const session = await open(t);
  const slow = session.submit({ text: "slow" });
  const second = session.submit({ text: "echo two" }), third = session.submit({ text: "echo three" });
  assert.deepEqual(session.queue.map((prompt) => prompt.text), ["echo two", "echo three"]);
  assert.equal(session.abort(), true);
  assert.equal((await slow.done).stopReason, "cancelled");
  await Promise.all([second.done, third.done]);
  assert.deepEqual(shown(session).map(([, text]) => text), ["slow", "Working", "Stopped.", "echo two", "You said: two", "echo three", "You said: three"]);
});

test("queued prompts can be taken back", async (t) => {
  const session = await open(t);
  const slow = session.submit({ text: "slow" });
  session.submit({ text: "mine" });
  session.submit({ text: "from the web", source: "remote" });
  assert.deepEqual(session.unqueue("local").map((prompt) => prompt.text), ["mine"]);
  assert.deepEqual(session.queue.map((prompt) => prompt.text), ["from the web"]);
  session.abort();
  await slow.done;
});

test("agy takes a message into the running turn", async (t) => {
  const session = await open(t, { env: { FAKE_STEERS: "1" } });
  const busy = [];
  session.on("busy", (value) => busy.push(value));
  const slow = session.submit({ text: "slow" });
  await once(session, "item");
  const steer = session.submit({ text: "echo also this" });
  assert.equal(session.queue.length, 0);
  await Promise.all([slow.done, steer.done]);
  assert.deepEqual(busy, [true, false]);
  assert.equal(session.items.at(-1).text, "You said: also this");
});

test("permissions: the first answer wins", async (t) => {
  const session = await open(t);
  const prompt = session.submit({ text: "run echo hi" });
  const [entry] = await once(session, "permission");
  assert.match(entry.key, /^[a-km-z]{5}$/);
  assert.deepEqual(entry.tool.args, { command: "echo hi" });
  assert.equal(session.answerPermission(entry.key, "nonsense"), false);
  assert.equal(session.answerPermission(entry.key, "allow", "remote"), true);
  assert.equal(session.answerPermission(entry.key, "deny"), false);
  await prompt.done;
  const tool = session.items.find((item) => item.type === "tool");
  assert.deepEqual([tool.done, tool.tool.text, tool.tool.isError], [true, "hi", false]);
  assert.equal(session.items.at(-1).text, "Ran it.");
});

test("questions: the first answers win, and stopping withdraws them", async (t) => {
  const session = await open(t);
  const last = () => session.items.findLast((item) => item.type === "assistant").text;
  const first = session.submit({ text: "ask two" });
  const [entry] = await once(session, "form");
  const [colours, pet] = entry.fields;
  assert.equal(session.answerForm(entry.key, new Map([[colours.id, { picked: [colours.options[1]], text: "green" }], [pet.id, null]]), "remote"), true);
  assert.equal(session.answerForm(entry.key, null), false);
  await first.done;
  assert.equal(last(), 'Got {"action":"accept","content":{"q1":["2"],"q1_other":"green"}}');

  const second = session.submit({ text: "ask two" });
  const [next] = await once(session, "form");
  session.answerForm(next.key, new Map(next.fields.map((field) => [field.id, null])));
  await second.done;
  assert.equal(last(), 'Got {"action":"decline"}');

  const third = session.submit({ text: "ask one" });
  await once(session, "form");
  const closed = once(session, "form_closed");
  session.abort();
  assert.equal((await closed)[2], "abort");
  assert.deepEqual(await third.done, { stopReason: "cancelled" });
  assert.equal(session.forms.size, 0);

  await session.submit({ text: "ask url" }).done;
  assert.equal(last(), 'Got {"action":"error -32602"}');
});

test("stopping answers open permissions with cancelled", async (t) => {
  const session = await open(t);
  const prompt = session.submit({ text: "run rm" });
  const [entry] = await once(session, "permission");
  const closed = once(session, "permission_closed");
  session.abort();
  assert.deepEqual((await closed).slice(0, 2), [entry, null]);
  assert.equal((await prompt.done).stopReason, "cancelled");
  assert.equal(session.items.find((item) => item.type === "tool").done, true);
});

test("plans, errors and a crashed agent", async (t) => {
  const session = await open(t);
  await session.submit({ text: "plan" }).done;
  assert.equal(session.items.find((item) => item.type === "plan").text, "✓ one\n✓ two");
  await assert.rejects(session.submit({ text: "fail" }).done, /Model exploded/);
  assert.deepEqual([session.items.at(-1).level, session.items.at(-1).text], ["error", "Model exploded"]);
  const closed = once(session, "closed");
  await assert.rejects(session.submit({ text: "crash" }).done);
  assert.deepEqual(await closed, [{ expected: false }]);
  assert.match(session.stderr, /out of cheese/);
  assert.equal(session.busy, false);
});

test("model, thinking level and mode", async (t) => {
  const session = await open(t);
  assert.deepEqual(session.configuration(), { provider: "fake", modelId: "alpha", thinkingLevel: "low" });
  assert.deepEqual(session.models().map((model) => [model.id, model.thinkingLevels]), [["alpha", ["low", "high"]], ["beta", ["low"]]]);
  await session.configure({ model: "alpha-high", mode: "PLAN" });
  assert.deepEqual(session.configuration(), { provider: "fake", modelId: "alpha", thinkingLevel: "high" });
  assert.equal(session.current("mode").value, "plan");
  await assert.rejects(session.configure({ model: "gamma" }), /has no model "gamma". Available: alpha, beta/);
});

test("an earlier conversation loads with its history, and a failed load keeps the current one", async (t) => {
  const session = await open(t);
  await session.submit({ text: "echo now" }).done;
  const { sessionId } = session;
  await assert.rejects(session.open({ sessionId: "missing" }), /Session not found/);
  assert.equal(session.sessionId, sessionId);
  assert.equal(session.items.length, 2);
  const [saved] = await session.list();
  await session.open({ sessionId: saved.sessionId });
  assert.deepEqual(shown(session), [["user", "earlier question"], ["assistant", "earlier answer"]]);
  assert.equal(session.title, "Earlier chat");
});

test("a missing agent gets a clear error", async () => {
  const session = new AcpSession({ name: "nope", command: "toilet-pi-no-such-agent", args: [], cwd: process.cwd() });
  await assert.rejects(session.start(), /toilet-pi-no-such-agent/);
});

test("line diffs number lines like Pi and skip what is far away", () => {
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`);
  const changed = [...lines];
  changed[9] = "changed";
  changed.splice(19, 1);
  const { diff, firstChangedLine, added, removed } = lineDiff(lines.join("\n"), changed.join("\n"), 1);
  assert.equal(diff, "  9 line 9\n-10 line 10\n+10 changed\n 11 line 11\n    ...\n 19 line 19\n-20 line 20");
  assert.deepEqual([firstChangedLine, added, removed], [10, 1, 2]);
  assert.equal(lineDiff("same", "same").diff, "");
});

test("tool calls use Pi's names, and agent text cannot control the terminal", () => {
  const edit = describeTool({ kind: "edit", status: "completed", content: [{ type: "diff", path: "/C:/w/a.txt", oldText: "a\n", newText: "b\n" }] });
  assert.deepEqual([edit.toolName, edit.args.path, edit.details.diff], ["edit", "C:\\w\\a.txt", "-1 a\n+1 b"]);
  const write = describeTool({ kind: "edit", status: "completed", content: [{ type: "diff", path: "/w/a.txt", newText: "a\n" }] });
  assert.deepEqual([write.toolName, write.args], ["write", { path: "/w/a.txt", content: "a\n" }]);
  assert.equal(describeTool({ kind: "execute", rawInput: { command: "x" }, status: "completed", rawOutput: { output: "bad", exit_code: 2 } }).isError, true);
  assert.equal(describeTool({ kind: "search", title: "Search \x1b[31mred" }).toolName, "Search red");
  assert.equal(clean("a\x1b]0;title\x07b\x1b[2Jc\r\nd\x07"), "abc\nd");
});
