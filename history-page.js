const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MAX_TEXT_BYTES = 50 * 1024;
export const MAX_HISTORY_PAGE_BYTES = 900 * 1024;

/** Account for the entire serialized page, including escaped metadata, the cursor and array commas. */
export function historyPageBudget(source, leafId) {
  const size = value => encoder.encode(JSON.stringify(value)).length;
  // false is the larger encoding for each boolean. Include the cursor value separately below.
  const base = size({ source, sanitized: true, complete: false, truncated: false, leafId, nextCursor: null, hasMore: false, messages: [] });
  const tooLarge = () => Object.assign(new Error("History metadata or row exceeds page size"), { code: "too_large" });
  if (base > MAX_HISTORY_PAGE_BYTES) throw tooLarge();
  let rowBytes = 0;
  return (message, nextCursor) => {
    const added = size(message) + (rowBytes ? 1 : 0);
    if (base - 4 + size(nextCursor ?? null) + rowBytes + added > MAX_HISTORY_PAGE_BYTES) {
      if (!rowBytes) throw tooLarge();
      return false;
    }
    rowBytes += added;
    return true;
  };
}
const TRUNCATION_SUFFIX = "\n[truncated]";
const TRUNCATION_SUFFIX_BYTES = encoder.encode(TRUNCATION_SUFFIX).length;

function truncateUtf8(text) {
  const bytes = encoder.encode(text);
  if (bytes.length <= MAX_TEXT_BYTES) return { text, truncated: false };
  let end = Math.max(0, MAX_TEXT_BYTES - TRUNCATION_SUFFIX_BYTES);
  // Step back past any UTF-8 continuation bytes so we never split a multi-byte codepoint.
  if (end < bytes.length && (bytes[end] & 0xc0) === 0x80) {
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
      end -= 1;
    }
  }
  return { text: decoder.decode(bytes.subarray(0, end)) + TRUNCATION_SUFFIX, truncated: true };
}

/** Pi stores extension messages directly on the entry, unlike ordinary messages. */
export function messageFromEntry(entry) {
  if (entry?.type === "message") return transcriptMessage(entry.message);
  if (entry?.type === "custom_message") return transcriptMessage({ ...entry, role: "custom" });
  return null;
}

/** Use the existing literal-output wire format, not a user prompt or assistant Markdown.
 * Only displayable content crosses the bridge, never arbitrary extension details. */
export function transcriptMessage(message) {
  if (message?.role !== "custom") return message;
  if (message.display !== true) return null;
  const text = typeof message.content === "string" ? message.content
    : Array.isArray(message.content) ? message.content.map(part => {
      if (part?.type === "text" && typeof part.text === "string") return part.text;
      return part?.type === "image" ? "[image]" : "";
    }).filter(Boolean).join("\n") : "";
  if (!text.trim()) return null;
  const name = typeof message.customType === "string" ? message.customType.trim().slice(0, 128) : "";
  const details = message.details;
  const timestamp = typeof message.timestamp === "string" ? Date.parse(message.timestamp) : message.timestamp;
  return {
    role: "toolResult", toolName: name || "extension", isNotification: true,
    content: [{ type: "text", text }],
    ...(Number.isFinite(timestamp) ? { timestamp } : {}),
    isError: name === "pi-background-bash" && (!!details?.signal || !!details?.timedOutAfter || !!details?.userStopped ||
      (typeof details?.exitCode === "number" && details.exitCode !== 0)),
  };
}

/** Sanitized transcript of the branch, NOT reconstructed model context.
 * Compaction retainedTail is deliberately not expanded: its original messages
 * are already on the ancestor path. No abandoned branches are spliced in.
 */
export function buildHistoryPage(entries, { source = "runtime-branch", complete = true, leafId = null, since, last = 100 } = {}) {
  if (!Number.isInteger(last) || last < 1 || last > 1000) throw new Error("Invalid history limit");
  const messages = [];
  let truncated = false;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    let raw = messageFromEntry(entry);
    if (["compaction", "branch_summary"].includes(entry.type)) raw = {
      role: "assistant", content: `[${entry.type} summary]\n${entry.summary || ""}`, stopReason: "summary",
    };
    if (!raw || typeof raw !== "object" || !["user", "assistant", "toolResult"].includes(raw.role)) continue;
    const content = typeof raw.content === "string"
      ? raw.content
      : Array.isArray(raw.content)
        ? raw.content.filter(p => p?.type === "text" && typeof p.text === "string").map(p => p.text).join("\n")
        : "";
    let text = content;
    if (raw.role === "assistant" && raw.stopReason === "error") {
      const errorMessage = typeof raw.errorMessage === "string" ? raw.errorMessage.trim() : "";
      if (errorMessage) {
        const formattedError = /^error\s*:/i.test(errorMessage) ? errorMessage : `Error: ${errorMessage}`;
        text = content ? `${content}\n\n${formattedError}` : formattedError;
      } else if (!content) {
        text = "Error: provider error";
      }
    }
    const bounded = truncateUtf8(text);
    text = bounded.text;
    if (bounded.truncated) truncated = true;
    const timestamp = typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp)
      ? raw.timestamp
      : typeof entry.timestamp === "number" && Number.isFinite(entry.timestamp)
        ? entry.timestamp
        : typeof entry.timestamp === "string"
          ? Date.parse(entry.timestamp)
          : NaN;
    messages.push({ role: raw.role, text, ...(entry.id ? { entryId: entry.id } : {}),
      ...(Number.isFinite(timestamp) ? { timestamp } : {}),
      ...(raw.role === "assistant" && raw.stopReason ? { stopReason: raw.stopReason } : {}),
      ...(raw.role === "toolResult" ? { toolName: raw.toolName || "tool", isError: !!raw.isError } : {}),
      ...(raw.role === "toolResult" && raw.isNotification === true ? { isNotification: true } : {}),
    });
  }

  const page = [];
  const fits = historyPageBudget(source, leafId);
  let start = 0;
  let pageTruncated = false;
  let hasMore = false;

  if (since != null) {
    const index = messages.findIndex(m => m.entryId === since);
    if (index < 0) throw Object.assign(new Error("Cursor is absent from this branch; refresh history without --since"), { code: "cursor_not_found" });
    start = index + 1;
    const window = messages.slice(start, start + last);
    for (const message of window) {
      if (!fits(message, message.entryId || null)) {
        pageTruncated = true;
        break;
      }
      page.push(message);
    }
    hasMore = start + page.length < messages.length;
  } else {
    const windowStart = Math.max(0, messages.length - last);
    for (let i = messages.length - 1; i >= windowStart; i -= 1) {
      const message = messages[i];
      if (!fits(message, messages.at(-1)?.entryId || null)) {
        pageTruncated = true;
        break;
      }
      page.push(message);
    }
    page.reverse();
    start = messages.length - page.length;
    hasMore = pageTruncated && page.length === 0 && messages.length > 0;
  }

  return {
    source,
    sanitized: true,
    complete: complete && !truncated && !pageTruncated && start === 0 && !hasMore,
    truncated: truncated || pageTruncated || !complete,
    leafId,
    nextCursor: page.at(-1)?.entryId || null,
    hasMore,
    messages: page,
  };
}

/**
 * The messages right before `before`, for a reader that has the rest. Takes messages in the form of the hello, and
 * keeps thinking and tool arguments: they continue what the reader already shows. `complete: false` says that the
 * source itself does not go back to the start of the session.
 */
export function buildEarlierPage(messages, { source = "runtime-branch", complete = true, leafId = null, before, last = 100 } = {}) {
  if (!Number.isInteger(last) || last < 1 || last > 1000) throw new Error("Invalid history limit");
  const end = messages.findIndex((message) => message.entryId === before);
  if (end < 0) throw Object.assign(new Error("The session no longer has that message"), { code: "cursor_not_found" });
  const fits = historyPageBudget(source, leafId);
  const page = [];
  let truncated = false;
  for (let i = end - 1; i >= 0 && page.length < last; i -= 1) {
    let message = messages[i];
    try {
      if (!fits(message, null)) break;
    } catch {
      // Larger than a page of its own: go on without the parts that can be this big.
      const { args, details, thinkingText, ...rest } = message;
      message = { ...rest, text: truncateUtf8(rest.text).text };
      truncated = true;
      fits(message, null);
    }
    page.push(message);
  }
  page.reverse();
  const hasMore = end > page.length;
  return { source, sanitized: true, complete: complete && !hasMore && !truncated, truncated, leafId, nextCursor: null, hasMore, messages: page };
}

/** Pi restores its persisted leaf to the last entry. An in-memory navigation
 * without an append is not persisted; only the live runner can report that leaf.
 */
export function selectPersistedBranch(entries, tree = true) {
  if (!tree) return { entries, complete: true, leafId: entries.at(-1)?.id || null };
  const index = new Map();
  let complete = true;
  for (const entry of entries) {
    if (!entry || typeof entry.id !== "string" || index.has(entry.id)) { complete = false; continue; }
    index.set(entry.id, entry);
  }
  let leafId = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (typeof entries[i]?.id === "string") {
      leafId = entries[i].id;
      if (i !== entries.length - 1) complete = false;
      break;
    }
  }
  if (entries.length > 0 && leafId === null) complete = false;
  const branch = [];
  const seen = new Set();
  let id = leafId;
  while (id !== null) {
    const entry = index.get(id);
    if (!entry || seen.has(id)) { complete = false; break; }
    seen.add(id); branch.push(entry);
    if (entry.parentId !== null && typeof entry.parentId !== "string") { complete = false; break; }
    id = entry.parentId;
  }
  return { entries: branch.reverse(), complete, leafId };
}
