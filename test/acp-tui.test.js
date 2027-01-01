import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { inflateSync } from "node:zlib";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { AcpSession } from "../acp/session.js";
import { describeTool } from "../acp/tools.js";
import { bmpToPng, clipboardImage, imageType } from "../acp/images.js";
import { parseAcpArgs } from "../acp/main.js";
import { ChatUi, findFd, runTui } from "../acp/tui.js";
import { duration, itemView, PermissionPrompt, spread } from "../acp/tui-parts.js";

const agent = fileURLToPath(new URL("./fixtures/acp-agent.js", import.meta.url));
const plain = (text) => stripVTControlCharacters(text);

class FakeTerminal {
  columns = 80;
  rows = 30;
  kittyProtocolActive = false;
  output = "";
  title = "";
  start(onInput) { this.input = onInput; }
  stop() {}
  async drainInput() {}
  write(data) { this.output += data; }
  setTitle(title) { this.title = title; }
  moveBy() {} hideCursor() {} showCursor() {} clearLine() {} clearFromCursor() {} clearScreen() {} setProgress() {} setProgramStatus() {}
}

/** Waits until the terminal has shown something. */
async function onScreen(terminal, text) {
  for (let i = 0; i < 300; i++) {
    if (plain(terminal.output).includes(text)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`Not on screen: ${text}\n${plain(terminal.output).slice(-1500)}`);
}

async function fixture(t, options = {}) {
  const terminal = new FakeTerminal();
  const ui = new ChatUi({ agentName: "fake", cwd: process.cwd(), terminal, ...options });
  const session = new AcpSession({ name: "fake", command: process.execPath, args: [agent], cwd: process.cwd() });
  t.after(async () => { ui.stop(); await session.close(); });
  ui.start();
  await session.start();
  await session.open();
  ui.attach(session, null);
  const type = (text) => { for (const char of text) terminal.input(char); };
  return {
    ui, session, terminal, type,
    send: (text) => { type(text); terminal.input("\r"); },
    sees: (text) => onScreen(terminal, text),
    clear: () => { terminal.output = ""; },
  };
}

test("typing a message shows it with its answer", async (t) => {
  const { send, sees, terminal, session } = await fixture(t);
  send("echo hello");
  await sees("You said: hello");
  await sees("▌ echo hello");
  await sees("ALPHA · LOW");
  assert.equal(session.items[0].source, "local");
  assert.equal(terminal.title, "Chat: echo · fake");
});

test("deleting the slash takes the command list off the screen", async (t) => {
  const { terminal, type, sees, clear } = await fixture(t);
  await sees("ALPHA · LOW");
  type("/");
  await sees("Choose the model");
  clear();
  // Keys arrive as events of their own, where the redraw comes before microtasks. Wait out the redraw of the "/".
  setTimeout(() => terminal.input("\x7f"), 150);
  // The line below the list is only drawn again when it moves up.
  await sees("ALPHA · LOW");
  assert.ok(!plain(terminal.output).includes("Choose the model"));
});

test("questions are answered one at a time and can be changed before they are sent", async (t) => {
  const { session, terminal, sees, clear } = await fixture(t);
  const keys = (...all) => { for (const key of all) terminal.input(key); };
  session.submit({ text: "ask two", source: "remote" });
  await sees("question 1 of 2");
  // Blue and your own words; Enter on the words that are there already is enough.
  keys("2", "4", ..."teal", "\r", "\r");
  await sees("question 2 of 2");
  keys("1");
  await sees("your answers");
  // Back to the last question, now with your own words.
  clear();
  keys("\x1b[D");
  await sees("question 2 of 2");
  keys("3", ..."axolotl", "\r");
  await sees("axolotl");
  keys("\r");
  await sees('{"q1":["2"],"q1_other":"teal","q2_other":"axolotl"}');
  await sees("Which pet? → axolotl");

  session.submit({ text: "ask one", source: "remote" });
  await sees("How should I do it?");
  keys("\x1b");
  await sees("Stopped.");
  assert.equal(session.forms.size, 0);
});

test("an answer from the web closes the question in the terminal", async (t) => {
  const { session, sees } = await fixture(t);
  session.submit({ text: "ask one" });
  await sees("Decline to answer");
  const [entry] = session.forms.values();
  session.answerForm(entry.key, new Map([["strategy", { picked: [entry.fields[0].options[1]], text: "" }]]), "remote");
  await sees("How should I do it? → fast · answered on the web");
  await sees('"strategy":"fast"');
});

test("a permission prompt ignores the sentence it interrupts", async (t) => {
  const { session, terminal, type, sees, clear } = await fixture(t);
  type("half a sen");
  session.submit({ text: "run danger", source: "remote" });
  const [entry] = await once(session, "permission");
  // Still typing: neither the digit nor Enter may answer.
  type("tence 1");
  terminal.input("\r");
  assert.equal(session.permissions.has(entry.key), true);
  await sees("Run this command?");
  await new Promise((resolve) => setTimeout(resolve, 750));
  clear();
  terminal.input("3");
  assert.equal(session.permissions.size, 0);
  await sees("half a sentence 1");
  await sees("Not run.");
});

test("a prompt answered on the web gives the input back", async (t) => {
  const { session, send, sees } = await fixture(t);
  send("run ls");
  const [entry] = await once(session, "permission");
  await sees("Run this command?");
  session.answerPermission(entry.key, "allow", "remote");
  await sees("✓ Allow · answered on the web");
  await sees("Ran it.");
  send("echo still typing here");
  await sees("You said: still typing here");
});

test("Esc stops the agent and hands queued messages back", async (t) => {
  const { session, terminal, send, sees } = await fixture(t);
  send("slow");
  await sees("Working");
  send("echo later");
  await sees("↳ echo later");
  const idle = new Promise((resolve) => session.on("busy", (busy) => { if (!busy) resolve(); }));
  terminal.input("\x1b");
  await idle;
  assert.equal(session.queue.length, 0);
  await sees("Stopped.");
  terminal.input("\r");
  await sees("You said: later");
});

test("pickers change settings and reopen conversations", async (t) => {
  const { session, terminal, send, sees } = await fixture(t);
  send("/model");
  await sees("Choose the model");
  terminal.input("\x1b[B");
  terminal.input("\r");
  await sees("BETA · LOW");
  terminal.input("\x1b[Z");
  await sees("BETA · HIGH");
  assert.deepEqual(session.configuration(), { provider: "fake", modelId: "beta", thinkingLevel: "high" });
  send("/resume");
  await sees("Earlier chat");
  terminal.input("\r");
  await sees("earlier answer");
  assert.equal(session.sessionId, "old-1");
});

test("pasted images go with the message that still names them", async (t) => {
  const pictures = [{ mimeType: "image/png", data: "AAAA" }, { mimeType: "image/png", data: "BBBB" }, null];
  const { terminal, type, sees } = await fixture(t, { readImage: async () => pictures.shift() });
  type("look at ");
  terminal.input("\x1bv");
  await sees("[image #1]");
  terminal.input("\x16");
  await sees("[image #2]");
  // Deleting a marker (and the space behind it) leaves its picture out.
  type("\x7f".repeat("[image #1] ".length));
  terminal.input("\x1bv");
  await sees("There is no image on the clipboard");
  terminal.input("\r");
  await sees("Saw image/png AAAA");
  assert.equal(plain(terminal.output).includes("BBBB"), false);
});

test("@ completes file names below the folder", { skip: findFd() === null && "fd is not installed" }, async (t) => {
  const { type, terminal, sees } = await fixture(t);
  type("echo see @acp-agent");
  await sees("test/fixtures/acp-agent.js");
  terminal.input("\t");
  await sees("echo see test/fixtures/acp-agent.js");
});

/** A 2×2 bitmap: red, green / blue, white. */
function bitmap(bits, { alpha = 0, topDown = false, masks = false } = {}) {
  const pixels = [[[0, 0, 255], [0, 255, 0]], [[255, 0, 0], [255, 255, 255]]];
  const start = masks ? 66 : 54;
  const rows = (topDown ? pixels : pixels.toReversed()).map((row) => Buffer.concat([Buffer.from(row.flatMap((pixel) => (bits === 32 ? [...pixel, alpha] : pixel))), Buffer.alloc(bits === 32 ? 0 : 2)]));
  const header = Buffer.alloc(start);
  header.write("BM");
  header.writeUInt32LE(start, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(2, 18);
  header.writeInt32LE(topDown ? -2 : 2, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(bits, 28);
  if (masks) { header.writeUInt32LE(3, 30); [0xff0000, 0xff00, 0xff].forEach((mask, index) => header.writeUInt32LE(mask, 54 + index * 4)); }
  return Buffer.concat([header, ...rows]);
}

test("clipboard bitmaps become PNGs", async () => {
  const pixels = (png) => [png[25], inflateSync(png.subarray(41, 41 + png.readUInt32BE(33))).toString("hex")];
  const rgb = [2, "00ff000000ff00000000ffffffff"];
  for (const options of [[24], [24, { topDown: true }], [32], [32, { masks: true }]]) assert.deepEqual(pixels(await bmpToPng(bitmap(...options))), rgb);
  assert.deepEqual(pixels(await bmpToPng(bitmap(32, { alpha: 128 }))), [6, "00ff00008000ff0080000000ff80ffffff80"]);
  await assert.rejects(bmpToPng(bitmap(24).subarray(0, 60)), /not supported/);
  const image = await clipboardImage({ getImage: async () => bitmap(24) });
  assert.equal(image.mimeType, "image/png");
  assert.equal(imageType(Buffer.from(image.data, "base64")), "image/png");
  assert.equal(await clipboardImage({ getImage: async () => null }), null);
  await assert.rejects(clipboardImage({ getImage: async () => Buffer.from("plain text here") }), /not supported/);
});

/** The whole command with an agent nobody has signed in to. */
function signedOut(t, env = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "toilet-acp-login-"));
  const login = path.join(dir, "signed-in");
  Object.assign(process.env, { FAKE_LOGIN: login }, env);
  t.after(() => {
    for (const name of ["FAKE_LOGIN", ...Object.keys(env)]) delete process.env[name];
    rmSync(dir, { recursive: true, force: true });
  });
  const terminal = new FakeTerminal();
  const done = runTui({ ...parseAcpArgs(["--no-hub", "--", process.execPath, agent]) }, terminal);
  done.catch(() => {});
  return {
    done, login, terminal,
    sees: (text) => onScreen(terminal, text),
    /** Forget the screen, then press these keys. */
    press: (...keys) => { terminal.output = ""; for (const key of keys) terminal.input(key); },
  };
}
const DOWN = "\x1b[B", ESC = "\x1b", ENTER = "\r";

test("a signed-out agent asks how to sign in before the chat starts", async (t) => {
  const { done, terminal, press, sees } = signedOut(t);
  await sees("Sign in to");
  await sees("Terminal");
  assert.equal(plain(terminal.output).includes("From the future"), false, "unknown kinds are left out");
  press(DOWN, ENTER);
  await sees('Waiting for "Stuck"');
  press(ESC);
  await sees("Sign in to");
  press(DOWN, DOWN, ENTER);
  await sees("No browser is available here");
  await sees("Sign in to");
  press(ENTER);
  await sees("ALPHA · LOW");
  press(..."echo hi", ENTER);
  await sees("You said: hi");
  press(..."/quit", ENTER);
  assert.equal(await done, 0);
});

test("leaving the sign-in ends the command and says why", async (t) => {
  const { done, press, sees } = signedOut(t);
  await sees("Sign in to");
  press(ESC);
  await assert.rejects(done, /is not signed in/);
});

test("/login in the terminal restarts the agent and returns to the conversation", async (t) => {
  const { done, login, press, sees } = signedOut(t);
  await sees("Sign in to");
  press(ENTER);
  await sees("ALPHA · LOW");
  press(..."/model", ENTER);
  await sees("Choose the model");
  press(DOWN, ENTER);
  await sees("BETA · LOW");
  rmSync(login);
  press(..."echo one", ENTER);
  await sees("Authentication required. Type /login in the terminal to sign in");
  press(..."/login", ENTER);
  await sees("Sign in to");
  press(DOWN, DOWN, DOWN, ENTER);
  await sees("Signed in");
  await sees("earlier question");
  await sees("BETA · LOW");
  press(..."echo two", ENTER);
  await sees("You said: two");
  press(..."/quit", ENTER);
  assert.equal(await done, 0);
});

test("a failed terminal sign-in can be tried another way", async (t) => {
  const { done, press, sees } = signedOut(t, { FAKE_LOGIN_FAILS: "1" });
  await sees("Sign in to");
  press(DOWN, DOWN, DOWN, ENTER);
  await sees("The sign-in did not finish");
  await sees("Sign in to");
  press(ENTER);
  await sees("ALPHA · LOW");
  press(..."/quit", ENTER);
  assert.equal(await done, 0);
});

test("Ctrl+C clears the input first and needs a second press to quit", async (t) => {
  const { ui, terminal, type, sees } = await fixture(t);
  let left = false;
  ui.done.then(() => { left = true; });
  type("draft");
  terminal.input("\x03");
  terminal.input("\x03");
  await sees("Press Ctrl+C again to quit");
  assert.equal(left, false);
  terminal.input("\x03");
  assert.equal(await ui.done, "user");
});

test("nothing is ever wider than the terminal", () => {
  const long = `${"word ".repeat(40)}${"x".repeat(150)}\t表情文字😀${"漢".repeat(60)}`;
  const at = { timestamp: 0, startedAt: 0, endedAt: 5000 };
  const diff = { type: "diff", path: `/w/${"d/".repeat(60)}a.txt`, oldText: `${long}\nb`, newText: `c\n${long}` };
  const calls = [
    { kind: "execute", rawInput: { command: long }, status: "completed", rawOutput: { output: `${long}\n`.repeat(20) } },
    { kind: "edit", status: "completed", content: [diff] }, { kind: "edit", status: "failed", content: [{ ...diff, oldText: null }] }, { kind: "other", title: long, status: "in_progress" },
  ];
  const items = [
    { type: "user", text: long, source: "remote" }, { type: "user", text: long }, { type: "assistant", text: `# ${long}\n\n- ${long}\n\n\`\`\`\n${long}\n\`\`\``, thinking: long },
    { type: "notice", level: "error", text: long }, { type: "plan", text: `✓ ${long}\n→ ${long}` }, ...calls.map((call) => ({ ...at, type: "tool", call, done: call.status !== "in_progress", tool: describeTool(call) })),
  ];
  const prompts = calls.map((call) => new PermissionPrompt({ entry: { tool: describeTool(call), options: [{ optionId: "a", name: long, kind: "allow_once" }] }, waiting: 2, lastKeyAt: 0 }));
  for (const width of [4, 8, 13, 40, 200]) {
    const lines = [];
    for (const expanded of [false, true]) for (const item of items) lines.push(...itemView(item, { expanded, cwd: "/w" }).render(width));
    if (width >= 8) for (const prompt of prompts) lines.push(...prompt.render(width));
    lines.push(spread(long, "right side", width));
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${JSON.stringify(plain(line))}`);
  }
  assert.deepEqual([duration(900), duration(61_000), duration(3_700_000)], ["1s", "1m 1s", "1h 1m"]);
});
