import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { OpenCodeToiletPiAdapter } from "../opencode/server/adapter.js";
import guiBundle from "../opencode/gui.cjs";
import tui from "../opencode/tui.ts";
import { startTabReporter } from "../opencode/tabs.js";
import {
  MAX_TEXT_BYTES,
  boundedEntryId,
  boundedText,
  readHistoryPage,
  sanitizeOpenCodeHistory,
  sanitizeOpenCodeMessage,
  sanitizeStructuredData,
} from "../opencode/server/history.js";

class FakeSocket extends EventEmitter {
  readyState = 0;
  sent = [];

  send(value) {
    this.sent.push(JSON.parse(value));
  }

  open() {
    this.readyState = 1;
    this.emit("open");
  }

  ping() {}

  close(_code, reason = "") {
    this.readyState = 3;
    this.emit("close", 1000, Buffer.from(reason));
  }

  terminate() {
    this.readyState = 3;
    this.emit("close", 1006, Buffer.from(""));
  }
}

const projectDir = path.resolve("project");

function session(overrides = {}) {
  return {
    id: "ses_test",
    title: "OpenCode test",
    location: { directory: projectDir },
    model: { providerID: "openai", id: "gpt-test", variant: "high" },
    cost: 0.25,
    tokens: { input: 123 },
    time: { created: 1, updated: 2, idle: 2 },
    ...overrides,
  };
}

function contextFixture() {
  const prompts = [];
  const interrupts = [];
  const updates = [];
  const switches = [];
  const permissionReplies = [];
  const permissions = [];
  let current = session();
  const messages = [{
    id: "msg_user",
    type: "user",
    time: { created: 1 },
    text: "hello",
  }];
  const context = {
    location: { directory: projectDir },
    session: {
      list: async ({ archived }) => {
        assert.equal(archived, false);
        return { data: [current], cursor: {} };
      },
      get: async () => current,
      context: async () => messages,
      prompt: async (input) => {
        prompts.push(input);
        messages.push({ type: "user", id: input.id, text: input.text, metadata: input.metadata, time: { created: 9 } });
        return { id: input.id };
      },
      interrupt: async (input) => interrupts.push(input),
      update: async (input) => updates.push(input),
      switchModel: async (input) => {
        switches.push(input);
        current = { ...current, model: input.model };
      },
      create: async ({ location }) => session({
        id: "ses_created",
        title: "",
        location,
      }),
    },
    model: {
      list: async () => ({
        data: [{
          providerID: "openai",
          id: "gpt-test",
          name: "GPT Test",
          variants: [{ id: "low" }, { id: "high" }, { id: "custom" }],
        }],
      }),
    },
    permission: {
      list: async () => permissions,
      reply: async (input) => permissionReplies.push(input),
    },
    event: {
      subscribe: ({ signal }) => ({
        async *[Symbol.asyncIterator]() {
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        },
      }),
    },
  };
  return {
    context,
    prompts,
    interrupts,
    updates,
    switches,
    permissionReplies,
    permissions,
    messages,
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function connectedFixture(t, fixture = contextFixture(), options = {}) {
  const sockets = [];
  const adapter = new OpenCodeToiletPiAdapter(fixture.context, {
    loadConfig: async () => ({ serverUrl: "ws://hub.test/ws", token: "secret" }),
    checkDirectory: async () => true,
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    log() {},
    ...options,
  });
  await adapter.start();
  t.after(() => adapter.stop());
  await adapter.setOpenTabs("terminal", ["ses_test"]);
  const [socket] = sockets;
  socket.open();
  await tick();
  return { adapter, bridge: adapter.bridges.get("ses_test"), socket, sockets, fixture };
}

test("OpenCode history projects user, assistant, reasoning and tool results", () => {
  const projected = sanitizeOpenCodeMessage({
    id: "msg_assistant",
    type: "assistant",
    time: { created: 10 },
    finish: "stop",
    content: [
      { type: "reasoning", text: "thinking" },
      { type: "text", text: "answer" },
      {
        type: "tool",
        id: "call_1",
        name: "read",
        time: { created: 2, ran: 3, completed: 8 },
        state: {
          status: "completed",
          input: { path: "README.md" },
          content: [{ type: "text", text: "contents" }],
        },
      },
    ],
  });
  assert.deepEqual(projected.map((entry) => entry.role), ["assistant", "toolResult"]);
  assert.equal(projected[0].text, "answer");
  assert.equal(projected[0].thinkingText, "thinking");
  assert.equal(projected[1].toolName, "read");
  assert.equal(projected[1].text, "contents");

  assert.deepEqual(sanitizeOpenCodeMessage({
    id: "msg_interrupted",
    type: "assistant",
    time: { created: 11 },
    finish: "error",
    content: [],
    error: { type: "MessageAbortedError", message: "Step interrupted" },
  }), [{
    entryId: "msg_interrupted",
    role: "assistant",
    timestamp: 11,
    text: "[aborted]",
    thinkingText: undefined,
    stopReason: "aborted",
  }]);

  const bounded = sanitizeOpenCodeHistory(Array.from({ length: 20 }, (_, index) => ({
    id: `msg_${index}`,
    type: "user",
    time: { created: index },
    text: "x".repeat(100),
  })), 500);
  assert(bounded.length < 20);
  assert.equal(bounded.at(-1).entryId, "msg_19");
});

test("OpenCode adapter mirrors a session and dispatches tracked native prompts", async () => {
  const fixture = contextFixture();
  const sockets = [];
  const adapter = new OpenCodeToiletPiAdapter(fixture.context, {
    hostId: "host",
    hostname: "machine",
    loadConfig: async () => ({ serverUrl: "ws://hub.test/ws", token: "secret" }),
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    log() {},
  });
  await adapter.start();
  assert.equal(sockets.length, 0);
  await adapter.setOpenTabs("terminal", ["ses_test"]);
  assert.equal(sockets.length, 1);
  sockets[0].open();
  await tick();

  const hello = sockets[0].sent.find((message) => message.type === "hello");
  assert.equal(hello.sessionGuid, "ses_test");
  assert.equal(hello.cwd, projectDir);
  assert.equal(hello.configuration.thinkingLevel, "high");
  assert(hello.capabilities.includes("agent_settled_v1"));
  assert.deepEqual(hello.history.map((message) => message.text), ["hello"]);

  sockets[0].emit("message", Buffer.from(JSON.stringify({
    type: "control_command",
    requestId: "request",
    operation: "send",
    sessionGuid: "ses_test",
    inputId: "input-1",
    mode: "followUp",
    text: "from the phone",
  })));
  await tick();
  assert.equal(fixture.prompts.length, 1);
  assert.equal(fixture.prompts[0].id, "msg_toilet_pi_input-1");
  assert.equal(fixture.prompts[0].delivery, "queue");
  assert.equal(fixture.prompts[0].metadata.toiletPiInputId, "input-1");

  const bridge = adapter.bridges.get("ses_test");
  await bridge.handleEvent({
    type: "session.execution.started",
    created: 9,
    data: { sessionID: "ses_test" },
  });
  await bridge.handleEvent({
    type: "session.inbox.delivered",
    created: 10,
    data: { sessionID: "ses_test", inboxID: "msg_toilet_pi_input-1" },
  });
  await bridge.handleEvent({
    type: "session.execution.succeeded",
    created: 20,
    data: { sessionID: "ses_test" },
  });
  const states = sockets[0].sent
    .filter((message) => message.type === "session_event" &&
      message.event.type === "input_status")
    .map((message) => message.event.input.state);
  assert.deepEqual(states, ["submitted", "running", "settled"]);
  const delivered = sockets[0].sent.find(({ event }) => event?.message?.entryId === fixture.prompts[0].id);
  assert.equal(delivered.event.message.remoteInputId, "input-1");
  assert.equal(delivered.event.message.text, "from the phone");

  await adapter.stop();
});

test("delivery promotes the admitted text even when active context does not contain the prompt", async (t) => {
  const { bridge, socket, fixture } = await connectedFixture(t);
  await bridge.handleEvent({ type: "session.execution.started", data: {} });
  await bridge.handleEvent({ type: "session.inbox.delivered", data: { inboxID: "msg_user" } });
  for (const [inputId, outcome] of [["from-browser", "delivered"], ["cancel-me", "cancelled"]]) {
    await bridge.handleServerMessage({ type: "input", inputId, text: inputId });
    const data = { inboxID: `msg_toilet_pi_${inputId}`, item: {
      type: "user", payload: { text: `${inputId} after admission`, metadata: { toiletPiInputId: inputId } },
    } };
    await bridge.handleEvent({ type: "session.inbox.enqueued", data });
    fixture.messages.length = 0;
    await bridge.handleEvent({ type: `session.inbox.${outcome}`, data });
  }
  const events = socket.sent.map(m => m.event).filter(Boolean);
  assert.deepEqual(events.filter(e => e.queuedInput).map(e => e.queuedInput.inputId), ["from-browser", "cancel-me"]);
  assert.deepEqual(events.filter(e => e.type === "queued_input_remove").map(e => e.inputId),
    ["msg_user", "from-browser", "cancel-me"]);
  assert.deepEqual(events.filter(e => e.message).map(e => e.message.text), ["hello", "from-browser after admission"]);
  assert.equal(events.find(e => e.message?.entryId === "msg_toilet_pi_from-browser").message.remoteInputId, "from-browser");
});

test("launch rejects disabled and mismatched runtimes and keeps the remotely launched session without a tab", async (t) => {
  const previous = process.env.TOILET_PI_DISABLE_LAUNCH;
  t.after(() => {
    if (previous === undefined) delete process.env.TOILET_PI_DISABLE_LAUNCH;
    else process.env.TOILET_PI_DISABLE_LAUNCH = previous;
  });
  const command = { type: "start_background_session", cwd: projectDir, createNew: true, requestId: "launch" };
  process.env.TOILET_PI_DISABLE_LAUNCH = "1";
  const disabled = await connectedFixture(t);
  assert(!disabled.socket.sent[0].capabilities.includes("launch_new_v1"));
  await disabled.bridge.handleServerMessage(command);
  assert.equal(disabled.socket.sent.at(-1).status, "error");
  assert.equal(disabled.sockets.length, 1);

  delete process.env.TOILET_PI_DISABLE_LAUNCH;
  const { bridge, adapter, fixture, socket, sockets } = await connectedFixture(t);
  await bridge.handleServerMessage({ ...command, runtime: "pi" });
  assert.equal(socket.sent.at(-1).status, "error");
  assert.equal(sockets.length, 1);
  fixture.context.session.create = async ({ metadata, location }) => {
    const child = session({ id: "ses_child", location, metadata });
    fixture.context.session.get = async () => child;
    await adapter.handleEvent({ type: "session.created", data: { sessionID: child.id, location } });
    return child;
  };
  await bridge.handleServerMessage(command);
  assert.equal(sockets.length, 2);
  sockets[1].open();
  await tick();
  assert.equal(sockets[1].sent[0].launchRequestId, command.requestId);
  await adapter.setOpenTabs("terminal", []);
  assert.deepEqual([...adapter.bridges.keys()], ["ses_child"]);
});

test("a session stays live until its last window closes or expires; closing does not archive", async (t) => {
  const { adapter, fixture, socket } = await connectedFixture(t);
  await adapter.setOpenTabs("desktop", ["ses_test"]);
  await adapter.setOpenTabs("terminal", []);
  assert.equal(socket.readyState, 1);
  adapter.expireWindows(Date.now() + 180_000);
  assert.equal(socket.readyState, 3);
  assert.equal(adapter.bridges.size, 0);
  assert.deepEqual(fixture.updates, []);

  let finishRead;
  fixture.context.session.get = () => new Promise(resolve => { finishRead = resolve; });
  const opening = adapter.setOpenTabs("desktop", ["ses_test"]);
  await adapter.setOpenTabs("desktop", []);
  finishRead(session());
  await opening;
  assert.equal(adapter.bridges.size, 0);
});

test("only explicit remote launches are restored from history, not inherited metadata on subagents", async (t) => {
  const { context } = contextFixture();
  const metadata = { toiletPiLaunchRequestId: "launch" };
  context.session.list = async () => ({ data: [
    session({ id: "ordinary" }), session({ id: "remote", metadata }),
    session({ id: "subagent", parentID: "remote", metadata }),
  ] });
  const adapter = new OpenCodeToiletPiAdapter(context, { loadConfig: async () => null });
  await adapter.start();
  t.after(() => adapter.stop());
  assert.deepEqual([...adapter.bridges.keys()], ["remote"]);
  await adapter.handleEvent({ type: "session.archived", data: { sessionID: "remote" } });
  assert.equal(adapter.bridges.size, 0);
});

test("Desktop and TUI report open tabs to the owning locations and release them on cleanup", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const reports = [];
  const client = { rpc: () => ({ openTabs: async (report, { location }) => {
    reports.push({ ...report, directory: location.directory });
    return true;
  } }) };
  const location = { directory: "/one" };
  const second = { directory: "/two" };
  let tabs = [
    { session: { server: { id: "local", client }, location, id: "a" } },
    { session: { server: { id: "remote", client }, location: second, id: "b" } },
    { session: undefined },
  ];
  const stopDesktop = guiBundle.default.setup({ tabs: { list: () => tabs } });
  let enabled = true;
  const stopTerminal = tui.setup({
    location, client, keymap: { layer() {} },
    data: { session: { get: () => ({ location }) } },
    ui: {
      router: { current: () => ({ type: "session", sessionID: "a" }) },
      tabs: { enabled: () => enabled, list: () => [{ sessionID: "a", active: true }, { sessionID: "background" }] },
    },
  });
  await tick();
  assert.deepEqual(reports.map(r => [r.directory, r.sessionIDs]), [
    ["/one", ["a"]], ["/two", ["b"]], ["/one", ["a", "background"]],
  ]);
  assert.notEqual(reports[0].windowID, reports[2].windowID);
  reports.length = 0;
  tabs = tabs.slice(1);
  enabled = false;
  t.mock.timers.tick(1000);
  await tick();
  assert.deepEqual(reports.map(r => [r.directory, r.sessionIDs]), [["/one", []], ["/one", ["a"]]]);
  reports.length = 0;
  await Promise.all([stopTerminal(), stopDesktop()]);
  assert.deepEqual(reports.map(r => r.sessionIDs), [[], []]);
});

test("CLI history pages the active context, omits tool details and reports text loss", async (t) => {
  const rows = Array.from({ length: 800 }, (_, i) => ({ type: "user", id: `msg_${i}`, text: String(i) }));
  rows[400] = { type: "compaction", id: "msg_400", status: "completed", summary: "summary" };
  rows[600] = {
    type: "assistant", id: "msg_600", finish: "tool-calls", content: [{
      type: "tool", name: "write", id: "call", state: {
        status: "completed", input: { content: "x".repeat(2 ** 20) }, content: [{ type: "text", text: "wrote file" }],
      },
    }],
  };
  const { bridge, socket, fixture } = await connectedFixture(t);
  fixture.context.session.context = async ({ sessionID }) => {
    assert.equal(sessionID, "ses_test");
    return rows.slice(400);
  };
  await bridge.handleServerMessage({ type: "control_command", operation: "history", sessionGuid: "ses_test", last: 800 });
  const page = socket.sent.at(-1).data.history;
  assert.equal(page.messages.length, 400);
  assert.equal(page.complete, false);
  assert.equal(page.truncated, false);
  assert.equal(page.hasMore, false);
  assert.equal(page.messages[200].args, undefined);
  assert.equal(page.messages[200].text, "wrote file");
  assert.equal(page.messages[200].entryId, "msg_600:call");
  const next = readHistoryPage(rows, { since: "msg_600:call", last: 1 });
  assert.equal(next.nextCursor, "msg_601");
  assert.equal(next.hasMore, true);
  rows.at(-1).text = "long ".repeat(12000);
  const tail = readHistoryPage(rows, { last: 1 });
  assert.equal(tail.truncated, true);
  assert.equal(tail.complete, false);
  assert.match(tail.messages.at(-1).text, /truncated/);
  await bridge.handleServerMessage({ type: "control_command", operation: "history", sessionGuid: "ses_test", since: "msg_399" });
  assert.equal(socket.sent.at(-1).error.code, "cursor_not_found");
});

test("the web pages earlier messages with tool details, up to the last compaction", async (t) => {
  const { bridge, socket, fixture } = await connectedFixture(t);
  assert(socket.sent.find((message) => message.type === "hello").capabilities.includes("history_before_v1"));
  const text = "x".repeat(40_000);
  let rows = Array.from({ length: 150 }, (_, i) => ({ type: "user", id: `msg_${i}`, text: `${i} ${text}` }));
  rows[1] = { type: "assistant", id: "msg_1", finish: "tool-calls", content: [{ type: "reasoning", text: "hm" }, { type: "tool", name: "read", id: "call", state: { status: "completed", input: { path: "a" }, content: [] } }] };
  fixture.context.session.context = async () => rows;
  await bridge.sendHello();
  const hello = socket.sent.findLast((message) => message.type === "hello");
  assert.equal(hello.historyPartial, true);
  const load = async () => {
    let held = hello.history;
    let page;
    do {
      await bridge.handleServerMessage({ type: "control_command", operation: "history", sessionGuid: "ses_test", before: held[0].entryId, last: 200 });
      page = socket.sent.at(-1).data.history;
      held = [...page.messages, ...held];
    } while (page.hasMore);
    return { held, page };
  };
  const { held, page } = await load();
  assert.deepEqual(held.map((row) => row.entryId), rows.flatMap((row) => row.id === "msg_1" ? ["msg_1", "msg_1:call"] : [row.id]));
  assert.equal(held[1].thinkingText, "hm");
  assert.deepEqual(held[2].args, { path: "a" });
  assert.equal(page.complete, true);
  rows = [{ type: "compaction", id: "msg_c", status: "completed", summary: "s" }, ...rows];
  assert.equal((await load()).page.complete, false);
});

test("tool and manual shell completions publish command, output and duration exactly once", async (t) => {
  const { bridge, socket, fixture } = await connectedFixture(t);
  const data = { id: "call", assistantMessageID: "msg_step" };
  const args = { command: "npm install" };
  const output = "added 5 packages, and changed 1 package in 8s";
  const content = [{ type: "text", text: output }];
  await bridge.handleEvent({ type: "session.tool.input.started", created: 1, data: { ...data, name: "shell" } });
  await bridge.handleEvent({ type: "session.tool.called", created: 2, data: { ...data, input: args } });
  await bridge.handleEvent({ type: "session.tool.success", created: 8702, data: { ...data, content } });
  fixture.messages.push({
    type: "assistant", id: "msg_step", finish: "tool-calls",
    content: [{ type: "tool", id: "call", name: "shell", state: { status: "completed", input: args, content } }],
  });
  await bridge.handleEvent({ type: "session.step.ended", data });
  const shell = { id: "sh_manual", ...args, status: "exited", exit: 0, time: { started: 2, completed: 8702 } };
  await bridge.handleEvent({ type: "session.shell.ended", data: { shell, output: { output } } });
  const tools = socket.sent.map(m => m.event?.message).filter(m => m?.role === "toolResult");
  assert.equal(tools.length, 2);
  for (const result of tools) {
    assert.equal(result.text, output);
    assert.deepEqual(result.args, args);
    assert.equal(result.durationMs, 8700);
  }
  fixture.messages.push({
    type: "synthetic", id: "msg_background", description: "npm install",
    metadata: { source: "shell", jobID: "job_1", shellID: "sh_1", state: "completed", exit: 0 },
    text: `<background-result kind="shell">\n${output}\n</background-result>`,
  });
  await bridge.handleEvent({ type: "session.inbox.delivered", data: { inboxID: "msg_background" } });
  assert.equal(socket.sent.at(-1).event.message.text, output);
});

test("saving the machine config connects and rotates other active locations", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tp-opencode-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousUrl = process.env.TOILET_PI_SERVER_URL;
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.TOILET_PI_SERVER_URL;
  const adapters = [];
  t.after(async () => {
    for (const adapter of adapters) await adapter.stop();
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    if (previousUrl !== undefined) process.env.TOILET_PI_SERVER_URL = previousUrl;
    await rm(dir, { recursive: true, force: true });
  });
  const urls = [];
  const peerSockets = [];
  for (const directory of ["first", "second"]) {
    const { context } = contextFixture();
    context.location.directory = path.join(dir, directory);
    context.session.get = async () => session({ location: context.location });
    const adapter = new OpenCodeToiletPiAdapter(context, { createSocket(url) {
      const socket = new FakeSocket();
      if (directory === "second") {
        urls.push(url);
        peerSockets.push(socket);
      }
      return socket;
    } });
    adapters.push(adapter);
    await adapter.start();
    await adapter.setOpenTabs("terminal", ["ses_test"]);
  }
  for (const url of ["ws://one.test/ws?token=first", "ws://two.test/ws?token=second"]) {
    await adapters[0].configure(url);
    await t.waitFor(() => assert.equal(urls.at(-1), url), { timeout: 5000 });
  }
  assert.equal(peerSockets[0].readyState, 3);
});

test("OpenCode adapter exposes model variants through existing model control", async () => {
  const fixture = contextFixture();
  const socket = new FakeSocket();
  const adapter = new OpenCodeToiletPiAdapter(fixture.context, {
    loadConfig: async () => ({ serverUrl: "ws://hub.test/ws", token: "secret" }),
    createSocket: () => socket,
    log() {},
  });
  await adapter.start();
  await adapter.setOpenTabs("terminal", ["ses_test"]);
  socket.open();
  await tick();

  socket.emit("message", Buffer.from(JSON.stringify({
    type: "session_request",
    requestId: "models",
    sessionGuid: "ses_test",
    operation: "get_models",
  })));
  await tick();
  const models = socket.sent.find((message) =>
    message.type === "session_response" && message.requestId === "models");
  assert.deepEqual(models.data.models[0].thinkingLevels, ["low", "high"]);

  socket.emit("message", Buffer.from(JSON.stringify({
    type: "session_request",
    requestId: "configure",
    sessionGuid: "ses_test",
    operation: "configure",
    provider: "openai",
    modelId: "gpt-test",
    thinkingLevel: "low",
  })));
  await tick();
  assert.equal(fixture.switches[0].model.variant, "low");
  const configured = socket.sent.find((message) =>
    message.type === "session_response" && message.requestId === "configure");
  assert.equal(configured.data.configuration.thinkingLevel, "low");

  await adapter.stop();
});

test("OpenCode permission prompts can be answered through tracked remote input", async () => {
  const fixture = contextFixture();
  const socket = new FakeSocket();
  const adapter = new OpenCodeToiletPiAdapter(fixture.context, {
    loadConfig: async () => ({ serverUrl: "ws://hub.test/ws", token: "secret" }),
    createSocket: () => socket,
    log() {},
  });
  await adapter.start();
  await adapter.setOpenTabs("terminal", ["ses_test"]);
  socket.open();
  await tick();

  const bridge = adapter.bridges.get("ses_test");
  await bridge.handleEvent({
    type: "permission.asked",
    created: 10,
    data: {
      id: "permission-1",
      sessionID: "ses_test",
      action: "shell",
      resources: ["npm test"],
    },
  });
  socket.emit("message", Buffer.from(JSON.stringify({
    type: "control_command",
    requestId: "request",
    operation: "send",
    sessionGuid: "ses_test",
    inputId: "input-permission",
    mode: "prompt",
    text: "always permission-1",
  })));
  await tick();

  assert.deepEqual(fixture.permissionReplies, [{
    sessionID: "ses_test",
    requestID: "permission-1",
    decision: "always",
  }]);
  assert.equal(fixture.prompts.length, 0);
  const states = socket.sent
    .filter((message) => message.type === "session_event" &&
      message.event.type === "input_status" &&
      message.event.input.inputId === "input-permission")
    .map((message) => message.event.input.state);
  assert.deepEqual(states, ["submitted", "running", "settled"]);

  await adapter.stop();
});

test("pre-hello events are gated and sendHello merges concurrent permissions and guards socket replacement", async (t) => {
  const fixture = contextFixture();
  let resolveList;
  fixture.context.permission.list = () => new Promise((resolve) => { resolveList = resolve; });
  const sockets = [];
  const adapter = new OpenCodeToiletPiAdapter(fixture.context, {
    loadConfig: async () => ({ serverUrl: "ws://hub.test/ws", token: "secret" }),
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    log() {},
  });
  await adapter.start();
  t.after(() => adapter.stop());
  await adapter.setOpenTabs("terminal", ["ses_test"]);
  const bridge = adapter.bridges.get("ses_test");
  sockets[0].open();
  await tick();

  // While sendHello is blocked on permission.list(), events must not be emitted before hello.
  await bridge.handleEvent({ type: "session.renamed", data: { title: "Before hello" } });
  await bridge.handleEvent({
    type: "permission.asked",
    data: { id: "perm-concurrent", action: "shell", resources: ["ls"] },
  });
  assert.equal(sockets[0].sent.length, 0);

  resolveList([{ id: "perm-listed", action: "read", resources: ["file.txt"] }]);
  await tick();
  await tick();

  assert.equal(sockets[0].sent[0].type, "hello");
  assert(bridge.permissions.has("perm-concurrent"), "concurrent permission.asked should be preserved");
  assert(bridge.permissions.has("perm-listed"), "listed permission should be merged");
  const permIds = sockets[0].sent[0].history.map(m => m.entryId);
  assert(permIds.includes("toilet-pi-permission-perm-concurrent"));
  assert(permIds.includes("toilet-pi-permission-perm-listed"));

  // After hello, live events flow normally.
  await bridge.handleEvent({ type: "session.renamed", data: { title: "After hello" } });
  assert.equal(sockets[0].sent.at(-1).event.type, "session_name");
});

test("unhandled rejection safety in socket message handler and terminate archiving when interrupt fails", async (t) => {
  const fixture = contextFixture();
  const logged = [];
  fixture.context.session.interrupt = async () => { throw new Error("interrupt failed"); };
  const { bridge, socket } = await connectedFixture(t, fixture, { log: msg => logged.push(msg) });

  // control terminate should reply and archive even when interrupt() rejects.
  socket.emit("message", Buffer.from(JSON.stringify({
    type: "control_command",
    requestId: "term-1",
    sessionGuid: "ses_test",
    operation: "terminate",
  })));
  await tick();
  await tick();
  const reply = socket.sent.find(m => m.type === "control_response" && m.requestId === "term-1");
  assert.equal(reply.success, true);
  assert.deepEqual(fixture.updates, [{ sessionID: "ses_test", archived: true }]);

  // Unexpected throw inside handleServerMessage must be caught inside socket.on("message").
  bridge.handleServerMessage = async () => { throw new Error("unexpected handler crash"); };
  socket.emit("message", Buffer.from(JSON.stringify({ type: "noop" })));
  await tick();
  assert(logged.some(line => line.includes("unexpected handler crash")));
});

test("adapter.stop() prevents zombie bridges from in-flight setOpenTabs or handleEvent", async () => {
  const fixture = contextFixture();
  const resolvers = [];
  fixture.context.session.get = () => new Promise(resolve => { resolvers.push(resolve); });
  const adapter = new OpenCodeToiletPiAdapter(fixture.context, {
    loadConfig: async () => ({ serverUrl: "ws://hub.test/ws", token: "secret" }),
    createSocket: () => new FakeSocket(),
    log() {},
  });
  await adapter.start();
  const pendingTabs = adapter.setOpenTabs("desktop", ["ses_test"]);
  const pendingUnarchive = adapter.handleEvent({ type: "session.unarchived", data: { sessionID: "ses_test" } });
  await adapter.stop();
  for (const resolve of resolvers) resolve(session());
  await Promise.all([pendingTabs, pendingUnarchive]);
  assert.equal(adapter.bridges.size, 0);
  assert.equal(adapter.ensureBridge(session()), null);
});

test("bounded structured data, streaming cap/throttle, and cursor <= 128 chars", async (t) => {
  // Cyclic and deep objects are safely bounded.
  const cyclic = { big: "x".repeat(100_000), deep: {} };
  cyclic.self = cyclic;
  let cur = cyclic.deep;
  for (let i = 0; i < 12; i++) { cur.next = {}; cur = cur.next; }
  const sanitized = sanitizeStructuredData(cyclic);
  assert.equal(sanitized.self, "[circular]");
  assert(Buffer.byteLength(JSON.stringify(sanitized)) < 24 * 1024);

  // Surrogate pair safety in boundedText.
  const emoji = "😀".repeat(20);
  const cut = boundedText(emoji, 50);
  assert(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut), "boundedText must not split surrogate pairs");

  // Shell negative/NaN durationMs and synthetic undefined text.
  const [shellRow] = sanitizeOpenCodeMessage({
    type: "shell", id: "sh_neg", shellID: "sh_neg", command: "echo",
    status: "exited", exit: 0, output: { output: "ok" },
    time: { created: 100, completed: 50 },
  });
  assert.equal(shellRow.durationMs, 0);
  const [shellNan] = sanitizeOpenCodeMessage({
    type: "shell", id: "sh_nan", shellID: "sh_nan", command: "echo",
    status: "exited", exit: 0, output: { output: "ok" },
    time: { created: undefined, completed: 50 },
  });
  assert.equal(shellNan.durationMs, undefined);
  const [synthRow] = sanitizeOpenCodeMessage({
    type: "synthetic", id: "syn_1", description: "cmd",
    metadata: { source: "shell", jobID: "j1", shellID: "s1", state: "completed", exit: 0 },
    text: undefined,
  });
  assert.equal(synthRow.text, "");

  // Long composite entryId and long messageID stay <= 128 chars deterministically.
  const longPart = "p".repeat(100);
  const longMsg = "m".repeat(100);
  const idA = boundedEntryId(`${longMsg}:${longPart}`);
  const idB = boundedEntryId(`${longMsg}:${longPart}`);
  assert.equal(idA, idB);
  assert(idA.length <= 128);

  const { bridge, socket, fixture } = await connectedFixture(t);
  const longInputId = "i".repeat(128);
  await bridge.dispatchInput("hello", longInputId, "prompt");
  assert(fixture.prompts[0].id.length <= 128);

  // Streaming deltas are capped at MAX_TEXT_BYTES and throttled.
  await bridge.handleEvent({ type: "session.step.started", data: {} });
  for (let i = 0; i < 40; i++) {
    await bridge.handleEvent({ type: "session.text.delta", data: { delta: "z".repeat(4096) } });
  }
  assert(Buffer.byteLength(bridge.streamText) <= MAX_TEXT_BYTES);
  const streamUpdates = socket.sent.filter(m => m.event?.type === "assistant_stream_update");
  assert(streamUpdates.length < 10, `expected throttled updates, got ${streamUpdates.length}`);

  // Live tool_update sanitizes huge args/details.
  await bridge.handleEvent({ type: "session.tool.called", created: 1, data: { id: "t1", input: { payload: "y".repeat(100_000) } } });
  const toolUpdate = socket.sent.findLast(m => m.event?.type === "tool_update");
  assert(Buffer.byteLength(JSON.stringify(toolUpdate.event.args)) < 24 * 1024);
});

test("permission prompt TOCTOU protection, resource capping, and failure handling", async (t) => {
  const fixture = contextFixture();
  const { bridge, socket } = await connectedFixture(t, fixture);
  const resources = Array.from({ length: 25 }, (_, i) => `res-\`${i}\`\ninjected`);
  await bridge.handleEvent({
    type: "permission.asked",
    created: 10,
    data: { id: "perm-1", sessionID: "ses_test", action: "shell", resources },
  });
  const permMsg = socket.sent.findLast(m => m.event?.message?.stopReason === "permission").event.message;
  assert.match(permMsg.text, /\.\.\. and 5 more/);
  assert(!permMsg.text.includes("res-`0`"));
  assert.match(permMsg.text, /`yes perm-1`/);
  assert.doesNotMatch(permMsg.text, /just yes/);

  // Bare "always" without explicit ID is not accepted as a permission reply.
  await bridge.dispatchInput("always", "in-bare-always", "prompt");
  assert.equal(fixture.permissionReplies.length, 0);

  // Bare "yes" on steer/followUp is not intercepted as a permission reply.
  await bridge.dispatchInput("yes", "in-steer-yes", "steer");
  assert.equal(fixture.permissionReplies.length, 0);

  // Failed permission.reply does NOT emit user notice and emits remote_input_failed.
  fixture.context.permission.reply = async () => { throw new Error("reply failed"); };
  await bridge.dispatchInput("yes perm-1", "in-fail-perm", "prompt");
  assert(!socket.sent.some(m => m.event?.message?.remoteInputId === "in-fail-perm"));
  assert(socket.sent.some(m => m.event?.type === "remote_input_failed" && m.event.inputId === "in-fail-perm"));
});

test("startSession validates cwd/requestId, deduplicates, enforces caps and location isolation", async (t) => {
  const fixture = contextFixture();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "tp-launch-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  fixture.context.location.directory = tempDir;
  fixture.context.session.get = async () => session({ location: { directory: tempDir } });
  const otherDir = await mkdtemp(path.join(os.tmpdir(), "tp-other-"));
  t.after(() => rm(otherDir, { recursive: true, force: true }));

  // Use default real fs.stat checkDirectory by passing undefined override.
  const sockets = [];
  const adapter = new OpenCodeToiletPiAdapter(fixture.context, {
    loadConfig: async () => ({ serverUrl: "ws://hub.test/ws", token: "secret" }),
    createSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; },
    log() {},
  });
  await adapter.start();
  t.after(() => adapter.stop());
  await adapter.setOpenTabs("terminal", ["ses_test"]);
  sockets[0].open();
  await tick();
  const bridge = adapter.bridges.get("ses_test");

  // Rejects relative path, nonexistent dir, missing requestId.
  for (const bad of [
    { type: "start_background_session", createNew: true, cwd: "relative/dir", requestId: "r1" },
    { type: "start_background_session", createNew: true, cwd: path.join(tempDir, "does-not-exist"), requestId: "r2" },
    { type: "start_background_session", createNew: true, cwd: tempDir, requestId: "" },
  ]) {
    await bridge.handleServerMessage(bad);
    assert.equal(sockets[0].sent.at(-1).status, "error");
  }

  // Deduplicates same requestId+cwd and rejects mismatched cwd.
  let created = 0;
  fixture.context.session.create = async ({ location, metadata }) => {
    created++;
    return session({ id: `ses_new_${created}`, location, metadata });
  };
  await bridge.handleServerMessage({ type: "start_background_session", createNew: true, cwd: tempDir, requestId: "req-dup" });
  await bridge.handleServerMessage({ type: "start_background_session", createNew: true, cwd: tempDir, requestId: "req-dup" });
  assert.equal(created, 1);
  assert.equal(sockets.length, 2); // No redundant bridge/socket!
  await bridge.handleServerMessage({ type: "start_background_session", createNew: true, cwd: otherDir, requestId: "req-dup" });
  assert.equal(sockets[0].sent.at(-1).status, "error");

  // Reject an unservable launch before creating an orphan in the other directory.
  await bridge.handleServerMessage({ type: "start_background_session", createNew: true, cwd: otherDir, requestId: "req-other" });
  assert.equal(sockets[0].sent.at(-1).status, "error");
  assert.match(sockets[0].sent.at(-1).error, /target directory/);
  assert.equal(created, 1);
});

test("tabs.js evicts failing empty targets after WINDOW_LEASE_MS and survives listTabs errors", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  let failRpc = false;
  let calls = 0;
  const client = {
    rpc: () => ({
      openTabs: async () => {
        calls++;
        if (failRpc) throw new Error("down");
        return true;
      },
    }),
  };
  let shouldThrow = false;
  let tabs = [{ server: "s", client, location: { directory: "/dir" }, sessionID: "a" }];
  const stop = startTabReporter(() => {
    if (shouldThrow) throw new Error("boom");
    return tabs;
  });
  await tick();
  assert.equal(calls, 1);

  // listTabs throwing does not crash the reporter.
  shouldThrow = true;
  t.mock.timers.tick(1000);
  await tick();
  shouldThrow = false;

  // Failing empty target backs off and is evicted after 120s WINDOW_LEASE_MS.
  tabs = [];
  failRpc = true;
  t.mock.timers.tick(1000);
  await tick();
  const afterFirstFail = calls;
  // Advance past lease time and trigger ticks; calls should eventually stop once evicted.
  for (let i = 0; i < 130; i++) {
    t.mock.timers.tick(1000);
    await tick();
  }
  const callsAfterEviction = calls;
  assert(callsAfterEviction > afterFirstFail);
  for (let i = 0; i < 40; i++) {
    t.mock.timers.tick(1000);
    await tick();
  }
  assert.equal(calls, callsAfterEviction, "evicted failing empty target must not be retried indefinitely");
  await stop();
});

test("TUI redacts URL tokens in error toasts and GUI ignores sessions without server", async () => {
  const toasts = [];
  let command;
  const stopTui = tui.setup({
    client: { rpc: () => ({ status: async () => { throw new Error("failed wss://h.test/ws?token=supersecret"); } }) },
    keymap: { layer: fn => { command = fn().commands[0]; } },
    data: { session: { get: () => undefined } },
    ui: {
      toast: { show: t => toasts.push(t) },
      router: { current: () => ({ type: "session", sessionID: "a" }) },
      tabs: { enabled: () => false, list: () => [] },
    },
  });
  await command.run("status");
  assert.equal(toasts.length, 1);
  assert(!toasts[0].message.includes("supersecret"));
  assert.match(toasts[0].message, /\[REDACTED\]/);
  await stopTui();

  const stopGui = guiBundle.default.setup({
    tabs: { list: () => [{ session: { id: "s1", pending: false, location: { directory: "/x" } } }] },
  });
  await stopGui();
});
