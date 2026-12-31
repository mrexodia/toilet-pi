import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { createRunnerConnection, createRunnerSocketFactory } from "../runner-socket.js";

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "timed out waiting for extension connection");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function fixture(t, { timeoutMs = 200, branch = [] } = {}) {
  const state = { dnsError: null, pauseDns: false, stallUpgrade: false, lookups: 0, clients: [], connections: [], messages: [], logs: [], injected: [] };
  const server = createServer();
  const hub = new WebSocketServer({ noServer: true });
  const rawSockets = new Set();
  server.on("connection", (socket) => {
    rawSockets.add(socket);
    socket.on("close", () => rawSockets.delete(socket));
  });
  server.on("upgrade", (request, socket, head) => {
    if (state.stallUpgrade) return;
    hub.handleUpgrade(request, socket, head, (ws) => {
      const id = state.connections.length;
      state.connections.push(ws);
      ws.on("message", (data) => state.messages.push({ connectionId: id, ...JSON.parse(String(data)) }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const savedUrl = process.env.TOILET_PI_SERVER_URL;
  process.env.TOILET_PI_SERVER_URL = `ws://hub.invalid:${server.address().port}/ws?token=extension-secret`;
  const savedLog = console.log;
  console.log = (...args) => state.logs.push(args.join(" "));

  // Inject only the transport dependencies; exercise the actual extension, shared socket factory and real sockets.
  const key = `toilet-pi-connection-test-${randomUUID()}`;
  const makeFactory = (options) => {
    const create = createRunnerSocketFactory({
      ...options,
      connectTimeoutMs: timeoutMs,
      lookup(_hostname, options, callback) {
        state.lookups++;
        if (state.pauseDns) return;
        queueMicrotask(() => callback(state.dnsError,
          options.all ? [{ address: "127.0.0.1", family: 4 }] : "127.0.0.1", options.all ? undefined : 4));
      },
    });
    return (url) => {
      const ws = create(url);
      state.clients.push(ws);
      return ws;
    };
  };
  globalThis[Symbol.for(key)] = {
    createRunnerSocketFactory: makeFactory,
    createRunnerConnection: (options) => createRunnerConnection({
      ...options,
      createSocket: options.createSocket ?? makeFactory({ log: (text) => options.log?.(`WebSocket ${text}`) }),
    }),
  };
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === "./runner-socket.js" && context.parentURL?.includes("/toilet-pi.ts")) {
      return {
        url: `data:text/javascript,${encodeURIComponent(`const m = globalThis[Symbol.for(${JSON.stringify(key)})]; export const createRunnerSocketFactory = m.createRunnerSocketFactory; export const createRunnerConnection = m.createRunnerConnection;`)}`,
        shortCircuit: true,
      };
    }
    if (specifier === "@earendil-works/pi-coding-agent") {
      return { url: "data:text/javascript,export const VERSION = '1.3.0'", shortCircuit: true };
    }
    return next(specifier, context);
  } });
  const handlers = new Map();
  const context = {
    model: { provider: "fake", id: "small", contextWindow: 1000 }, hasUI: false,
    isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => "stable-session", getSessionFile: () => null,
      getSessionName: () => null, getCwd: () => "/fake", getBranch: () => branch,
    },
  };
  const stop = async () => handlers.get("session_shutdown")?.({}, context);
  t.after(async () => {
    try {
      await stop();
      for (const socket of state.clients) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      for (const socket of hub.clients) socket.terminate();
      for (const socket of rawSockets) socket.destroy();
      await new Promise((resolve) => hub.close(resolve));
      await new Promise((resolve) => server.close(resolve));
    } finally {
      hooks.deregister();
      delete globalThis[Symbol.for(key)];
      console.log = savedLog;
      if (savedUrl === undefined) delete process.env.TOILET_PI_SERVER_URL;
      else process.env.TOILET_PI_SERVER_URL = savedUrl;
    }
  });
  const { default: register } = await import(`../toilet-pi.ts?connection-test=${key}`);
  register({
    on: (name, handler) => handlers.set(name, handler), registerCommand() {},
    getThinkingLevel: () => "off", sendUserMessage: (...args) => state.injected.push(args),
  });
  assert.equal(state.clients.length, 0, "extension registration must not open sockets");
  return { state, start: () => handlers.get("session_start")({}, context), stop,
    messageEnd: (message) => handlers.get("message_end")({ message }, context) };
}

test("visible background completions are mirrored on connection and live without extension metadata", async (t) => {
  const notice = { customType: "pi-background-bash", display: true,
    content: "[Background process 42 exited with code 1]\n\nbuild failed",
    details: { exitCode: 1, private: "not for the client" } };
  const branch = [
    { type: "custom_message", ...notice, timestamp: new Date(123).toISOString() },
    { type: "custom_message", ...notice, display: false },
  ];
  const { state, start, messageEnd } = await fixture(t, { branch });
  await start();
  await until(() => state.messages.some(m => m.type === "hello"));
  const expected = { role: "toolResult", isNotification: true, toolName: notice.customType,
    text: notice.content, isError: true, timestamp: 123 };
  assert.deepEqual(state.messages.find(m => m.type === "hello").history, [expected]);
  await messageEnd({ role: "custom", ...notice, display: false });
  await messageEnd({ role: "custom", ...notice, timestamp: 456 });
  const live = () => state.messages.filter(m => m.event?.type === "message").map(m => m.event.message);
  await until(() => live().length > 0);
  assert.deepEqual(live(), [{ ...expected, timestamp: 456 }]);
});

test("earlier messages are paged from the whole branch, by stored entry or by the ID a live message had", async (t) => {
  process.env.TOILET_PI_HISTORY_BYTES = "1024";
  t.after(() => { delete process.env.TOILET_PI_HISTORY_BYTES; });
  const branch = Array.from({ length: 30 }, (_, i) => ({ type: "message", id: `e${i}`, message: i % 2
    ? { role: "toolResult", toolCallId: `call-${i}`, toolName: "read", content: [{ type: "text", text: `result ${i}` }], timestamp: 1000 + i }
    : { role: "assistant", stopReason: "toolUse", timestamp: 1000 + i, content: [{ type: "thinking", thinking: `thought ${i}` }, { type: "toolCall", id: `call-${i + 1}`, name: "read", arguments: { path: `file-${i}` } }] } }));
  const { state, start, messageEnd } = await fixture(t, { branch });
  await start();
  await until(() => state.messages.some((m) => m.type === "hello"));
  const hello = state.messages.find((m) => m.type === "hello");
  assert.ok(hello.capabilities.includes("history_before_v1"));
  assert.equal(hello.historyPartial, true);
  assert.ok(hello.history.length > 0 && hello.history.length < 30);
  const ask = async (fields) => {
    const requestId = randomUUID();
    state.connections[0].send(JSON.stringify({ type: "control_command", operation: "history", requestId, sessionGuid: "stable-session", ...fields }));
    await until(() => state.messages.some((m) => m.requestId === requestId));
    return state.messages.find((m) => m.requestId === requestId);
  };
  let held = hello.history;
  for (let more = true; more;) {
    const { data } = await ask({ before: held[0].entryId, last: 7 });
    held = [...data.history.messages, ...held];
    more = data.history.hasMore;
  }
  assert.deepEqual(held.map((m) => m.entryId), branch.map((entry) => entry.id));
  assert.equal(held[0].thinkingText, "thought 0");
  assert.deepEqual(held[1].args, { path: "file-0" });
  // Its event comes before Pi stores the message.
  const live = { role: "toolResult", toolCallId: "long".repeat(60), toolName: "read", content: [{ type: "text", text: "live" }], timestamp: 5000 };
  await messageEnd(live);
  branch.push({ type: "message", id: "stored", message: live });
  await until(() => state.messages.some((m) => m.event?.type === "message"));
  const { entryId } = state.messages.find((m) => m.event?.type === "message").event.message;
  assert.ok(entryId.length <= 128);
  assert.deepEqual((await ask({ before: entryId, last: 2 })).data.history.messages.map((m) => m.entryId), ["e28", "e29"]);
  assert.equal((await ask({ before: "gone" })).error.code, "cursor_not_found");
  // Unchanged for the CLI and older servers.
  assert.deepEqual((await ask({ since: "e27", last: 1 })).data.history.messages.map((m) => m.entryId), ["e28"]);
});

test("extension reconnects through transient DNS failure, restores its identity, and does not replay inputs", async (t) => {
  const { state, start } = await fixture(t);
  await start();
  await until(() => state.messages.some((m) => m.type === "hello"));
  state.connections[0].send(JSON.stringify({ type: "control_command", operation: "send", sessionGuid: "stable-session", inputId: "one-input", text: "do this once", mode: "prompt" }));
  await until(() => state.injected.length === 1);
  const pong = once(state.clients[0], "pong");
  state.clients[0].ping();
  await pong;
  state.dnsError = Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" });
  state.connections[0].terminate();
  await until(() => state.messages.some((m) => m.type === "hello" && m.connectionId === 1));
  assert.equal(state.lookups, 2);
  assert.equal(state.injected.length, 1);
  assert.ok(state.messages.filter((m) => m.type === "hello").every((m) => m.sessionGuid === "stable-session"));
  assert.ok(state.logs.some((line) => /temporary DNS failure.*recently connected address/.test(line)));
  assert.ok(state.logs.some((line) => /disconnected \(1006\); connected for \d+ms; last pong \d+ms ago/.test(line)));
  assert.ok(state.logs.some((line) => /reconnecting in \d+ms/.test(line)));
  assert.ok(state.logs.every((line) => !line.includes("extension-secret")));
});

for (const stage of ["DNS", "HTTP upgrade"]) {
  test(`extension reconnects after its ${stage} deadline`, async (t) => {
    const { state, start } = await fixture(t);
    if (stage === "DNS") state.pauseDns = true;
    else state.stallUpgrade = true;
    await start();
    await until(() => state.logs.some((line) => line.includes("connection attempt timed out after 200ms")));
    state.pauseDns = false;
    state.stallUpgrade = false;
    await until(() => state.messages.some((m) => m.type === "hello"));
    assert.equal(state.clients.length, 2);
    assert.equal(state.clients[0].readyState, WebSocket.CLOSED);
    assert.equal(state.clients[1].readyState, WebSocket.OPEN);
  });
}

test("extension shutdown during a pending handshake clears the deadline and never reconnects", async (t) => {
  const timeouts = new Set();
  const cleared = new Set();
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    const handle = set(callback, ms, ...args);
    if (ms === 15000) timeouts.add(handle);
    return handle;
  });
  t.mock.method(globalThis, "clearTimeout", (handle) => { cleared.add(handle); return clear(handle); });
  const { state, start, stop } = await fixture(t, { timeoutMs: 15000 });
  state.pauseDns = true;
  await start();
  await until(() => state.clients.length === 1);
  assert.equal(state.clients[0].readyState, WebSocket.CONNECTING);
  await stop();
  await until(() => state.clients[0].readyState === WebSocket.CLOSED);
  assert.equal(timeouts.size, 1);
  assert.ok([...timeouts].every((handle) => cleared.has(handle)), "close must retain the factory's cleanup listener");
  await new Promise((resolve) => setTimeout(resolve, 1400));
  assert.equal(state.clients.length, 1);
  assert.ok(!state.logs.some((line) => line.includes("reconnecting")));
});

for (const [code, reason] of [[1000, "replaced"], [1000, "released"], [1008, "Unauthorized"]]) {
  test(`extension still stops reconnecting on ${code} ${reason}`, async (t) => {
    const { state, start } = await fixture(t);
    await start();
    await until(() => state.messages.some((m) => m.type === "hello"));
    state.connections[0].close(code, reason);
    await until(() => state.clients[0].readyState === WebSocket.CLOSED);
    await new Promise((resolve) => setTimeout(resolve, 1400));
    assert.equal(state.clients.length, 1);
    assert.ok(!state.logs.some((line) => /reconnecting in/.test(line)));
  });
}
