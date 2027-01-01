/** The terminal chat: one view of an AcpSession, next to the web. */

import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { CombinedAutocompleteProvider, Container, Editor, isKeyRelease, Loader, matchesKey, ProcessTerminal, TuiMainScreen } from "@earendil-works/pi-tui";
import { getAgentDir } from "../toilet-pi-config.js";
import { HubRunner } from "./hub.js";
import { clipboardImage } from "./images.js";
import { needsSignIn, openSession } from "./main.js";
import { optionChoices } from "./session.js";
import { oneLine } from "./tools.js";
import { answerText, ASKS } from "./form.js";
import { color, duration, editorTheme, FormPrompt, itemView, Lines, PermissionPrompt, Picker, spread } from "./tui-parts.js";

const AGAIN_MS = 1_500;
const COMMANDS = [
  { name: "model", description: "Choose the model" },
  { name: "thinking", description: "Choose how much the model thinks" },
  { name: "mode", description: "Choose the agent's mode" },
  { name: "new", description: "Start a new conversation" },
  { name: "resume", description: "Reopen an earlier conversation" },
  { name: "login", description: "Sign in to the agent" },
  { name: "keys", description: "Show the keyboard shortcuts" },
  { name: "quit", description: "Leave; the conversation stays with the agent" },
];
const KEYS = `Enter        Send; while the agent works, add to what it is doing or queue
Shift+Enter  New line (or Ctrl+J)
Esc          Stop the agent
Ctrl+V       Paste an image (Alt+V where the terminal keeps Ctrl+V for text)
@            Complete a file name from anywhere below this folder
Tab          Complete a path
Alt+Up       Take queued messages back to edit them
Ctrl+O       Show full or short tool output and thinking
Shift+Tab    Next thinking level
Ctrl+L       Choose the model
Ctrl+C       Clear the input; twice to quit`;
const NAMES = { model: "model", thought_level: "thinking level", mode: "mode" };
const tokens = (count) => (count >= 1_000_000 ? `${+(count / 1_000_000).toFixed(1)}M` : count >= 1000 ? `${Math.round(count / 1000)}k` : String(count));

/** The file finder behind `@`. Pi downloads its own copy when there is none on the PATH. */
export function findFd(env = process.env) {
  const suffix = process.platform === "win32" ? ".exe" : "";
  const folders = [...(env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean), path.join(getAgentDir(), "bin")];
  for (const folder of folders) for (const name of ["fd", "fdfind"]) {
    const file = path.join(folder, `${name}${suffix}`);
    try { if (statSync(file).isFile()) return file; } catch { /* not here */ }
  }
  return null;
}

/** Images that can still be sent: a message may come back from the queue or the input history. */
const KEEP_IMAGES = 20;

export class ChatUi {
  #tui;
  #agentName;
  #session = null;
  #hub = null;
  #view;
  #transcript = new Container();
  #below = new Container();
  #views = new Map();
  #editor;
  #loader = null;
  #timer = null;
  #picker = null;
  #prompt = null;
  /** Stops waiting for a sign-in in the browser. */
  #cancelSignIn = null;
  #hint = "";
  #hintTimer = null;
  #lastKeyAt = 0;
  #quitArmedAt = 0;
  #off = [];
  #queued;
  #footer;
  #fd = findFd();
  #readImage;
  /** Marker number → image. The marker in the text decides whether an image is sent. */
  #images = new Map();
  #imageCount = 0;

  /** @param {{ agentName: string, cwd: string, terminal?: import("@earendil-works/pi-tui").Terminal, readImage?: typeof clipboardImage }} options */
  constructor({ agentName, cwd, terminal = new ProcessTerminal(), readImage = clipboardImage }) {
    this.#readImage = readImage;
    this.#agentName = agentName;
    this.#view = { expanded: false, cwd };
    this.#tui = new TuiMainScreen(terminal);
    this.done = new Promise((resolve) => { this.quit = resolve; });
    this.#editor = new Editor(this.#tui, editorTheme);
    this.#editor.onSubmit = (text) => this.#submit(text);
    // Deleting the whole line leaves its completions open. The editor has already been drawn by then.
    this.#editor.onChange = (text) => {
      if (!text && this.#editor.isShowingAutocomplete()) queueMicrotask(() => { this.#editor.setText(""); this.#tui.requestRender(); });
    };
    this.#queued = new Lines((width) => this.#drawQueue(width));
    this.#footer = new Lines((width) => this.#drawFooter(width));
    this.#tui.addChild(this.#transcript);
    this.#tui.addChild(this.#below);
    this.#tui.addInputListener((data) => this.#onKey(data));
  }

  start() {
    this.#busyLine(`Starting ${this.#agentName}`);
    this.#layout();
    this.#tui.start();
  }

  stop() {
    clearInterval(this.#timer);
    clearTimeout(this.#hintTimer);
    this.#loader?.stop();
    for (const off of this.#off.splice(0)) off();
    this.#loader = this.#picker = this.#prompt = null;
    if (!this.#tui.stopped) this.#release();
  }

  /** Give the terminal back, with the conversation left on it. */
  #release() {
    this.#below.clear();
    // The renderer blanks the cell under the cursor on its way out.
    this.#below.addChild(new Lines(() => [""]));
    this.#tui.renderNow();
    this.#tui.stop();
  }

  attach(session, hub) {
    this.#session = session;
    this.#hub = hub;
    session.signInHint = "Type /login in the terminal to sign in, then try again.";
    const on = (event, handler) => {
      session.on(event, handler);
      this.#off.push(() => session.off(event, handler));
    };
    on("opened", () => this.#redraw());
    on("item", (item, change) => this.#onItem(item, change));
    on("busy", () => this.#onBusy());
    on("queue", () => this.#refresh());
    on("permission", () => this.#layout());
    on("permission_closed", (_entry, option, by) => {
      if (by === "remote") this.#say(`${/^reject/.test(option?.kind) ? "✗" : "✓"} ${oneLine(option?.name)} · answered on the web`);
      this.#layout();
    });
    on("form", () => this.#layout());
    on("form_closed", ({ fields }, answers, by) => {
      const where = by === "remote" ? " · answered on the web" : "";
      if (answers) this.#say(fields.map((field) => `${oneLine(field.title)} → ${answerText(answers.get(field.id))}`).join("\n") + where);
      else if (["local", "remote"].includes(by)) this.#say(`Questions skipped${where && " on the web"}`);
      this.#layout();
    });
    for (const event of ["config", "usage"]) on(event, () => this.#refresh());
    on("title", () => { this.#title(); this.#refresh(); });
    on("commands", () => this.#commands());
    if (hub) hub.onStatus = () => this.#refresh();
    this.#redraw();
  }

  // --- drawing -----------------------------------------------------------------------------------------------------

  #refresh() {
    this.#queued.invalidate();
    this.#footer.invalidate();
    this.#tui.requestRender();
  }

  #redraw() {
    this.#transcript.clear();
    this.#views.clear();
    this.#view.cwd = this.#session.cwd;
    this.#transcript.addChild(new Lines((width) => ["", spread(`${color.bold(this.#agentName)} ${color.dim(this.#session.init?.agentInfo?.version ?? "")}`, color.dim("/keys for shortcuts"), width)]));
    for (const item of this.#session.items) this.#show(item);
    this.#commands();
    this.#title();
    this.#onBusy();
  }

  #show(item) {
    const view = itemView(item, this.#view);
    this.#views.set(item, view);
    this.#transcript.addChild(view);
  }

  #onItem(item, change) {
    if (change === "add") this.#show(item);
    else {
      const view = this.#views.get(item);
      if (view?.changed) view.changed(); else view?.invalidate();
    }
    this.#tui.requestRender();
  }

  #say(text) {
    this.#transcript.addChild(itemView({ type: "notice", text }, this.#view));
    this.#tui.requestRender();
  }

  #title() {
    const name = this.#session.name;
    this.#tui.terminal.setTitle(name ? `${name} · ${this.#agentName}` : this.#agentName);
  }

  #commands() {
    const own = new Set(COMMANDS.map((command) => command.name));
    const commands = this.#session.commands.filter((command) => !own.has(command.name))
      .map((command) => ({ name: oneLine(command.name), description: oneLine(command.description), argumentHint: command.input?.hint ? oneLine(command.input.hint) : undefined }));
    this.#editor.setAutocompleteProvider(new CombinedAutocompleteProvider([...COMMANDS, ...commands], this.#session.cwd, this.#fd));
  }

  /** What sits under the conversation: a question if there is one, otherwise the input. */
  #layout() {
    const open = [...this.#session?.permissions.values() ?? [], ...this.#session?.forms.values() ?? []];
    const [entry] = open;
    if (entry !== this.#prompt?.entry) {
      const shared = { entry, waiting: open.length - 1, lastKeyAt: this.#lastKeyAt, onStop: () => this.#stopAgent(), onTyping: (data) => this.#editor.handleInput(data) };
      this.#prompt = entry ? {
        entry,
        view: entry.fields
          ? new FormPrompt({ ...shared, agentName: this.#agentName, onAnswer: (answers) => this.#session.answerForm(entry.key, answers) })
          : new PermissionPrompt({ ...shared, onAnswer: (optionId) => this.#session.answerPermission(entry.key, optionId) }),
      } : null;
    }
    const focus = this.#prompt?.view ?? this.#picker ?? this.#editor;
    this.#below.clear();
    if (this.#loader && !this.#prompt) this.#below.addChild(this.#loader);
    this.#below.addChild(this.#queued);
    this.#below.addChild(focus);
    this.#below.addChild(this.#footer);
    this.#tui.setFocus(focus);
    this.#refresh();
  }

  #busyLine(message) {
    this.#loader?.stop();
    this.#loader = message === null ? null : new Loader(this.#tui, color.cyan, color.dim, message);
    this.#loader?.start();
  }

  #onBusy() {
    clearInterval(this.#timer);
    const { busy } = this.#session;
    const message = () => (this.#session.stopping ? "Stopping" : `Working ${duration(Date.now() - (this.#session.turnStartedAt ?? Date.now()))} · Esc to stop`);
    this.#busyLine(busy ? message() : null);
    if (busy) this.#timer = setInterval(() => this.#loader?.setMessage(message()), 1000);
    this.#layout();
  }

  #drawQueue(width) {
    const queue = this.#session?.queue ?? [];
    if (queue.length === 0) return this.#loader || this.#prompt || this.#picker ? [] : [""];
    return ["", ...queue.map((prompt) => spread(color.dim(`↳ ${oneLine(prompt.text)}`), color.dim(prompt.source === "remote" ? "queued on the web" : "queued"), width)),
      ...(queue.some((prompt) => prompt.source === "local") ? [spread(color.dim("  Alt+Up to edit"), "", width)] : [])];
  }

  #drawFooter(width) {
    const cwd = this.#view.cwd.startsWith(homedir()) ? `~${this.#view.cwd.slice(homedir().length)}` : this.#view.cwd;
    if (!this.#session) return [spread(color.dim(cwd), "", width)];
    const { usage, title } = this.#session;
    const mode = this.#session.current("mode");
    const settings = [this.#session.current("model"), this.#session.current("thought_level"), mode && mode.value !== optionChoices(this.#session.option("mode"))[0]?.value ? mode : null];
    const left = settings.filter(Boolean).map((choice) => oneLine(choice.name || choice.value)).join(" · ") || this.#agentName;
    const context = usage.used !== null && usage.size ? `${Math.round((usage.used / usage.size) * 100)}% of ${tokens(usage.size)}` : usage.used ? tokens(usage.used) : "";
    const web = { online: color.green("● web"), connecting: color.dim("○ web"), offline: color.yellow("○ web offline"), rejected: color.red("○ web: connect URL refused"), off: color.dim("no web server") }[this.#hub?.status] ?? "";
    return [
      this.#hint ? spread(color.yellow(this.#hint), "", width) : spread(color.dim(title ? `${cwd} · ${title}` : cwd), "", width),
      spread(color.dim(left), [context && color.dim(context), web].filter(Boolean).join(color.dim(" · ")), width),
    ];
  }

  #flash(text) {
    this.#hint = text;
    clearTimeout(this.#hintTimer);
    this.#hintTimer = setTimeout(() => { this.#hint = ""; this.#refresh(); }, 4000);
    this.#refresh();
  }

  // --- input -------------------------------------------------------------------------------------------------------

  #onKey(data) {
    if (isKeyRelease(data)) return undefined;
    // Terminal replies, such as to colour queries, arrive here too.
    if (!/^\x1b[\]P_]/.test(data)) queueMicrotask(() => { this.#lastKeyAt = Date.now(); });
    const consume = { consume: true };
    if (matchesKey(data, "ctrl+c") && !this.#picker) {
      if (this.#editor.getText() && !this.#prompt) { this.#editor.setText(""); this.#tui.requestRender(); }
      else if (Date.now() - this.#quitArmedAt < AGAIN_MS) this.quit("user");
      else { this.#quitArmedAt = Date.now(); this.#flash("Press Ctrl+C again to quit"); }
      return consume;
    }
    if (this.#cancelSignIn && matchesKey(data, "escape")) { this.#cancelSignIn(); return consume; }
    if (!this.#session) return undefined;
    if (matchesKey(data, "ctrl+o")) {
      this.#view.expanded = !this.#view.expanded;
      for (const view of this.#views.values()) view.invalidate();
      this.#tui.requestRender();
      return consume;
    }
    if (this.#prompt || this.#picker) return undefined;
    if (matchesKey(data, "ctrl+d") && !this.#editor.getText()) { this.quit("user"); return consume; }
    if (matchesKey(data, "escape") && !this.#editor.isShowingAutocomplete()) { this.#stopAgent(); return consume; }
    // Some terminals send an empty paste when the clipboard holds no text.
    if (matchesKey(data, "ctrl+v") || matchesKey(data, "alt+v") || data === "\x1b[200~\x1b[201~") { void this.#pasteImage(); return consume; }
    if (matchesKey(data, "ctrl+l")) { this.#choose("model"); return consume; }
    if (matchesKey(data, "shift+tab")) { this.#nextThinking(); return consume; }
    if (matchesKey(data, "alt+up") && this.#session.queue.some((prompt) => prompt.source === "local")) { this.#editQueued(); return consume; }
    return undefined;
  }

  async #pasteImage() {
    if (!this.#session.init?.agentCapabilities?.promptCapabilities?.image) return this.#flash(`${this.#agentName} does not accept images`);
    let image;
    try { image = await this.#readImage(); } catch (error) { return this.#flash(error.message); }
    if (image === null) return this.#flash("There is no image on the clipboard");
    this.#images.set(++this.#imageCount, image);
    if (this.#images.size > KEEP_IMAGES) this.#images.delete(this.#images.keys().next().value);
    this.#editor.insertTextAtCursor(`[image #${this.#imageCount}] `);
    this.#tui.requestRender();
  }

  /** The text, followed by the images its markers name. */
  #blocks(text) {
    const numbers = new Set([...text.matchAll(/\[image #(\d+)\]/g)].map((match) => Number(match[1])));
    return [{ type: "text", text }, ...[...numbers].flatMap((number) => (this.#images.has(number) ? [{ type: "image", ...this.#images.get(number) }] : []))];
  }

  #editQueued() {
    const texts = this.#session.unqueue("local").map((prompt) => prompt.text);
    if (texts.length === 0) return;
    this.#editor.setText([...texts, this.#editor.getExpandedText()].filter(Boolean).join("\n\n"));
    this.#tui.requestRender();
  }

  /** What was queued here goes back to the input: whoever stops the agent may not want it to carry on with that. */
  #stopAgent() {
    if (!this.#session.busy) return;
    this.#editQueued();
    this.#session.abort();
  }

  #submit(raw) {
    const text = raw.trim();
    if (!text) return;
    if (!this.#session) {
      this.#editor.setText(raw);
      this.#flash(`${this.#agentName} is still starting`);
      return;
    }
    this.#editor.addToHistory(text);
    const command = /^\/(\w+)$/.exec(text)?.[1];
    if (command && COMMANDS.some((each) => each.name === command)) return this.#run(command);
    this.#session.submit({ text, blocks: this.#blocks(text) });
  }

  #run(command) {
    switch (command) {
      case "model": return this.#choose("model");
      case "thinking": return this.#choose("thought_level");
      case "mode": return this.#choose("mode");
      case "new": return this.#try(() => this.#session.open());
      case "resume": return this.#try(async () => {
        const sessions = await this.#session.list();
        if (sessions.length === 0) return this.#flash("No earlier conversations here");
        const sessionId = await this.chooseSession(sessions, this.#session.sessionId);
        if (sessionId !== null && sessionId !== this.#session.sessionId) await this.#session.open({ sessionId });
      });
      case "login": return this.#try(() => this.signIn(this.#session));
      case "keys": return this.#say(KEYS);
      case "quit": return this.quit("user");
    }
  }

  async #try(action) {
    try { await action(); } catch (error) { this.#sayError(needsSignIn(error) ? `${error.message}. ${this.#session.signInHint}` : error.message); }
  }

  #sayError(text) {
    this.#transcript.addChild(itemView({ type: "notice", level: "error", text }, this.#view));
    this.#tui.requestRender();
  }

  /** Works before there is a conversation too. @returns {Promise<boolean>} false if the user gave up */
  async signIn(session) {
    if (session.busy) throw new Error("Wait for the agent to finish, or stop it first");
    if (session.authMethods.length === 0) throw new Error(`${this.#agentName} offers no way to sign in here. Run ${this.#agentName} on its own to sign in, then try again.`);
    const items = session.authMethods.map((method) => ({ value: method.id, label: oneLine(method.name) || method.id, description: oneLine(method.description ?? "") }));
    for (;;) {
      if (!this.#session) this.#busyLine(null);
      const id = await this.#pick(`Sign in to ${this.#agentName}`, items);
      if (id === null) return false;
      const method = session.authMethods.find((each) => each.id === id);
      try {
        if (method.type === "terminal") await this.#signInHere(session, method);
        else if (!await this.#signInElsewhere(session, method)) continue;
        this.#say("✓ Signed in");
        return true;
      } catch (error) {
        if (session.closed) throw error;
        this.#sayError(error.message);
      } finally {
        if (this.#session) this.#onBusy(); else { this.#busyLine(`Starting ${this.#agentName}`); this.#layout(); }
      }
    }
  }

  /** @returns {Promise<boolean>} false if the user stopped waiting */
  async #signInElsewhere(session, method) {
    const waiting = new AbortController();
    this.#cancelSignIn = () => waiting.abort();
    this.#busyLine(`Waiting for "${oneLine(method.name) || method.id}", which may open your browser · Esc to cancel`);
    this.#layout();
    try {
      await session.authenticate(method.id, waiting.signal);
      return true;
    } catch (error) {
      if (waiting.signal.aborted) return false;
      throw error;
    } finally {
      this.#cancelSignIn = null;
    }
  }

  /** Lets the agent's own sign-in use this terminal. */
  async #signInHere(session, method) {
    this.#busyLine(null);
    this.#release();
    // Ctrl+C is for the sign-in, but reaches us as well.
    const ignore = () => {};
    process.on("SIGINT", ignore);
    let code;
    try {
      process.stderr.write(`\nRunning: ${oneLine([session.command, ...session.loginArgs(method)].join(" "))}\n\n`);
      code = await new Promise((resolve, reject) => session.startLogin(method).once("error", reject).once("exit", resolve));
    } finally {
      process.off("SIGINT", ignore);
      this.#tui.start();
      this.#busyLine(`Starting ${this.#agentName}`);
      this.#layout();
      this.#tui.requestRender(true);
    }
    if (code !== 0) throw new Error("The sign-in did not finish");
    await session.restart();
  }

  /** @returns {Promise<string | null>} */
  #pick(title, items, current) {
    return new Promise((resolve) => {
      const close = (value) => { this.#picker = null; this.#layout(); resolve(value); };
      this.#picker = new Picker({ title, items, current, onSelect: close, onCancel: () => close(null) });
      this.#layout();
    });
  }

  async chooseSession(sessions, current) {
    const items = sessions.map((session) => ({ value: session.sessionId, label: oneLine(session.title) || session.sessionId, description: session.updatedAt ? new Date(session.updatedAt).toLocaleString() : "" }));
    const starting = this.#session === null;
    if (starting) this.#busyLine(null);
    const sessionId = await this.#pick("Reopen a conversation", items, current);
    if (starting && sessionId !== null) { this.#busyLine("Loading"); this.#layout(); }
    return sessionId;
  }

  #choose(category) {
    const option = this.#session.option(category);
    if (!option) return this.#flash(`${this.#agentName} has no ${NAMES[category]} setting`);
    const items = optionChoices(option).map((choice) => ({ value: choice.value, label: oneLine(choice.name || choice.value), description: oneLine(choice.description ?? "") }));
    return this.#try(async () => {
      const value = await this.#pick(`Choose the ${NAMES[category]}`, items, option.currentValue);
      if (value !== null) await this.#session.setOption(category, value);
    });
  }

  #nextThinking() {
    const option = this.#session.option("thought_level");
    if (!option) return this.#flash(`${this.#agentName} has no thinking level setting`);
    const values = optionChoices(option).map((choice) => choice.value);
    return this.#try(() => this.#session.setOption("thought_level", values[(values.indexOf(option.currentValue) + 1) % values.length]));
  }
}

/** Runs until the user leaves or the agent stops. @returns {Promise<number>} the exit code */
export async function runTui(options, terminal) {
  const { name, cwd } = options.agent;
  const ui = new ChatUi({ agentName: name, cwd, terminal });
  for (const signal of ["SIGTERM", "SIGHUP"]) process.once(signal, () => ui.quit("signal"));
  ui.start();
  const cancelled = Symbol();
  let session = null, hub = null, reason;
  try {
    const agent = { ...options.agent, clientCapabilities: { auth: { terminal: true }, ...ASKS } };
    const opening = openSession({ ...options, agent }, async (sessions) => {
      const sessionId = await ui.chooseSession(sessions);
      if (sessionId === null) ui.quit("user");
      return sessionId ?? new Promise(() => {});
    }, (starting) => ui.signIn(starting));
    opening.catch(() => {});
    session = await Promise.race([opening, ui.done.then(() => cancelled)]);
    if (session === cancelled) return 0;
    const said = [];
    if (options.hub) hub = new HubRunner({ session, log: (text) => { said.push(text); said.splice(0, said.length - 20); } });
    ui.attach(session, hub);
    session.once("closed", () => ui.quit("agent"));
    if (hub) {
      hub.onTerminate = () => ui.quit("web");
      void hub.start().catch((error) => session.notice(`Not on the web: ${error.message}`, "error"));
    }
    reason = await ui.done;
  } finally {
    ui.stop();
    hub?.stop();
    if (session !== cancelled) await session?.close();
  }
  const out = (text) => process.stderr.write(`${text}\n`);
  if (reason === "agent") out(`${name} stopped unexpectedly.${session.stderr ? `\n${session.stderr}` : ""}`);
  if (reason === "web") out("Closed from the web.");
  if (session.items.some((item) => item.type === "user") && options.label) out(`Continue with: ${options.label} --resume ${session.sessionId}`);
  return reason === "agent" ? 1 : 0;
}
