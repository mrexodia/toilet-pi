/** Describes an ACP tool call the way Pi names its own tools, so both the terminal and the web draw it properly. */

import { stripVTControlCharacters } from "node:util";
import { lineDiff } from "./diff.js";

/** Agent output goes to a terminal: drop escape sequences and control characters, keep tabs and newlines. */
export function clean(text) {
  return stripVTControlCharacters(String(text ?? "")).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export const oneLine = (text) => clean(text).replace(/\s+/g, " ").trim();

/** `agy` reports finished edits as `/C:/dir/file`. */
export function cleanPath(path) {
  const text = oneLine(path);
  return /^\/[A-Za-z]:[\\/]/.test(text) ? text.slice(1).replaceAll("/", "\\") : text;
}

export function contentText(block) {
  switch (block?.type) {
    case "text": return clean(block.text);
    case "image": return "[image]";
    case "audio": return "[audio]";
    case "resource_link": return `[${oneLine(block.name || block.uri)}]`;
    case "resource": return typeof block.resource?.text === "string" ? clean(block.resource.text) : `[${oneLine(block.resource?.uri || "resource")}]`;
    default: return "";
  }
}

/** The first of `keys` in `input` that holds text, ignoring case and separators (`CommandLine`, `file_path`). */
function pick(input, ...keys) {
  if (!input || typeof input !== "object") return undefined;
  const normal = (key) => key.toLowerCase().replace(/[_-]/g, "");
  for (const key of keys) {
    for (const [name, value] of Object.entries(input)) if (normal(name) === key && typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

function outputText(call) {
  const parts = [];
  for (const item of Array.isArray(call.content) ? call.content : []) {
    if (item?.type === "content") parts.push(contentText(item.content));
  }
  let text = parts.filter(Boolean).join("\n");
  if (!text) {
    const raw = call.rawOutput;
    if (typeof raw === "string") text = clean(raw);
    else if (raw && typeof raw === "object") text = clean(pick(raw, "output", "stdout", "text", "message", "error") ?? "");
  }
  // agy wraps every command's output in the same two sentences.
  return text.replace(/^Command exited with code 0\.\n\n(Command output:\n|No output from the command\.)/, "").replace(/^\n+|\s+$/g, "");
}

const DONE = new Set(["completed", "failed", "cancelled"]);
export const isDone = (status) => DONE.has(status);

/** @returns {{ toolName: string, args: object, title: string, text: string, details?: object, isError: boolean }} */
export function describeTool(call) {
  const input = call.rawInput ?? call.args;
  const diffs = (Array.isArray(call.content) ? call.content : []).filter((item) => item?.type === "diff");
  const path = cleanPath(diffs[0]?.path || pick(input, "path", "filepath", "absolutepath", "targetfile", "file") || call.locations?.[0]?.path || "");
  const command = pick(input, "command", "commandline", "cmd", "script");
  const text = outputText(call);
  const exitCode = call.rawOutput?.exit_code ?? call.rawOutput?.exitCode;
  const isError = call.status === "failed" || call.status === "cancelled" || (Number.isInteger(exitCode) && exitCode !== 0);
  const title = oneLine(call.title) || oneLine(call.name) || "tool";
  const base = { title, text, isError };

  if (call.kind === "execute" || (command && !call.kind)) return { ...base, toolName: "bash", args: { command: clean(command ?? title) } };
  if (call.kind === "read" && path) return { ...base, toolName: "read", args: { path } };
  if (call.kind === "edit" && path) {
    const created = diffs.length === 1 && (diffs[0].oldText === undefined || diffs[0].oldText === null);
    const content = created ? diffs[0].newText : pick(input, "content", "contents", "filecontent");
    if (content !== undefined && (created || diffs.length === 0)) return { ...base, toolName: "write", args: { path, content: clean(content) } };
    const each = diffs.map((item) => ({ path: cleanPath(item.path), ...lineDiff(clean(item.oldText), clean(item.newText)) }));
    const several = new Set(each.map((item) => item.path)).size > 1;
    const diff = each.map((item) => (several ? `${item.path}\n${item.diff}` : item.diff)).join("\n");
    return { ...base, toolName: "edit", args: { path }, ...(diff ? { details: { diff, firstChangedLine: each[0].firstChangedLine } } : {}) };
  }
  // Pi's own names would make the web look for arguments that are not there.
  return { ...base, toolName: title, args: input && typeof input === "object" ? input : {} };
}

/** The header a terminal shows for a described tool. */
export function toolHeader(tool) {
  if (tool.toolName === "bash") return `$ ${tool.args.command}`;
  if (["read", "write", "edit"].includes(tool.toolName)) return `${tool.toolName} ${tool.args.path}`;
  return tool.title;
}

export function planText(entries) {
  const marks = { completed: "✓", in_progress: "→" };
  return (Array.isArray(entries) ? entries : []).map((entry) => `${marks[entry?.status] ?? "○"} ${oneLine(entry?.content)}`).join("\n");
}
