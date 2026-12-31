/** What the terminal chat is drawn from. Every line must fit the given width: pi-tui refuses longer ones. */

import { fuzzyFilter, Input, isKeyRelease, Markdown, matchesKey, SelectList, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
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
