import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { registerHooks } from "node:module";
import { WebSocketServer } from "ws";

test("extension routes configuration queries and broadcasts local selections on an isolated socket", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const previousUrl = process.env.TOILET_PI_SERVER_URL;
  process.env.TOILET_PI_SERVER_URL = `ws://127.0.0.1:${server.address().port}/ws?token=isolated-test`;
  // Certify the 1.x compatibility gate without importing a real provider/runtime.
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-coding-agent") return { url: "data:text/javascript,export const VERSION = '1.3.0'", shortCircuit: true };
    return next(specifier, context);
  } });
  const handlers = new Map();
  let level = "off", idle = true;
  const injected = [];
  let aborts = 0;
  const pi = {
    on: (name, handler) => handlers.set(name, handler),
    registerCommand() {}, getThinkingLevel: () => level,
    sendUserMessage: (text, options) => injected.push({ text, options }),
    setModel() { throw new Error("Busy configuration must never call this"); },
    setThinkingLevel() { throw new Error("Busy configuration must never call this"); },
  };
  const ctx = {
    model: { provider: "fake", id: "small", contextWindow: 1000 }, hasUI: false,
    isIdle: () => idle, hasPendingMessages: () => false, abort: async () => { aborts++; },
    sessionManager: {
      getSessionId: () => "isolated-session", getSessionFile: () => null,
      getSessionName: () => null, getCwd: () => "/fake", getBranch: () => [],
    },
  };
  const messages = [];
  let socket;
  server.on("connection", connected => {
    socket = connected;
    socket.on("message", data => messages.push(JSON.parse(String(data))));
  });
  const waitFor = async predicate => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const match = messages.find(predicate);
      if (match) return match;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error("Timed out waiting for isolated extension response");
  };
  try {
    const { default: register } = await import(`../toilet-pi.ts?models-test=${Date.now()}`);
    register(pi);
    await handlers.get("session_start")({}, ctx);
    const hello = await waitFor(message => message.type === "hello");
    assert.deepEqual(hello.configuration, { provider: "fake", modelId: "small", thinkingLevel: "off" });
    assert(hello.capabilities.includes("model_control_v1"));
    assert(hello.capabilities.includes("launch_new_v1"));
    assert(hello.capabilities.includes("agent_settled_v1"));
    socket.send(JSON.stringify({ type: "start_background_session", requestId: "bad-launch", cwd: "relative/path", createNew: true }));
    const launch = await waitFor(message => message.requestId === "bad-launch");
    assert.equal(launch.type, "runner_status");
    assert.equal(launch.status, "error");
    assert.match(launch.error, /absolute path/);
    socket.send(JSON.stringify({ type: "session_request", requestId: "read", sessionGuid: "isolated-session", operation: "get_config" }));
    const read = await waitFor(message => message.requestId === "read");
    assert.equal(read.success, true);
    assert.deepEqual(read.data.configuration, hello.configuration);
    level = "high";
    await handlers.get("thinking_level_select")({ level }, ctx);
    await waitFor(message => message.event?.type === "configuration" && message.event.configuration.thinkingLevel === "high");
    idle = false;
    socket.send(JSON.stringify({ type: "session_request", requestId: "busy", sessionGuid: "isolated-session", operation: "configure", thinkingLevel: "high" }));
    assert.equal((await waitFor(message => message.requestId === "busy")).error.code, "busy");
    idle = true;
    const inputId = "test-input-123456789";
    socket.send(JSON.stringify({ type: "control_command", requestId: "send", sessionGuid: "isolated-session", operation: "send", text: "literal task", mode: "prompt", inputId, requireSettled: true }));
    await waitFor(message => message.event?.input?.state === "submitted");
    assert.equal(injected.length, 1);
    assert.equal(injected[0].options.expandPromptTemplates, false);
    const userMessage = { role: "user", content: injected[0].text };
    await handlers.get("message_start")({ message: userMessage });
    await handlers.get("message_end")({ message: userMessage });
    await handlers.get("message_end")({ message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
    await handlers.get("agent_end")({ messages: [] });
    await waitFor(message => message.event?.input?.state === "running");
    assert(!messages.some(message => message.event?.input?.state === "settled"));
    await handlers.get("agent_settled")({}, ctx);
    await waitFor(message => message.event?.input?.state === "settled");
    socket.send(JSON.stringify({ type: "control_command", requestId: "history", sessionGuid: "isolated-session", operation: "history", last: 10 }));
    const history = await waitFor(message => message.requestId === "history");
    assert.equal(history.data.history.source, "runtime-branch");
    socket.send(JSON.stringify({ type: "control_command", requestId: "abort", sessionGuid: "isolated-session", operation: "abort" }));
    assert.equal((await waitFor(message => message.requestId === "abort")).success, true);
    assert.equal(aborts, 1);

    // Verify tool_execution_end does not get shadowed by pendingToolCalls so durationMs is populated.
    await handlers.get("tool_execution_start")({ toolCallId: "tc-1", toolName: "bash", args: { command: "echo hi" } });
    await new Promise(resolve => setTimeout(resolve, 10));
    await handlers.get("tool_execution_end")({
      toolCallId: "tc-1",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "hi" }] },
    });
    await handlers.get("message_end")({
      message: { role: "toolResult", toolCallId: "tc-1", toolName: "bash", content: [{ type: "text", text: "hi" }], isError: false },
    });
    const toolMsg = await waitFor(message => message.event?.type === "message" && message.event.message?.toolCallId === "tc-1");
    assert.equal(typeof toolMsg.event.message.durationMs, "number");
    assert.ok(toolMsg.event.message.durationMs >= 0);
  } finally {
    hooks.deregister();
    await handlers.get("session_shutdown")?.({}, ctx);
    for (const client of server.clients) client.terminate();
    await new Promise(resolve => server.close(resolve));
    if (previousUrl === undefined) delete process.env.TOILET_PI_SERVER_URL;
    else process.env.TOILET_PI_SERVER_URL = previousUrl;
  }
});

test("OMP runtime does not advertise agent_settled_v1, reconciles inputs on agent_end, and never pre-fills raw token in /toilet-pi setup", async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const previousUrl = process.env.TOILET_PI_SERVER_URL;
  const previousRuntime = process.env.TOILET_PI_RUNNER_RUNTIME;
  process.env.TOILET_PI_SERVER_URL = `ws://127.0.0.1:${server.address().port}/ws?token=omp-secret-token`;
  process.env.TOILET_PI_RUNNER_RUNTIME = "omp";
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-coding-agent") return { url: "data:text/javascript,export const VERSION = '1.3.0'", shortCircuit: true };
    return next(specifier, context);
  } });
  const handlers = new Map();
  const commands = new Map();
  const injected = [];
  const inputPrompts = [];
  const pi = {
    on: (name, handler) => handlers.set(name, handler),
    registerCommand: (name, opts) => commands.set(name, opts),
    getThinkingLevel: () => "off",
    sendUserMessage: (text, options) => injected.push({ text, options }),
  };
  const ctx = {
    model: { provider: "fake", id: "small", contextWindow: 1000 },
    hasUI: true,
    ui: {
      setWidget() {},
      notify() {},
      async input(_prompt, defaultValue) {
        inputPrompts.push(defaultValue);
        return "";
      },
    },
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => "omp-session",
      getSessionFile: () => null,
      getSessionName: () => null,
      getCwd: () => "/fake",
      getBranch: () => [],
    },
  };
  const messages = [];
  let socket;
  server.on("connection", (connected) => {
    socket = connected;
    socket.on("message", (data) => messages.push(JSON.parse(String(data))));
  });
  const waitFor = async (predicate) => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const match = messages.find(predicate);
      if (match) return match;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Timed out waiting for OMP extension message");
  };
  try {
    const { default: register } = await import(`../toilet-pi.ts?omp-settlement-test=${Date.now()}`);
    register(pi);
    await handlers.get("session_start")({}, ctx);
    const hello = await waitFor((m) => m.type === "hello");
    assert.equal(hello.capabilities.includes("agent_settled_v1"), false, "OMP must not advertise agent_settled_v1");

    // /toilet-pi setup UI prompt must not pre-fill the raw token.
    await commands.get("toilet-pi").handler("setup", ctx);
    assert.equal(inputPrompts.length, 1);
    assert.equal(inputPrompts[0].includes("omp-secret-token"), false);
    assert.match(inputPrompts[0], /^ws:\/\/127\.0\.0\.1:\d+\/ws$/);

    // Send an input, complete agent_end without agent_settled, and verify next prompt is NOT wedged.
    socket.send(JSON.stringify({ type: "control_command", requestId: "s1", sessionGuid: "omp-session", operation: "send", text: "first", mode: "prompt", inputId: "omp-in-1" }));
    await waitFor((m) => m.event?.input?.inputId === "omp-in-1" && m.event.input.state === "submitted");
    const userMsg = { role: "user", content: injected[0].text };
    await handlers.get("message_start")({ message: userMsg });
    await handlers.get("message_end")({ message: userMsg });
    await handlers.get("agent_end")({ messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }] });
    await waitFor((m) => m.event?.input?.inputId === "omp-in-1" && m.event.input.state === "unknown");
    assert.equal(messages.some((m) => m.event?.input?.inputId === "omp-in-1" && m.event.input.state === "settled"), false);

    socket.send(JSON.stringify({ type: "control_command", requestId: "s2", sessionGuid: "omp-session", operation: "send", text: "second", mode: "prompt", inputId: "omp-in-2" }));
    await waitFor((m) => m.event?.input?.inputId === "omp-in-2" && m.event.input.state === "submitted");
  } finally {
    hooks.deregister();
    await handlers.get("session_shutdown")?.({}, ctx);
    for (const client of server.clients) client.terminate();
    await new Promise((resolve) => server.close(resolve));
    if (previousUrl === undefined) delete process.env.TOILET_PI_SERVER_URL;
    else process.env.TOILET_PI_SERVER_URL = previousUrl;
    if (previousRuntime === undefined) delete process.env.TOILET_PI_RUNNER_RUNTIME;
    else process.env.TOILET_PI_RUNNER_RUNTIME = previousRuntime;
  }
});
