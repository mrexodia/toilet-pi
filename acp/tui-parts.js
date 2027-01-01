/** What the terminal chat is drawn from. Every line must fit the given width: pi-tui refuses longer ones. */

import { fuzzyFilter, Input, isKeyRelease, Markdown, matchesKey, SelectList, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { answerText, problemWith } from "./form.js";
import { oneLine, toolHeader } from "./tools.js";

const plain = Boolean(process.env.NO_COLOR);
const sgr = (open, close) => (text) => (plain || text === "" ? text : `\x1b[${open}m${text}\x1b[${close}m`);
/** The terminal's own colours, so the chat fits light and dark themes. */
export const color = {
  bold: sgr(1, 22), dim: sgr(2, 22), italic: sgr(3, 23), underline: sgr(4, 24), strike: sgr(9, 29),
  red: sgr(31, 39), green: sgr(32, 39), yellow: sgr(33, 39), blue: sgr(34, 39), magenta: sgr(35, 39), cyan: sgr(36, 39),
};

export const selectTheme = {
  selectedPrefix: color.cyan, selectedText: (text) => color.cyan(color.bold(text)), description: color.dim, scrollInfo: color.dim, noMatch: color.dim,
};
export const editorTheme = { borderColor: color.dim, selectList: selectTheme };
const markdownTheme = {
  heading: (text) => color.bold(color.cyan(text)), link: color.blue, linkUrl: color.dim, code: color.cyan, codeBlock: (text) => text, codeBlockBorder: color.dim,
  quote: color.italic, quoteBorder: color.dim, hr: color.dim, listBullet: color.cyan, bold: color.bold, italic: color.italic,
  strikethrough: color.strike, underline: color.underline,
};

const PREVIEW_LINES = 8;
const EXPANDED_LINES = 400;
const wrap = (text, width) => wrapTextWithAnsi(text.replace(/\t/g, "  "), Math.max(1, width));

/** Lines behind a marker: the first one carries it, the rest are indented as far. */
function marked(marker, text, width, style = (line) => line) {
  const indent = " ".repeat(visibleWidth(marker));
  return wrap(text, width - indent.length).map((line, index) => truncateToWidth(`${index === 0 ? marker : indent}${style(line)}`, width));
}

/** Redraws only when its width or its content changed. */
class Cached {
  #width = -1;
  #lines = null;
  invalidate() { this.#lines = null; }
  render(width) {
    if (this.#lines === null || this.#width !== width) {
      this.#width = width;
      this.#lines = this.draw(width);
    }
    return this.#lines;
  }
}

export class Lines extends Cached {
  constructor(draw) { super(); this.draw = draw; }
}

class UserView extends Cached {
  constructor(item) { super(); this.item = item; }
  draw(width) {
    const web = this.item.source === "remote";
    const lines = wrap(this.item.text, width - (web ? 12 : 2)).map((line) => `${color.cyan("▌ ")}${line}`);
    return ["", ...lines.map((line, index) => (web && index === 0 ? spread(line, color.dim("from web"), width) : truncateToWidth(line, width)))];
  }
}

class AssistantView {
  #markdown = new Markdown("", 0, 0, markdownTheme);
  #thinking;
  constructor(item, view) {
    this.item = item;
    this.#thinking = new Lines((width) => {
      const lines = wrap(this.item.thinking.trim(), width - 2);
      const shown = view.expanded || lines.length <= PREVIEW_LINES ? lines : [...lines.slice(0, PREVIEW_LINES - 1), "…"];
      return shown.map((line) => truncateToWidth(`  ${color.dim(color.italic(line))}`, width));
    });
    this.changed();
  }
  changed() {
    this.#markdown.setText(this.item.text.trimEnd());
    this.#thinking.invalidate();
  }
  invalidate() { this.#markdown.invalidate(); this.#thinking.invalidate(); }
  render(width) {
    const lines = [];
    if (this.item.thinking.trim()) lines.push("", ...this.#thinking.render(width));
    if (this.item.text.trim()) lines.push("", ...this.#markdown.render(width));
    return lines;
  }
}

const diffColor = (line) => (line.startsWith("+") ? color.green : line.startsWith("-") ? color.red : color.dim);

/** What a tool call is about, for the transcript and for permission prompts. */
export function toolBody(tool, width, max, tail = false) {
  let lines, style = () => color.dim;
  if (tool.details?.diff) { lines = tool.details.diff.split("\n"); style = diffColor; }
  else lines = (tool.toolName === "write" && !tool.isError ? tool.args.content.replace(/\n$/, "") : tool.text).split("\n");
  // A read shows what file it was; its text would only push the conversation away.
  if (lines.length === 1 && lines[0] === "") return [];
  const hidden = lines.length - max;
  if (hidden > 1) lines = tail ? lines.slice(-max) : lines.slice(0, max);
  const out = lines.map((line) => truncateToWidth(style(line)(line.replace(/\t/g, "  ")), Math.max(1, width), "…"));
  if (hidden > 1) out[tail ? "unshift" : "push"](color.dim(truncateToWidth(`… ${hidden} more lines`, Math.max(1, width))));
  return out;
}

class ToolView extends Cached {
  constructor(item, view) { super(); this.item = item; this.view = view; }
  draw(width) {
    const { tool, done, startedAt, endedAt, call } = this.item;
    const { cwd, expanded } = this.view;
    const state = !done ? color.yellow : call.status === "cancelled" ? color.dim : tool.isError ? color.red : color.green;
    let header = oneLine(toolHeader(tool));
    if (tool.args.path?.startsWith(cwd) && /[\\/]/.test(tool.args.path[cwd.length] ?? "")) header = `${tool.toolName} ${tool.args.path.slice(cwd.length + 1)}`;
    const seconds = done && endedAt - startedAt >= 1000 ? color.dim(` ${duration(endedAt - startedAt)}`) : "";
    const lines = ["", truncateToWidth(`${state("●")} ${color.bold(truncateToWidth(header, Math.max(1, width - 2 - visibleWidth(seconds)), "…"))}${seconds}`, width)];
    if (tool.toolName === "read" && !expanded && !tool.isError) return lines;
    const body = toolBody(tool, width - 2, expanded ? EXPANDED_LINES : PREVIEW_LINES, tool.toolName === "bash");
    return [...lines, ...body.map((line) => `  ${line}`)];
  }
}

export function duration(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
}

/** @param {{ expanded: boolean, cwd: string }} view shared by all items */
export function itemView(item, view) {
  switch (item.type) {
    case "user": return new UserView(item);
    case "assistant": return new AssistantView(item, view);
    case "tool": return new ToolView(item, view);
    case "plan": return new Lines((width) => ["", ...item.text.split("\n").flatMap((line) => marked(`${line.slice(0, 1)} `, line.slice(2), width, line.startsWith("✓") ? color.dim : undefined))]);
    default: return new Lines((width) => ["", ...marked(item.level === "error" ? color.red("✗ ") : "", item.text, width, item.level === "error" ? color.red : color.dim)]);
  }
}

/** A line with something at each end; the left side gives way. */
export function spread(left, right, width) {
  const end = truncateToWidth(right, width);
  const room = width - visibleWidth(end) - (end ? 2 : 0);
  if (room < 1) return end;
  const start = truncateToWidth(left, room, "…");
  return `${start}${" ".repeat(Math.max(0, width - visibleWidth(start) - visibleWidth(end)))}${end}`;
}

/** A list to choose from; typing narrows it down. */
export class Picker {
  focused = true;
  #title;
  #items;
  #input = new Input();
  #list;
  #max;

  /** @param {{ title: string, items: { value: string, label: string, description?: string }[], current?: string, max?: number, onSelect: Function, onCancel: Function }} options */
  constructor({ title, items, current, max = 10, onSelect, onCancel }) {
    this.#title = title;
    this.#items = items;
    this.#max = max;
    this.onSelect = onSelect;
    this.onCancel = onCancel;
    this.#input.focused = true;
    this.#fill(items, Math.max(0, items.findIndex((item) => item.value === current)));
  }
  #fill(items, index = 0) {
    this.#list = new SelectList(items, this.#max, selectTheme, { minPrimaryColumnWidth: 24, maxPrimaryColumnWidth: 60 });
    this.#list.setSelectedIndex(index);
    this.#list.onSelect = (item) => this.onSelect(item.value);
    this.#list.onCancel = () => this.onCancel();
  }
  invalidate() { this.#list.invalidate(); }
  handleInput(data) {
    if (["up", "down", "pageUp", "pageDown", "enter", "escape", "ctrl+c"].some((key) => matchesKey(data, key))) return this.#list.handleInput(data);
    const before = this.#input.getValue();
    this.#input.handleInput(data);
    const query = this.#input.getValue();
    if (query !== before) this.#fill(query.trim() ? fuzzyFilter(this.#items, query, (item) => `${item.label} ${item.description ?? ""}`) : this.#items);
  }
  render(width) {
    return ["", truncateToWidth(color.bold(this.#title), width), ...(this.#items.length > this.#max ? this.#input.render(width) : []), ...this.#list.render(width),
      truncateToWidth(color.dim("↑↓ choose · Enter select · Esc cancel"), width)];
  }
}

/** Keys typed this soon after each other are one stretch of typing. */
const TYPING_MS = 700;

/** Asks about one permission request. */
export class PermissionPrompt {
  focused = true;
  #entry;
  #waiting;
  #list;
  #typingUntil;
  #onTyping;

  /** @param {{ entry: object, waiting: number, lastKeyAt: number, onAnswer: (optionId: string) => void, onStop: () => void, onTyping: (data: string) => void }} options */
  constructor({ entry, waiting, lastKeyAt, onAnswer, onStop, onTyping }) {
    this.#entry = entry;
    this.#waiting = waiting;
    this.#onTyping = onTyping;
    // The prompt can appear in the middle of a sentence. That sentence must not answer it.
    this.#typingUntil = lastKeyAt + TYPING_MS;
    const items = entry.options.map((option, index) => ({ value: option.optionId, label: `${index + 1}. ${oneLine(option.name) || option.optionId}` }));
    this.#list = new SelectList(items, 9, selectTheme);
    this.#list.onSelect = (item) => onAnswer(item.value);
    this.#list.onCancel = onStop;
    this.pick = (index) => { if (items[index]) onAnswer(items[index].value); };
  }
  invalidate() {}
  handleInput(data) {
    if (isKeyRelease(data)) return;
    if (Date.now() < this.#typingUntil && !matchesKey(data, "escape")) {
      this.#typingUntil = Date.now() + TYPING_MS;
      if (!matchesKey(data, "enter")) this.#onTyping(data);
      return;
    }
    if (/^[1-9]$/.test(data)) this.pick(Number(data) - 1);
    else this.#list.handleInput(data);
  }
  render(width) {
    const { tool } = this.#entry;
    const title = tool.toolName === "bash" ? "Run this command?" : tool.args.path ? `Allow: ${toolHeader(tool)}` : `Allow: ${tool.title}`;
    const body = tool.toolName === "bash" ? wrap(tool.args.command, width - 2) : toolBody(tool, width - 2, 16);
    // Every line of a command matters, but the choices must stay on screen.
    const shown = body.length > 30 ? [...body.slice(0, 29), color.yellow(`… ${body.length - 29} more lines not shown`)] : body;
    return ["", ...marked("", oneLine(title), width, (line) => color.bold(color.yellow(line))), ...shown.map((line) => truncateToWidth(`  ${line}`, width)), "", ...this.#list.render(width),
      truncateToWidth(color.dim(`Enter or number to answer · Esc to stop the agent${this.#waiting > 0 ? ` · ${this.#waiting} more waiting` : ""}`), width)];
  }
}

const MAX_ROWS = 12;

/** Asks the questions of one form, one at a time, and shows the answers before they are sent. */
export class FormPrompt {
  focused = true;
  #entry;
  #agentName;
  #waiting;
  #typingUntil;
  #onAnswer;
  #onStop;
  #onTyping;
  #answers = new Map();
  /** The question on screen; one past the last is the overview. */
  #index = 0;
  #cursor = 0;
  #checked = new Set();
  #text = "";
  /** Where your own words are typed, while they are. */
  #input = null;
  #problem = "";

  /** @param {{ entry: object, agentName: string, waiting: number, lastKeyAt: number, onAnswer: (answers: Map<string, object | null> | null) => void, onStop: () => void, onTyping: (data: string) => void }} options */
  constructor({ entry, agentName, waiting, lastKeyAt, onAnswer, onStop, onTyping }) {
    this.#entry = entry;
    this.#agentName = agentName;
    this.#waiting = waiting;
    this.#typingUntil = lastKeyAt + TYPING_MS;
    this.#onAnswer = onAnswer;
    this.#onStop = onStop;
    this.#onTyping = onTyping;
    this.#show(0);
  }

  get #field() { return this.#entry.fields[this.#index]; }

  /** What can be chosen: options, your own words, and not answering. */
  get #rows() {
    const field = this.#field;
    if (!field) return [{ label: "Send these answers", run: () => this.#onAnswer(this.#answers) }, { label: "Change them", run: () => this.#show(0) }];
    const own = field.other ? [{ label: this.#text ? `Your own words: ${oneLine(this.#text)}` : "Your own words…", checked: this.#text !== "", run: () => (field.many && this.#text ? this.#finish() : this.#type()), toggle: () => (this.#text ? (this.#text = "") : this.#type()) }] : [];
    return [
      ...field.options.map((option) => ({
        label: option.label, description: option.description, checked: this.#checked.has(option),
        run: () => {
          if (!field.many) this.#checked = new Set([option]), this.#text = "";
          else if (this.#checked.size === 0 && !this.#text) this.#checked.add(option);
          this.#finish();
        },
        toggle: () => { if (!this.#checked.delete(option)) this.#checked.add(option); },
      })),
      ...own,
      field.required ? { label: "Decline to answer", quiet: true, run: () => this.#onAnswer(null) } : { label: "Skip this question", quiet: true, run: () => this.#answer(null) },
    ];
  }

  #show(index) {
    this.#index = index;
    this.#problem = "";
    this.#input = null;
    this.#cursor = 0;
    this.#checked = new Set();
    this.#text = "";
    const field = this.#field;
    if (!field) return;
    const before = this.#answers.get(field.id);
    const defaults = [field.schema.default ?? []].flat();
    if (before === undefined) {
      for (const option of field.options) if (defaults.includes(option.value)) this.#checked.add(option);
      if (field.options.length === 0) this.#text = defaults.length > 0 ? String(defaults[0]) : "";
    } else if (before !== null) { this.#checked = new Set(before.picked); this.#text = before.text; }
    const chosen = this.#rows.findIndex((row) => row.checked);
    this.#cursor = before === null ? this.#rows.length - 1 : Math.max(0, chosen);
    if (field.options.length === 0 && before !== null) this.#type();
  }

  #type() {
    this.#input = new Input();
    this.#input.focused = true;
    this.#input.setValue(this.#text);
    this.#input.handleInput("\x05");
  }

  #finish() { this.#answer({ picked: this.#field.options.filter((each) => this.#checked.has(each)), text: this.#text }); }

  #answer(answer) {
    this.#problem = problemWith(this.#field, answer) ?? "";
    if (this.#problem) return;
    this.#answers.set(this.#field.id, answer);
    if (this.#entry.fields.length === 1) this.#onAnswer(this.#answers); else this.#show(this.#index + 1);
  }

  #typed() {
    const text = this.#input.getValue().trim(), field = this.#field;
    if (field.options.length === 0) return this.#answer(text === "" && !field.required ? null : { picked: [], text });
    this.#input = null;
    this.#text = text;
    if (!text) return;
    if (field.many) return;
    this.#checked.clear();
    this.#answer({ picked: [], text });
  }

  invalidate() {}
  handleInput(data) {
    if (isKeyRelease(data)) return;
    if (Date.now() < this.#typingUntil && !matchesKey(data, "escape")) {
      this.#typingUntil = Date.now() + TYPING_MS;
      if (!matchesKey(data, "enter")) this.#onTyping(data);
      return;
    }
    if (matchesKey(data, "left") && this.#index > 0 && !this.#input?.getValue()) return this.#show(this.#index - 1);
    if (this.#input) {
      if (matchesKey(data, "enter")) this.#typed();
      else if (!matchesKey(data, "escape")) { this.#problem = ""; this.#input.handleInput(data); }
      else if (this.#field.options.length > 0) this.#input = null;
      else this.#onStop();
      return;
    }
    const rows = this.#rows;
    const many = this.#field?.many;
    if (matchesKey(data, "escape")) this.#onStop();
    else if (matchesKey(data, "up")) this.#cursor = (this.#cursor + rows.length - 1) % rows.length;
    else if (matchesKey(data, "down")) this.#cursor = (this.#cursor + 1) % rows.length;
    else if (matchesKey(data, "enter")) rows[this.#cursor].run();
    else if (many && data === " ") { this.#problem = ""; rows[this.#cursor].toggle?.(); }
    else if (/^[1-9]$/.test(data) && rows[Number(data) - 1]) {
      this.#cursor = Number(data) - 1;
      const row = rows[this.#cursor];
      if (many && row.toggle) row.toggle(); else row.run();
    }
  }

  render(width) {
    const { message, fields } = this.#entry;
    const field = this.#field;
    const progress = fields.length === 1 ? "" : field ? ` · question ${this.#index + 1} of ${fields.length}` : " · your answers";
    const lines = ["", ...marked("", `${this.#agentName} asks${message ? `: ${oneLine(message)}` : ""}${progress}`, width, color.dim)];
    if (field) {
      lines.push(...field.title.split("\n").flatMap((line) => marked("", line, width, (part) => color.bold(color.yellow(part)))));
      if (field.description) lines.push(...marked("", field.description, width, color.dim));
    } else for (const each of fields) lines.push(...marked("", oneLine(each.title), width), ...marked("  ", answerText(this.#answers.get(each.id)), width, color.cyan));
    lines.push("");
    if (!this.#input || field.options.length > 0) lines.push(...this.#drawRows(width));
    if (this.#input) lines.push(...this.#input.render(width));
    if (this.#problem) lines.push(...marked("", this.#problem, width, color.red));
    const keys = this.#input ? ["Enter to answer", field.options.length > 0 ? "Esc to go back to the list" : "Esc to stop the agent"]
      : [field?.many ? "Space or number to mark · Enter when done" : "Enter or number to choose", "Esc to stop the agent"];
    if (this.#index > 0) keys.splice(1, 0, "← previous question");
    if (this.#waiting > 0) keys.push(`${this.#waiting} more waiting`);
    return [...lines, ...marked("", keys.join(" · "), width, color.dim)];
  }

  #drawRows(width) {
    const rows = this.#rows;
    const first = Math.max(0, Math.min(this.#cursor - Math.floor(MAX_ROWS / 2), rows.length - MAX_ROWS));
    const lines = rows.slice(first, first + MAX_ROWS).flatMap((row, offset) => {
      const index = first + offset;
      const here = index === this.#cursor && !this.#input;
      const mark = this.#field?.many && row.toggle ? (row.checked ? "[x] " : "[ ] ") : "";
      const style = here ? (text) => color.cyan(color.bold(text)) : row.quiet ? color.dim : undefined;
      const marker = `${here ? color.cyan("→ ") : "  "}${mark}${index + 1}. `;
      return [...marked(marker, row.label, width, style), ...(row.description ? marked(" ".repeat(visibleWidth(marker)), row.description, width, color.dim) : [])];
    });
    return rows.length > MAX_ROWS ? [...lines, color.dim(truncateToWidth(`  (${this.#cursor + 1}/${rows.length})`, width))] : lines;
  }
}
