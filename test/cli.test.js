import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { compact, HELP, resolveSession, runCli, stdinText } from "../cli/main.js";
import { ControlError, parseServerUrl, ToiletPiClient } from "../cli/client.js";

const configuration = { provider: "test", modelId: "model", thinkingLevel: "high" };
function fixture() {
  const requests = [];
  let stdout = "", stderr = "", closed = false, connected = 0;
  const client = {
    overview: { hosts: [{ hostId: "host-123", hostname: "desktop", connected: true, sessions: [
      { sessionGuid: "session-abc", sessionName: "Fix tests", cwd: "/work", busy: false, owner: "interactive" },
    ] }] },
    async connect() { connected++; },
    async request(...args) { requests.push(args); return { configuration, models: [
      { provider: "test", id: "model", name: "Test model", thinkingLevels: ["off", "high"] },
    ] }; },
    async snapshot() { return { ...client.overview.hosts[0].sessions[0], configuration, queuedInputs: [] }; },
    close() { closed = true; },
  };
  return { client, requests, get closed() { return closed; }, get connected() { return connected; },
    get stdout() { return stdout; }, get stderr() { return stderr; },
    run: args => runCli(args, { env: {}, authStore: { read: async () => ({ serverUrl: "https://isolated.test/", cookie: "toilet-pi-admin=fake-session" }) }, createClient: () => client, out: text => { stdout += text; }, err: text => { stderr += text; } }),
  };
}

test("help and invalid arguments never create a connection", async () => {
  for (const args of [["--help"], ["nonsense"], ["thinking", "s", "invalid"], ["model", "s", "bad"], ["hosts", "--thinking", "high"], ["status", ""], ["hosts", "--timeout", "0"], ["new", "--host", "desktop", "--cwd", "/work", "--runtime", "python"], ["hosts", "--runtime", "omp"]]) {
    const f = fixture();
    assert.equal(await f.run(args), args[0] === "--help" ? 0 : 2);
    assert.equal(f.connected, 0);
  }
});

test("new forwards an explicit runtime but leaves omitted runtime to the selected launcher's default", async () => {
  const f = fixture();
  f.client.control = async (operation, fields) => { f.requests.push([operation, fields]); return { sessionGuid: "child" }; };
  assert.equal(await f.run(["new", "--host", "desktop", "--cwd", "/work", "--runtime", "omp"]), 0);
  assert.deepEqual(f.requests[0], ["new", { hostId: "host-123", cwd: "/work", runtime: "omp" }]);
  assert.equal(await f.run(["new", "--host", "desktop", "--cwd", "/work"]), 0);
  assert.deepEqual(f.requests[1], ["new", { hostId: "host-123", cwd: "/work" }]);
});

test("models includes levels and current selection in one session request", async () => {
  const f = fixture();
  assert.equal(await f.run(["models", "session-a"]), 0);
  assert.deepEqual(f.requests, [["session-abc", "get_models"]]);
  assert.equal(f.stdout, "test/model  off high\nCurrent: test/model thinking=high\n");
  assert.equal(f.stderr, "");
  assert.equal(f.closed, true);
});

test("model and thinking are sent as one configure operation, preserving model slashes", async () => {
  const f = fixture();
  assert.equal(await f.run(["model", "session-a", "test/vendor/model", "--thinking", "high"]), 0);
  assert.deepEqual(f.requests, [["session-abc", "configure", { provider: "test", modelId: "vendor/model", thinkingLevel: "high" }]]);
  assert.match(f.stdout, /^Configured session-abc:/);
});

test("host and session listing plus mirrored status use compact text", async () => {
  const f = fixture();
  assert.equal(await f.run(["hosts"]), 0);
  assert.equal(await f.run(["sessions", "--host", "desktop"]), 0);
  assert.equal(await f.run(["status", "session-a"]), 0);
  assert.match(f.stdout, /host-123  desktop  connected/);
  assert.match(f.stdout, /session-abc  desktop  idle  Fix tests/);
  assert.match(f.stdout, /Source: mirrored status/);
});

test("ambiguous and unknown targets are never guessed", async () => {
  const f = fixture();
  f.client.overview.hosts[0].sessions.push({ sessionGuid: "session-abd" });
  assert.throws(() => resolveSession(f.client.overview.hosts, "session-a"), /Ambiguous/);
  assert.equal(resolveSession(f.client.overview.hosts, "session-abc").sessionGuid, "session-abc");
  assert.equal(await f.run(["model", "missing", "test/model"]), 1);
  assert.equal(f.requests.length, 0);
});

test("remote URLs require TLS and never accept embedded tokens", () => {
  for (const url of ["http://remote.test", "https://user:password@remote.test", "https://remote.test/#token=secret", "wss://remote.test/ws"]) {
    assert.throws(() => parseServerUrl(url));
  }
  assert.equal(parseServerUrl("https://remote.test").href, "https://remote.test/");
  assert.equal(parseServerUrl("http://127.0.0.1:1234").origin, "http://127.0.0.1:1234");
  assert.throws(() => parseServerUrl(), /Specify --server/);
});

test("terminal controls and newlines cannot forge compact CLI rows", () => {
  assert.equal(compact("hello\x1b[31m\nworld\x00\x1b[0m"), "hello world");
});

test("credentials are redacted from errors and mutation failures are not retried", async () => {
  const f = fixture();
  let calls = 0, stderr = "";
  f.client.request = async () => { calls++; throw new Error("secret\nfailed"); };
  const code = await runCli(["model", "session-abc", "test/model"], {
    env: { TOILET_PI_ADMIN_TOKEN: "secret" }, createClient: () => f.client,
    out: () => {}, err: text => { stderr += text; },
  });
  assert.equal(code, 1);
  assert.equal(calls, 1);
  assert.equal(stderr, "error: [REDACTED] failed\n");
  assert.equal(f.closed, true);
});

test("waitInput preserves the hub error code without retrying or resending unknown inputs", async () => {
  const client = new ToiletPiClient({ serverUrl: "http://127.0.0.1:1/", orchestratorToken: "test" });
  client.overview = { capabilities: ["orchestration_v1"] };
  const calls = [];
  let receive;
  client.waitFor = predicate => new Promise(resolve => {
    receive = response => { assert.ok(predicate(response)); resolve(response); };
  });
  client.send = request => {
    calls.push(request);
    receive({ type: "control_response", requestId: request.requestId, success: false,
      error: { code: "unknown_input", message: "Tracking record no longer exists" } });
  };
  try {
    await assert.rejects(client.waitInput("session", "old-input"), error => {
      assert.ok(error instanceof ControlError);
      assert.equal(error.code, "unknown_input");
      assert.equal(error.message, "unknown_input: Tracking record no longer exists");
      return true;
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].operation, "get_input");
    assert.equal(calls[0].sessionGuid, "session");
    assert.equal(calls[0].inputId, "old-input");
  } finally { client.close(); }
});

test("compact strips BiDi controls and server-controlled fields cannot inject escapes", async () => {
  assert.equal(compact("safe\u202Eevil\u2066\u2069\u200E\u200F\u061Ctext"), "safeeviltext");
  const f = fixture();
  f.client.overview.hosts = [{
    hostId: "h1",
    hostname: "box",
    connected: true,
    sessions: { length: "\x1b[31m99\x1b[0m" },
  }];
  assert.equal(await f.run(["hosts"]), 0);
  assert.match(f.stdout, /sessions=0/);
  assert(!f.stdout.includes("\x1b"));

  const f2 = fixture();
  f2.client.control = async () => ({
    history: {
      source: "runtime",
      complete: "\x1b[31mfalse",
      truncated: "",
      hasMore: "\x1b[31mtrue",
      leafId: "leaf-1",
      nextCursor: "cur-1",
      messages: [],
    },
  });
  assert.equal(await f2.run(["history", "session-abc"]), 0);
  assert.match(f2.stdout, /complete=true truncated=false/);
  assert.match(f2.stdout, /more=true/);
  assert(!f2.stdout.includes("\x1b"));

  const f3 = fixture();
  f3.client.snapshot = async () => ({
    ...f3.client.overview.hosts[0].sessions[0],
    configuration,
    queuedInputs: { length: "\x1b[31m7\x1b[0m" },
  });
  assert.equal(await f3.run(["status", "session-abc"]), 0);
  assert.match(f3.stdout, /Queued: 0/);
  assert(!f3.stdout.includes("\x1b"));
});

test("invalid --server URL and credential conflicts return exit code 2", async () => {
  const f = fixture();
  assert.equal(await f.run(["hosts", "--server", "http://remote.test"]), 2);
  let stderr = "";
  const conflict = await runCli(["hosts", "--server", "https://isolated.test/"], {
    env: { TOILET_PI_ADMIN_TOKEN: "admin-tok-1", TOILET_PI_ORCHESTRATOR_TOKEN: "orch-tok-2" },
    out: () => {},
    err: text => { stderr += text; },
  });
  assert.equal(conflict, 2);
  assert.match(stderr, /exactly one credential/);
  assert.match(HELP, /logout \[--server URL\]/);
});

test("stdinText respects timeout on hung piped stdin", async () => {
  const stream = new PassThrough();
  stream.isTTY = false;
  await assert.rejects(stdinText(50, stream), /Timed out reading --stdin/);
  stream.destroy();
});

test("watch counts newline bytes in 1 MiB cap, stops promptly on truncation, and guards null sub-objects", async () => {
  const f = fixture();
  let stopped = false;
  let emittedAfterStop = 0;
  f.client.watch = async (_id, onEvent, { signal } = {}) => {
    signal?.addEventListener("abort", () => { stopped = true; });
    onEvent({ type: "message", message: null });
    onEvent({ type: "input_status", input: null });
    onEvent(null);
    const big = "a".repeat(256 * 1024);
    for (let i = 0; i < 6; i++) {
      if (stopped) { emittedAfterStop++; continue; }
      const keepGoing = onEvent({ type: "message", message: { role: "assistant", text: big } });
      if (keepGoing === false) stopped = true;
    }
  };
  assert.equal(await f.run(["watch", "session-abc"]), 0);
  assert.equal(stopped, true);
  assert(emittedAfterStop > 0);
  assert.match(f.stdout, /\[watch output truncated at 1 MiB\]/);
  const lines = f.stdout.trim().split("\n");
  // Header + null-guarded events + 3 big lines (~768 KiB) + truncation marker (4th big line exceeds 1 MiB with newline)
  assert.equal(lines.at(-1), "[watch output truncated at 1 MiB]");
});

test("waitInput preserves specific timeout message on control timeout and wakes early on close", async () => {
  const client = new ToiletPiClient({ serverUrl: "http://127.0.0.1:1/", orchestratorToken: "test", timeoutMs: 40 });
  client.overview = { capabilities: ["orchestration_v1"] };
  client.send = () => {};
  try {
    await assert.rejects(client.waitInput("session", "inp-timeout"), /Wait timed out for input inp-timeout; .*do not resend/);
  } finally { client.close(); }

  const client2 = new ToiletPiClient({ serverUrl: "http://127.0.0.1:1/", orchestratorToken: "test", timeoutMs: 5000 });
  client2.overview = { capabilities: ["orchestration_v1"] };
  client2.control = async () => ({ input: { inputId: "inp-close", state: "running" } });
  const started = Date.now();
  setTimeout(() => client2.close(), 25);
  await assert.rejects(client2.waitInput("session", "inp-close"), /Client closed|Disconnected/);
  assert(Date.now() - started < 200, "sleep should wake early when client closes");
});
