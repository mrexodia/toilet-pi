// A scripted ACP agent. The prompt's first word picks what it does.
import { existsSync, writeFileSync } from "node:fs";
import { RpcError, RpcPeer } from "../../acp/rpc.js";

// FAKE_LOGIN names a file that exists once somebody has signed in.
const { FAKE_LOGIN } = process.env;
const signIn = () => writeFileSync(FAKE_LOGIN, "");
if (process.argv.includes("--login")) {
  if (process.env.FAKE_LOGIN_FAILS) process.exit(1);
  signIn();
  process.exit(0);
}
const requireLogin = () => { if (FAKE_LOGIN && !existsSync(FAKE_LOGIN)) throw new RpcError(-32000, "Authentication required"); };
const authMethods = (client) => (FAKE_LOGIN ? [
  { id: "browser", name: "Browser" }, { id: "stuck", name: "Stuck" }, { id: "broken", name: "Broken" }, { id: "later", name: "From the future", type: "telepathy" },
  ...(client?.auth?.terminal ? [{ id: "terminal", name: "Terminal", type: "terminal", args: ["--login"] }] : []),
] : []);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const peer = new RpcPeer(process.stdin, process.stdout);
const saved = new Map([["old-1", { title: "Earlier chat", updatedAt: "2026-01-02T00:00:00Z" }]]);
let count = 0, model = "alpha", level = "low", mode = "default", cancelled = false, stepId = 0, active = 0, queuedSteer = 0;

const select = (id, category, currentValue, values) => ({ id, name: id, category, type: "select", currentValue, options: values.map((value) => ({ value, name: value.toUpperCase() })) });
const configOptions = () => [select("model", "model", model, ["alpha", "beta"]), select("thought_level", "thought_level", level, ["low", "high"]), select("mode", "mode", mode, ["default", "plan"])];
const models = () => ({ currentModelId: `${model}-${level}`, availableModels: ["alpha-low", "alpha-high", "beta-low"].map((modelId) => ({ modelId, name: modelId })) });
const update = (sessionId, sessionUpdate, fields) => peer.notify("session/update", { sessionId, update: { sessionUpdate, ...fields } });
const say = (sessionId, text, messageId = `step-${stepId}`) => update(sessionId, "agent_message_chunk", { content: { type: "text", text }, messageId });

async function prompt({ sessionId, prompt: blocks }) {
  const text = blocks.map((block) => block.text ?? `[${block.type}]`).join("");
  const [word] = text.split(" ");
  stepId++;
  if (active > 0) {
    // Like agy: the running prompt is answered at once and its work continues under this one.
    queuedSteer++;
  }
  cancelled = false;
  active++;
  const mine = active;
  try {
    switch (word) {
      case "echo": say(sessionId, "You said: "); say(sessionId, text.slice(5)); break;
      case "look": say(sessionId, `Saw ${blocks.filter((block) => block.type === "image").map((block) => `${block.mimeType} ${block.data}`).join(", ") || "nothing"}`); break;
      case "think":
        update(sessionId, "agent_thought_chunk", { content: { type: "text", text: "Hmm." }, messageId: `step-${stepId}` });
        say(sessionId, "Thought about it.");
        break;
      case "slow":
        say(sessionId, "Working");
        for (let i = 0; i < 100 && !cancelled && queuedSteer === 0; i++) await wait(20);
        if (cancelled) return { stopReason: "cancelled" };
        if (mine === 1 && queuedSteer > 0) return { stopReason: "end_turn" };
        break;
      case "many": for (let i = 1; i <= 650; i++) say(sessionId, `line ${i}`, `many-${i}`); break;
      case "work": {
        const think = (step) => update(sessionId, "agent_thought_chunk", { content: { type: "text", text: `Thought ${step}.` }, messageId: `step-${stepId}-${step}` });
        const tool = (step) => update(sessionId, "tool_call", { toolCallId: `work-${stepId}-${step}`, kind: "execute", title: "ls", rawInput: { CommandLine: "ls" }, status: "completed", rawOutput: { output: "a.txt", exit_code: 0 } });
        think(1);
        tool(1);
        tool(2);
        think(2);
        think(3);
        say(sessionId, "One more.", `step-${stepId}-3`);
        tool(3);
        think(4);
        say(sessionId, "All done.", `step-${stepId}-4`);
        break;
      }
      case "edit": {
        const call = { toolCallId: `edit-${stepId}`, kind: "edit", title: "File a.txt", rawInput: { Path: "/C:/w/a.txt", Target: "beta", Replacement: "BETA" } };
        update(sessionId, "tool_call", { ...call, status: "in_progress" });
        update(sessionId, "tool_call_update", { ...call, status: "completed", rawOutput: {}, content: [{ type: "diff", path: "/C:/w/a.txt", oldText: "alpha\nbeta\n", newText: "alpha\nBETA\n" }] });
        say(sessionId, "Edited.");
        break;
      }
      case "run": {
        const call = { toolCallId: `run-${stepId}`, kind: "execute", title: text.slice(4), rawInput: { CommandLine: text.slice(4) } };
        update(sessionId, "tool_call", { ...call, status: "in_progress" });
        const answer = await peer.request("session/request_permission", {
          sessionId, toolCall: { ...call, status: "pending" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "always", name: "Always allow", kind: "allow_always" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
        });
        if (answer.outcome.outcome === "cancelled") return { stopReason: "cancelled" };
        const ok = answer.outcome.optionId !== "deny";
        update(sessionId, "tool_call_update", { ...call, status: ok ? "completed" : "failed", rawOutput: ok ? { output: "Command exited with code 0.\n\nCommand output:\nhi\r\n", exit_code: 0 } : { output: "denied" } });
        say(sessionId, ok ? "Ran it." : "Not run.");
        break;
      }
      case "ask": {
        // The form agy sends for its ask_question tool.
        const call = { toolCallId: `ask-${stepId}`, kind: "other", title: "Run ask_question" };
        const options = (...titles) => titles.map((title, index) => ({ const: String(index + 1), title }));
        const other = { type: "string", title: "Other", description: "Optional free-form answer" };
        const forms = {
          two: { q1: { type: "array", title: "Which colours?", items: { anyOf: options("red", "blue", "yellow") } }, q1_other: other, q2: { type: "string", title: "Which pet?", oneOf: options("cat", "dog") }, q2_other: other },
          one: { strategy: { type: "string", enum: ["careful", "fast"] } },
          url: {},
        };
        const kind = text.split(" ")[1];
        update(sessionId, "tool_call", { ...call, status: "in_progress" });
        const answer = await peer.request("elicitation/create", {
          sessionId, toolCallId: call.toolCallId, mode: kind === "url" ? "url" : "form", message: kind === "one" ? "How should I do it?" : "The agent has 2 questions.",
          requestedSchema: { type: "object", properties: forms[kind], ...(kind === "one" ? { required: ["strategy"] } : {}) },
        }).catch((error) => ({ action: `error ${error.code}` }));
        if (cancelled) return { stopReason: "cancelled" };
        update(sessionId, "tool_call_update", { ...call, status: "completed" });
        say(sessionId, `Got ${JSON.stringify(answer)}`);
        break;
      }
      case "plan":
        update(sessionId, "plan", { entries: [{ content: "one", status: "in_progress" }, { content: "two", status: "pending" }] });
        update(sessionId, "plan", { entries: [{ content: "one", status: "completed" }, { content: "two", status: "completed" }] });
        say(sessionId, "Planned.");
        break;
      case "fail": throw new RpcError(-32603, "Model exploded");
      case "crash": process.stderr.write("fatal: out of cheese\n"); process.exit(1);
      default: say(sessionId, "ok");
    }
    update(sessionId, "usage_update", { used: 1000 * stepId, size: 100000 });
    update(sessionId, "session_info_update", { title: `Chat: ${word}` });
    return { stopReason: "end_turn" };
  } finally {
    if (--active === 0) queuedSteer = 0;
  }
}

peer.onNotification = (method) => { if (method === "session/cancel") cancelled = true; };
peer.onClose = () => process.exit(0);
peer.onRequest = async (method, params) => {
  switch (method) {
    case "initialize": return {
      protocolVersion: 1, agentInfo: { name: process.env.FAKE_STEERS ? "Antigravity ACP Server" : "fake", version: "1" },
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { list: {}, resume: {}, close: {} } }, authMethods: authMethods(params.clientCapabilities),
    };
    case "authenticate":
      if (params.methodId === "stuck") return new Promise(() => {});
      if (params.methodId !== "browser") throw new RpcError(-32000, "No browser is available here");
      signIn();
      return {};
    case "session/new": {
      requireLogin();
      const sessionId = `new-${process.pid}-${++count}`;
      update(sessionId, "available_commands_update", { availableCommands: [{ name: "compact", description: "Shorten the conversation" }] });
      return { sessionId, configOptions: configOptions(), models: models() };
    }
    case "session/load":
      if (!saved.has(params.sessionId) && !FAKE_LOGIN) throw new RpcError(-32002, `Session not found: ${params.sessionId}`);
      update(params.sessionId, "user_message_chunk", { content: { type: "text", text: "earlier " }, messageId: "u1" });
      update(params.sessionId, "user_message_chunk", { content: { type: "text", text: "question" }, messageId: "u1" });
      say(params.sessionId, "earlier answer", "a1");
      update(params.sessionId, "session_info_update", { title: "Earlier chat" });
      return { configOptions: configOptions(), models: models() };
    case "session/list": return { sessions: [...saved].map(([sessionId, info]) => ({ sessionId, cwd: params.cwd, ...info })) };
    case "session/set_config_option":
      if (params.configId === "model") model = params.value;
      else if (params.configId === "mode") mode = params.value;
      else level = params.value;
      update(params.sessionId, "config_option_update", { configOptions: configOptions() });
      return { configOptions: configOptions() };
    case "session/prompt": requireLogin(); return prompt(params);
    case "session/close": return {};
    default: throw new RpcError(-32601, `Method not found: ${method}`);
  }
};
