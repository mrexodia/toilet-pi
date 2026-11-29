const MAX_TEXT_BYTES = 50 * 1024;
const MAX_HISTORY_BYTES = 4 * 1024 * 1024;
const TRUNCATED = "\n... (truncated for toilet-pi)";

function textContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function boundedText(value, maxBytes = MAX_TEXT_BYTES) {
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
  return `${text.slice(0, low)}${TRUNCATED}`;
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
    entryId: `${messageID}:${part.id}`,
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
    durationMs: typeof part.time?.ran === "number" && typeof part.time?.completed === "number"
      ? Math.max(0, part.time.completed - part.time.ran) : undefined,
  };
}

function projectMessage(message) {
  if (!message || typeof message !== "object") return [];
  const timestamp = message.time?.created;

  if (message.type === "user") {
    if (!message.text) return [];
    return [{
      entryId: message.id,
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
        entryId: message.id,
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
      entryId: message.id,
      role: "toolResult",
      timestamp,
      toolCallId: message.shellID,
      toolName: "shell",
      text: message.output?.output || "",
      durationMs: typeof message.time?.completed === "number"
        ? message.time.completed - timestamp : undefined,
      isError: message.status !== "exited" || message.exit !== 0,
      args: { command: message.command },
      details: { status: message.status, exit: message.exit },
    }];
  }

  // Foreground tools report completion directly. A background shell delivers
  // its eventual output separately as a synthetic inbox message.
  if (message.type === "synthetic" && message.metadata?.source === "shell" && message.metadata.jobID) {
    const body = /^<background-result [^\n]*>\n([\s\S]*)\n<\/background-result>$/.exec(message.text);
    return [{
      entryId: message.id,
      role: "toolResult",
      timestamp,
      toolCallId: message.metadata.shellID,
      toolName: "shell",
      args: { command: message.description },
      text: body ? body[1] : message.text,
      isError: message.metadata.state !== "completed" || (typeof message.metadata.exit === "number" && message.metadata.exit !== 0),
    }];
  }

  if (message.type === "compaction" && message.status === "completed") {
    return [{
      entryId: message.id,
      role: "assistant",
      timestamp,
      text: `[Compaction summary]\n${message.summary || ""}`,
      stopReason: "compaction",
    }];
  }

  return [];
}

export function sanitizeRow(row) {
  row.text = boundedText(row.text);
  if (row.thinkingText) row.thinkingText = boundedText(row.thinkingText);
  return row;
}

export function sanitizeOpenCodeMessage(message) {
  return projectMessage(message).map(sanitizeRow);
}

export function sanitizeOpenCodeHistory(messages, maxBytes = MAX_HISTORY_BYTES) {
  const result = messages.flatMap(sanitizeOpenCodeMessage);
  let bytes = 2;
  let start = result.length;
  while (start > 0) {
    const next = Buffer.byteLength(JSON.stringify(result[start - 1])) + 1;
    if (bytes + next > maxBytes) break;
    bytes += next;
    start--;
  }
  return result.slice(start);
}

export function readHistoryPage(messages, { since, last = 100 }) {
  if (!Number.isInteger(last) || last < 1 || last > 1000) throw new Error("Invalid history limit");
  const rows = messages.flatMap(projectMessage);
  let start = Math.max(0, rows.length - last);
  if (since !== undefined) {
    const index = rows.findIndex(row => row.entryId === since);
    if (index < 0) throw Object.assign(new Error("Cursor absent from active OpenCode context; refresh without --since"), { code: "cursor_not_found" });
    start = index + 1;
  }
  const result = [];
  let bytes = 2;
  let truncated = false;
  for (const { role, entryId, timestamp, text, toolName, isError, stopReason } of rows.slice(start, start + last)) {
    const message = { role, entryId, timestamp, text: boundedText(text), toolName, isError, stopReason };
    const size = Buffer.byteLength(JSON.stringify(message)) + 1;
    if (bytes + size > 1024 * 1024) {
      if (!result.length) throw new Error("History row exceeds page size");
      break;
    }
    bytes += size;
    result.push(message);
    truncated ||= message.text !== text;
  }
  return {
    source: "runtime-branch", sanitized: true,
    // Active context has no authoritative indicator that it contains the full transcript.
    complete: false, truncated, leafId: rows.at(-1)?.entryId ?? null,
    nextCursor: result.at(-1)?.entryId ?? null, hasMore: start + result.length < rows.length, messages: result,
  };
}
