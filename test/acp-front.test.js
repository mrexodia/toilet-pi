import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { WebSocketServer } from "ws";
import { parseAcpArgs } from "../acp/main.js";
import { RpcPeer } from "../acp/rpc.js";
import { EditorFront } from "../acp/stdio.js";

const agent = fileURLToPath(new URL("./fixtures/acp-agent.js", import.meta.url));
const cli = fileURLToPath(new URL("../cli/toilet-pi.js", import.meta.url));

/** An editor in front of our front, and a stand-in for the Toilet-Pi server behind it. */
async function fixture(t) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const connected = once(server, "connection");
  const toFront = new PassThrough(), fromFront = new PassThrough();
  const front = new EditorFront({
    input: toFront, output: fromFront, agent: { name: "fake", command: process.execPath, args: [agent], cwd: process.cwd() }, settings: { effort: "high" },
    hub: { url: `ws://127.0.0.1:${server.address().port}/ws?token=x` }, log: () => {},
  });
  t.after(async () => {
    await front.stop(0);
    for (const client of server.clients) client.terminate();
    server.close();
  });
  const editor = new RpcPeer(fromFront, toFront);
  const seen = [];
  const waiters = [];
  const note = (entry) => {
    seen.push(entry);
    for (const waiter of [...waiters]) if (waiter.check(entry)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(entry); }
  };
  const until = (check) => new Promise((resolve) => { const found = seen.find(check); if (found) resolve(found); else waiters.push({ check, resolve }); });
  editor.onNotification = (method, params) => note([method, params.update?.sessionUpdate ?? params.requestId, params.update?.content?.text]);
  await editor.request("initialize", { protocolVersion: 1, clientInfo: { name: "editor", version: "1" }, clientCapabilities: {} });
  const opening = editor.request("session/new", { cwd: process.cwd(), mcpServers: [] }).then((result) => { note(["opened"]); return result; });
  const { sessionId, configOptions } = await opening;
  assert.equal(configOptions.find((option) => option.id === "thought_level").currentValue, "high");
  const [socket] = await connected;
  let inputs = 0;
  const web = (text) => socket.send(JSON.stringify({ type: "input", sessionGuid: `acp-${sessionId}`, text, inputId: `web-${++inputs}` }));
  return { editor, sessionId, seen, until, web, prompt: (text) => editor.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }) };
}

test("an editor is not offered sign-ins that need the agent's own command", async (t) => {
  process.env.FAKE_LOGIN = "never-created";
  const toFront = new PassThrough(), fromFront = new PassThrough();
  const front = new EditorFront({ input: toFront, output: fromFront, agent: { name: "fake", command: process.execPath, args: [agent], cwd: process.cwd() }, settings: {}, hub: null, log: () => {} });
  t.after(async () => { delete process.env.FAKE_LOGIN; await front.stop(0); });
  const { authMethods } = await new RpcPeer(fromFront, toFront).request("initialize", { protocolVersion: 1, clientCapabilities: { auth: { terminal: true } } });
  assert.deepEqual(authMethods.map((method) => method.id), ["browser", "stuck", "broken", "later"]);
});

test("known agents are commands of their own", async () => {
  for (const args of [["agy", "--help"], ["acp", "--help"], ["acp"]]) {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    child.stdout.on("data", (data) => { output += data; });
    assert.equal((await once(child, "close"))[0], 0);
    assert.match(output, /^Usage: toilet-pi AGENT/);
  }
});

test("a response is handled before the messages that arrive with it", async () => {
  const input = new PassThrough();
  const peer = new RpcPeer(input, new PassThrough());
  const order = [];
  peer.onNotification = (method) => order.push(method);
  const request = peer.request("session/new", {}).then(async (result) => { await null; await null; order.push(result.sessionId); });
  input.write('{"method":"before"}\n{"id":1,"result":{"sessionId":"s"}}\n{"method":"after"}\n');
  await request;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(order, ["before", "s", "after"]);
});

test("the editor's own turns pass through, and further conversations stay separate", async (t) => {
  const { editor, prompt, seen } = await fixture(t);
  const other = await editor.request("session/new", { cwd: process.cwd(), mcpServers: [] });
  assert.deepEqual(await editor.request("session/prompt", { sessionId: other.sessionId, prompt: [{ type: "text", text: "x" }] }), { stopReason: "end_turn" });
  seen.length = 0;
  assert.deepEqual(await prompt("echo hi"), { stopReason: "end_turn" });
  assert.deepEqual(seen.filter(([, kind]) => kind === "agent_message_chunk").map(([, , text]) => text), ["You said: ", "hi"]);
  assert.equal(seen.some(([, kind]) => kind === "user_message_chunk"), false);
});

test("a message from the web becomes a turn in the editor", async (t) => {
  const { web, seen, until } = await fixture(t);
  web("echo from my phone");
  await until(([method]) => method === "_qwencode/end_turn");
  const turn = seen.slice(seen.findIndex(([, kind]) => kind === "user_message_chunk"));
  assert.deepEqual(turn.map(([method, kind, text]) => (kind ? (text ?? kind) : method)), [
    "echo from my phone", "_qwencode/start_turn", "You said: ", "from my phone", "usage_update", "session_info_update", "_qwencode/end_turn",
  ]);
});

test("a permission answered on the web closes in the editor, and the other way around", async (t) => {
  const { editor, prompt, web, until } = await fixture(t);
  const asked = [];
  let answer = () => new Promise(() => {});
  editor.onRequest = (method, params, id) => { asked.push([method, params.options.length, id]); return answer(); };
  const first = prompt("run one");
  while (asked.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  web("yes");
  await until(([method, id]) => method === "$/cancel_request" && id === asked[0][2]);
  assert.equal((await first).stopReason, "end_turn");
  answer = () => ({ outcome: { outcome: "selected", optionId: "deny" } });
  await prompt("run two");
  await until(([, , text]) => text === "Not run.");
  assert.equal(asked.length, 2);
});

test("questions go to the editor", async (t) => {
  const { editor, prompt, until } = await fixture(t);
  editor.onRequest = (method, params) => {
    assert.deepEqual([method, params.mode], ["elicitation/create", "form"]);
    return { action: "accept", content: { q2: "1" } };
  };
  await prompt("ask two");
  await until(([, , text]) => text === 'Got {"action":"accept","content":{"q2":"1"}}');
});

test("stopping in the editor cancels the turn", async (t) => {
  const { editor, prompt, sessionId, until } = await fixture(t);
  const slow = prompt("slow"), queued = prompt("echo never");
  await until(([, , text]) => text === "Working");
  editor.notify("session/cancel", { sessionId });
  assert.deepEqual([(await slow).stopReason, (await queued).stopReason], ["cancelled", "cancelled"]);
});

test("the command is an ACP agent when its stdin and stdout are pipes", async () => {
  const child = spawn(process.execPath, [cli, "acp", "--no-hub", "--", process.execPath, agent], { stdio: ["pipe", "pipe", "inherit"] });
  const editor = new RpcPeer(child.stdout, child.stdin);
  assert.equal((await editor.request("initialize", { protocolVersion: 1 })).agentInfo.name, "fake");
  child.stdin.end();
  assert.deepEqual(await once(child, "exit"), [0, null]);
});

test("arguments", () => {
  const parse = (line) => parseAcpArgs(line.split(" "));
  const agy = (...args) => parseAcpArgs(args, "agy");
  assert.deepEqual([agy().agent.command, agy().agent.args, agy().label], ["agy", ["acp", "--dangerously-skip-permissions"], "toilet-pi agy"]);
  assert.deepEqual(agy("-c", "--", "--sandbox").agent.args, ["acp", "--dangerously-skip-permissions", "--sandbox"]);
  assert.deepEqual([parse("-- agy acp").agent.name, parse("-- agy acp").agent.args], ["agy", ["acp"]]);
  assert.deepEqual([agy("-r").pick, agy("-r", "abc").resume, agy("-r", "--mode", "plan").settings.mode], [true, "abc", "plan"]);
  assert.deepEqual([parse("-- C:/x/tool.exe --acp").agent.name, parse("-- C:/x/tool.exe --acp").agent.args], ["tool", ["--acp"]]);
  assert.equal(parse("-c -- my-agent --model x").latest, true);
  assert.deepEqual(parse("-c -- my-agent --model x").agent.args, ["--model", "x"]);
  assert.throws(() => parse("agy"), /Use: toilet-pi agy/);
  assert.throws(() => parse("gemini --acp"), /--acp/);
  assert.throws(() => parse("gemini"), /toilet-pi acp -- gemini/);
  assert.throws(() => parse("-c"), /after "--"/);
  assert.throws(() => agy("extra"), /Unexpected argument: extra/);
  assert.throws(() => agy("--yolo"), /--yolo/);
  assert.throws(() => agy("-c", "-r"), /either/);
  assert.throws(() => agy("--headless", "--no-hub"), /--headless/);
});
