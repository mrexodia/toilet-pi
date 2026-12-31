import { createHash } from "node:crypto";
import { buildEarlierPage, historyPageBudget } from "../../history-page.js";

export const MAX_TEXT_BYTES = 50 * 1024;
export const MAX_HISTORY_BYTES = 4 * 1024 * 1024;
const MAX_ENTRY_ID_LENGTH = 128;
const MAX_STRUCTURED_DEPTH = 6;
const MAX_STRUCTURED_KEYS = 50;
const MAX_STRUCTURED_ARRAY = 50;
const MAX_STRUCTURED_STRING_BYTES = 4 * 1024;
const MAX_STRUCTURED_TOTAL_BYTES = 16 * 1024;
const TRUNCATED = "\n... (truncated for toilet-pi)";

function textContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

export function boundedText(value, maxBytes = MAX_TEXT_BYTES) {
  const text = String(value || "");
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(TRUNCATED));
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  if (low > 0 && low < text.length) {
    const lastCode = text.charCodeAt(low - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) low--;
  }
  return `${text.slice(0, low)}${TRUNCATED}`;
}

export function boundedEntryId(id) {
  const value = String(id ?? "");
  if (value.length <= MAX_ENTRY_ID_LENGTH) return value;
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 16);
  const prefixLen = MAX_ENTRY_ID_LENGTH - 1 - hash.length;
  return `${value.slice(0, prefixLen)}_${hash}`;
}

export function sanitizeStructuredData(value, {
  maxDepth = MAX_STRUCTURED_DEPTH,
  maxKeys = MAX_STRUCTURED_KEYS,
  maxArray = MAX_STRUCTURED_ARRAY,
  maxStringBytes = MAX_STRUCTURED_STRING_BYTES,
  maxTotalBytes = MAX_STRUCTURED_TOTAL_BYTES,
} = {}) {
  if (value === undefined) return undefined;
  const budget = { remaining: maxTotalBytes };
  const ancestors = new Set();

  function spend(bytes) {
    budget.remaining -= bytes;
    return budget.remaining >= 0;
  }

  function visit(node, depth) {
    if (node === null || typeof node === "boolean") {
      spend(5);
      return node;
    }
    if (typeof node === "number") {
      spend(16);
      return Number.isFinite(node) ? node : null;
    }
    if (typeof node === "bigint") {
      const str = String(node);
      const bounded = boundedText(str, maxStringBytes);
      spend(Buffer.byteLength(bounded) + 2);
      return bounded;
    }
    if (typeof node === "string") {
      const limit = Math.min(maxStringBytes, Math.max(64, budget.remaining));
      const bounded = boundedText(node, limit);
      spend(Buffer.byteLength(bounded) + 2);
      return bounded;
    }
    if (typeof node !== "object") {
      return undefined;
    }
    if (ancestors.has(node)) {
      spend(12);
      return "[circular]";
    }
    if (depth >= maxDepth) {
      spend(13);
      return "[truncated]";
    }
    if (budget.remaining <= 0) {
      return "[truncated]";
    }
    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        const result = [];
        const limit = Math.min(node.length, maxArray);
        for (let i = 0; i < limit; i++) {
          if (budget.remaining <= 0) {
            result.push(`... (+${node.length - i} more)`);
            return result;
          }
          const item = visit(node[i], depth + 1);
          result.push(item === undefined ? null : item);
        }
        if (node.length > limit) {
          result.push(`... (+${node.length - limit} more)`);
        }
        return result;
      }
      const keys = Object.keys(node);
      const result = {};
      let added = 0;
      for (let i = 0; i < keys.length; i++) {
        const rawKey = keys[i];
        const rawVal = node[rawKey];
        if (rawVal === undefined || typeof rawVal === "function" || typeof rawVal === "symbol") continue;
        if (added >= maxKeys || budget.remaining <= 0) {
          result["...truncatedKeys"] = keys.length - i;
          break;
        }
        const key = boundedText(rawKey, Math.min(256, maxStringBytes));
        spend(Buffer.byteLength(key) + 4);
        const sanitized = visit(rawVal, depth + 1);
        if (sanitized !== undefined) {
          result[key] = sanitized;
          added++;
        }
      }
      return result;
    } finally {
      ancestors.delete(node);
    }
  }

  return visit(value, 0);
}

function structuredErrorText(error) {
  if (!error) return "";
  if (typeof error === "string") return error;
  return typeof error.message === "string" ? error.message : "";
}

function isInterruptedError(error) {
  const type = typeof error?.type === "string" ? error.type : "";
  const message = structuredErrorText(error);
  return /(?:interrupt|abort)/i.test(type) ||
    /^(?:step|request|operation)\s+(?:was\s+)?interrupted\b/i.test(message);
}

function toolText(content) {
  if (!Array.isArray(content)) return textContent(content);
  return content
    .map((part) => {
      if (part?.type === "text") return part.text || "";
      if (part?.type === "file") return `[file: ${part.name || part.uri || "attachment"}]`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

export function projectToolResult(messageID, part, timestamp) {
  return {
    entryId: boundedEntryId(`${messageID}:${part.id}`),
    role: "toolResult",
    timestamp: part.time?.completed ?? timestamp,
    toolCallId: part.id,
    toolName: part.name || "tool",
    text: part.state.status === "error"
      ? [structuredErrorText(part.state.error), toolText(part.state.content)].filter(Boolean).join("\n")
      : toolText(part.state.content),
    isError: part.state.status === "error",
    args: part.state.input,
    details: part.state.metadata,
    durationMs: typeof part.time?.ran === "number" && typeof part.time?.completed === "number" &&
      Number.isFinite(part.time.ran) && Number.isFinite(part.time.completed)
      ? Math.max(0, part.time.completed - part.time.ran) : undefined,
  };
}

function projectMessage(message) {
  if (!message || typeof message !== "object") return [];
  const timestamp = message.time?.created;

  if (message.type === "user") {
    if (!message.text) return [];
    return [{
      entryId: boundedEntryId(message.id),
      role: "user",
      timestamp,
      text: message.text,
      ...(message.metadata?.toiletPiInputId
        ? { remoteInputId: String(message.metadata.toiletPiInputId) }
        : {}),
    }];
  }

  if (message.type === "assistant") {
    const text = [];
    const thinking = [];
    const tools = [];
    for (const part of message.content || []) {
      if (part?.type === "text" && part.text) text.push(part.text);
      if (part?.type === "reasoning" && part.text) thinking.push(part.text);
      if (part?.type !== "tool") continue;
      if (part.state?.status !== "completed" && part.state?.status !== "error") continue;
      tools.push(projectToolResult(message.id, part, timestamp));
    }
    const interrupted = isInterruptedError(message.error);
    const error = interrupted ? "" : structuredErrorText(message.error);
    const answer = [text.join("\n"), error && `Error: ${error}`].filter(Boolean).join("\n") ||
      (interrupted ? "[aborted]" : "");
    const stopReason = interrupted ? "aborted" : error ? "error" : message.finish;
    const result = [];
    if (answer || thinking.length || message.finish !== "tool-calls") {
      result.push({
        entryId: boundedEntryId(message.id),
        role: "assistant",
        timestamp,
        text: answer,
        thinkingText: thinking.length ? thinking.join("\n") : undefined,
        stopReason,
      });
    }
    return [...result, ...tools];
  }

  if (message.type === "shell") {
    return [{
      entryId: boundedEntryId(message.id),
      role: "toolResult",
      timestamp,
      toolCallId: message.shellID,
      toolName: "shell",
      text: message.output?.output || "",
      durationMs: typeof message.time?.completed === "number" && typeof timestamp === "number" &&
        Number.isFinite(message.time.completed) && Number.isFinite(timestamp)
        ? Math.max(0, message.time.completed - timestamp) : undefined,
      isError: message.status !== "exited" || message.exit !== 0,
      args: { command: message.command },
      details: { status: message.status, exit: message.exit },
    }];
  }

  // Foreground tools report completion directly. A background shell delivers
  // its eventual output separately as a synthetic inbox message.
  if (message.type === "synthetic" && message.metadata?.source === "shell" && message.metadata.jobID) {
    const rawText = typeof message.text === "string" ? message.text : "";
    const body = /^<background-result [^\n]*>\n([\s\S]*)\n<\/background-result>$/.exec(rawText);
    return [{
      entryId: boundedEntryId(message.id),
      role: "toolResult",
      timestamp,
      toolCallId: message.metadata.shellID,
      toolName: "shell",
      args: { command: message.description },
      text: body ? body[1] : rawText,
      isError: message.metadata.state !== "completed" || (typeof message.metadata.exit === "number" && message.metadata.exit !== 0),
    }];
  }

  if (message.type === "compaction" && message.status === "completed") {
    return [{
      entryId: boundedEntryId(message.id),
      role: "assistant",
      timestamp,
      text: `[Compaction summary]\n${message.summary || ""}`,
      stopReason: "compaction",
    }];
  }

  return [];
}

export function sanitizeRow(row) {
  if (row.entryId !== undefined) row.entryId = boundedEntryId(row.entryId);
  row.text = boundedText(row.text);
  if (row.thinkingText) row.thinkingText = boundedText(row.thinkingText);
  if (row.args !== undefined) row.args = sanitizeStructuredData(row.args);
  if (row.details !== undefined) row.details = sanitizeStructuredData(row.details);
  return row;
}

export function sanitizeOpenCodeMessage(message) {
  return projectMessage(message).map(sanitizeRow);
}

export function capHistoryRows(rows, maxBytes = MAX_HISTORY_BYTES) {
  let bytes = 2;
  let start = rows.length;
  while (start > 0) {
    const next = Buffer.byteLength(JSON.stringify(rows[start - 1])) + 1;
    if (bytes + next > maxBytes) break;
    bytes += next;
    start--;
  }
  return rows.slice(start);
}

export function sanitizeOpenCodeHistory(messages, maxBytes = MAX_HISTORY_BYTES) {
  return capHistoryRows(messages.flatMap(sanitizeOpenCodeMessage), maxBytes);
}

export function readHistoryPage(messages, { since, before, last = 100 }) {
  if (before !== undefined) {
    const rows = messages.flatMap(sanitizeOpenCodeMessage);
    // The active context starts at the last compaction; the plugin API has nothing older.
    const complete = !messages.some((message) => message?.type === "compaction");
    return buildEarlierPage(rows, { complete, leafId: rows.at(-1)?.entryId ?? null, before, last });
  }
  if (!Number.isInteger(last) || last < 1 || last > 1000) throw new Error("Invalid history limit");
  const rows = messages.flatMap(projectMessage);
  let start = Math.max(0, rows.length - last);
  if (since !== undefined) {
    const index = rows.findIndex(row => row.entryId === since);
    if (index < 0) throw Object.assign(new Error("Cursor absent from active OpenCode context; refresh without --since"), { code: "cursor_not_found" });
    start = index + 1;
  }
  const result = [];
  const leafId = rows.at(-1)?.entryId ?? null;
  const fits = historyPageBudget("runtime-branch", leafId);
  let truncated = false;
  for (const { role, entryId, timestamp, text, toolName, isError, stopReason } of rows.slice(start, start + last)) {
    const message = { role, entryId, timestamp, text: boundedText(text), toolName, isError, stopReason };
    if (!fits(message, entryId)) break;
    result.push(message);
    truncated ||= message.text !== text;
  }
  return {
    source: "runtime-branch", sanitized: true,
    // Active context has no authoritative indicator that it contains the full transcript.
    complete: false, truncated, leafId,
    nextCursor: result.at(-1)?.entryId ?? null, hasMore: start + result.length < rows.length, messages: result,
  };
}
