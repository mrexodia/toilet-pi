import { createReadStream } from "node:fs";
import { access, open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import readline from "node:readline";
import { buildHistoryPage, messageFromEntry, selectPersistedBranch } from "./history-page.js";

const parsedMessageLimit = Number.parseInt(
  process.env.TOILET_PI_MESSAGE_LIMIT || "",
  10,
);
const DEFAULT_MESSAGE_LIMIT =
  Number.isFinite(parsedMessageLimit) && parsedMessageLimit > 0
    ? Math.min(parsedMessageLimit, 100_000)
    : 4000;
const parsedHistoryBytes = Number.parseInt(
  process.env.TOILET_PI_HISTORY_BYTES || "",
  10,
);
const DEFAULT_HISTORY_BYTES =
  Number.isFinite(parsedHistoryBytes) && parsedHistoryBytes >= 1024
    ? parsedHistoryBytes
    : 4 * 1024 * 1024;
const FAST_FULL_SCAN_BYTES = 256 * 1024;
const MAX_SUMMARY_SCAN_BYTES = 4 * 1024 * 1024;
const HEAD_TAIL_SCAN_BYTES = 512 * 1024;
const HEADER_PREFIX_BYTES = 128;

const summaryCache = new Map();

export function getDefaultSessionDir() {
  return (
    process.env.TOILET_PI_SESSION_DIR ||
    path.join(homedir(), ".pi", "agent", "sessions")
  );
}

export async function scanSessions(sessionDir = getDefaultSessionDir()) {
  const resolvedSessionDir = path.resolve(sessionDir);
  try {
    await access(sessionDir);
  } catch {
    pruneCaches(resolvedSessionDir, new Set());
    return [];
  }

  const files = [];
  await collectJsonlFiles(sessionDir, files);

  const sessions = [];
  const seenFiles = new Set();
  for (const file of files) {
    const cacheKey = path.resolve(file);
    seenFiles.add(cacheKey);

    let info;
    try {
      info = await stat(file);
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "EACCES" || error?.code === "EPERM") {
        summaryCache.delete(cacheKey);
        continue;
      }
      throw error;
    }

    const fingerprint = getFileFingerprint(info);
    const cached = summaryCache.get(cacheKey);
    let summary;
    if (cached && hasSameFingerprint(cached.fingerprint, fingerprint)) {
      summary = cached.summary;
    } else {
      try {
        const result = await summarizeSessionFile(file, info, cached);
        summary = result.summary;
        summaryCache.set(cacheKey, {
          fingerprint,
          summary,
          headerPrefix: result.headerPrefix,
          nextOffset: result.nextOffset,
        });
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "EACCES" || error?.code === "EPERM") {
          summaryCache.delete(cacheKey);
          continue;
        }
        throw error;
      }
    }
    if (summary) sessions.push(cloneSummary(summary));
  }

  pruneCaches(resolvedSessionDir, seenFiles);
  sessions.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
  return sessions;
}

export async function findSessionFile(
  sessionGuid,
  sessionDir = getDefaultSessionDir(),
) {
  if (!sessionGuid) return null;
  const sessions = await scanSessions(sessionDir);
  return (
    sessions.find((session) => session.sessionGuid === sessionGuid)
      ?.sessionFile || null
  );
}

export async function readSessionSnapshot(sessionFile, options = {}) {
  const resolvedFile =
    typeof sessionFile === "string" && sessionFile.trim() ? sessionFile : null;
  if (!resolvedFile) return null;

  const parsed = await readSessionBranch(resolvedFile);
  if (!parsed) return null;
  const { header, entries, updatedAt } = parsed;
  const history = entries.map(e => {
    const message = sanitizeMessage(messageFromEntry(e), e.timestamp);
    return message && { ...message, ...(e.id ? { entryId: e.id } : {}) };
  }).filter(Boolean);
  let sessionName = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry?.type !== "session_info") continue;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    sessionName = name || null;
    break;
  }
  return {
    sessionGuid: header.id, sessionFile: resolvedFile, cwd: header.cwd || null,
    sessionName,
    model: [...entries].reverse().find(e => e.type === "model_change")?.modelId || null,
    history: limitHistoryByBytes(history, Math.max(1024, Number(options.maxHistoryBytes) || DEFAULT_HISTORY_BYTES)),
    updatedAt,
  };
}

export async function readSessionBranch(file) {
  const before = await stat(file);
  if (before.size > 64 * 1024 * 1024) throw Object.assign(new Error("Session exceeds the 64 MiB history read limit"), { code: "too_large" });
  if (!before.size) return null;
  const stream = createReadStream(file, { encoding: "utf8", end: before.size - 1 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let header;
  let updatedAt = 0;
  let complete = true;
  const entries = [];
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { complete = false; continue; }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) { complete = false; continue; }
      updatedAt = Math.max(updatedAt, normalizeTimestamp(entry.timestamp), normalizeTimestamp(entry.message?.timestamp));
      if (!header && entry.type === "session") header = entry;
      else entries.push(entry);
      if (entries.length > 200000) throw Object.assign(new Error("Session exceeds the history entry limit"), { code: "too_large" });
    }
  } finally { rl.close(); stream.destroy(); }
  if (!header?.id) return null;
  const after = await stat(file);
  const isTree =
    (typeof header.version === "number" && header.version >= 2) ||
    entries.some(e => typeof e.id === "string" && "parentId" in e);
  const branch = selectPersistedBranch(entries, isTree);
  return { ...branch, complete: complete && branch.complete && before.size === after.size && before.mtimeMs === after.mtimeMs,
    allEntries: entries, header, updatedAt: updatedAt || after.mtimeMs };
}

export async function readSessionHistory(file, options = {}) {
  const branch = await readSessionBranch(file);
  if (!branch || (options.sessionGuid && options.sessionGuid !== branch.header.id)) throw new Error("Session file identity mismatch");
  return buildHistoryPage(branch.entries, { ...options, source: "persisted-branch", complete: branch.complete, leafId: branch.leafId });
}

async function collectJsonlFiles(dir, files) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (
      error?.code === "ENOENT" ||
      error?.code === "EACCES" ||
      error?.code === "EPERM" ||
      error?.code === "ENOTDIR"
    ) {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectJsonlFiles(fullPath, files);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      files.push(fullPath);
    }
  }
}

async function readHeaderPrefix(sessionFile, length = HEADER_PREFIX_BYTES) {
  const handle = await open(sessionFile, "r");
  try {
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function scanFileRange(sessionFile, state, { start = 0, end, skipFirstLine = false, fastPath = false } = {}) {
  if (end !== undefined && end < start) return;
  const stream = createReadStream(sessionFile, {
    start,
    ...(end !== undefined ? { end } : {}),
  });
  // readline also emits an unterminated final line. Revisit that line on append,
  // even when a write split a multibyte character or a JSON token.
  let position = start;
  stream.on("data", chunk => {
    const newline = chunk.lastIndexOf(0x0a);
    if (newline >= 0) state.nextOffset = position + newline + 1;
    position += chunk.length;
  });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let isFirstLine = true;
  let lastNonEmptyLine = null;
  let parsedLastLine = false;

  const processLine = (line) => {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;

    state.updatedAt = Math.max(
      state.updatedAt,
      normalizeTimestamp(entry.timestamp),
      normalizeTimestamp(entry.message?.timestamp),
    );

    const message = messageFromEntry(entry);
    if (message) {
      const timestamp = normalizeTimestamp(message.timestamp) || normalizeTimestamp(entry.timestamp);
      state.lastMessageAt = Math.max(state.lastMessageAt, timestamp);
    }

    if (!state.header && entry.type === "session") {
      state.header = entry;
      return;
    }

    if (
      !state.firstUserText &&
      entry.type === "message" &&
      entry.message?.role === "user"
    ) {
      state.firstUserText = extractPreview(entry.message);
    }

    if (
      entry.type === "session_info" &&
      typeof entry.name === "string" &&
      entry.name.trim()
    ) {
      state.sessionName = entry.name.trim();
    }
  };

  try {
    for await (const line of rl) {
      if (isFirstLine) {
        isFirstLine = false;
        if (skipFirstLine) continue;
      }
      if (!line.trim()) continue;
      lastNonEmptyLine = line;
      parsedLastLine = false;

      if (
        fastPath &&
        state.header &&
        !line.includes('"message"') &&
        !line.includes('"custom_message"') &&
        !line.includes('"session_info"')
      ) {
        continue;
      }

      processLine(line);
      parsedLastLine = true;
    }
    if (fastPath && lastNonEmptyLine && !parsedLastLine) {
      processLine(lastNonEmptyLine);
    }
  } finally {
    rl.close();
    stream.destroy();
  }
}

async function summarizeSessionFile(sessionFile, info, cached = null) {
  if (!info.size) return { summary: null, headerPrefix: null };

  const headerPrefix = await readHeaderPrefix(sessionFile, Math.min(HEADER_PREFIX_BYTES, info.size));
  const canIncrement = Boolean(
    cached?.summary &&
    cached.headerPrefix &&
    cached.fingerprint.dev === info.dev &&
    cached.fingerprint.ino === info.ino &&
    info.size > cached.fingerprint.size &&
    headerPrefix.length >= cached.headerPrefix.length &&
    headerPrefix.subarray(0, cached.headerPrefix.length).equals(cached.headerPrefix),
  );

  if (canIncrement) {
    const state = {
      nextOffset: cached.nextOffset,
      header: { id: cached.summary.sessionGuid, cwd: cached.summary.cwd },
      sessionName: cached.summary.sessionName,
      firstUserText: cached.summary.preview,
      lastMessageAt: cached.summary.lastMessageAt,
      updatedAt: cached.summary.updatedAt || 0,
    };
    const delta = info.size - cached.nextOffset;
    if (delta <= MAX_SUMMARY_SCAN_BYTES) {
      await scanFileRange(sessionFile, state, {
        start: cached.nextOffset,
        end: info.size - 1,
        fastPath: delta > FAST_FULL_SCAN_BYTES,
      });
    } else {
      await scanFileRange(sessionFile, state, {
        start: Math.max(0, info.size - HEAD_TAIL_SCAN_BYTES),
        end: info.size - 1,
        skipFirstLine: true,
        fastPath: true,
      });
    }
    return {
      headerPrefix,
      nextOffset: state.nextOffset,
      summary: {
        sessionGuid: state.header.id,
        sessionFile,
        cwd: state.header.cwd || null,
        sessionName: state.sessionName,
        preview: state.firstUserText,
        lastMessageAt: state.lastMessageAt,
        updatedAt: state.updatedAt || info.mtimeMs,
      },
    };
  }

  const state = {
    nextOffset: 0,
    header: null,
    sessionName: null,
    firstUserText: null,
    lastMessageAt: 0,
    updatedAt: 0,
  };

  if (info.size <= FAST_FULL_SCAN_BYTES) {
    await scanFileRange(sessionFile, state, {
      start: 0,
      end: info.size - 1,
      fastPath: false,
    });
  } else if (info.size <= MAX_SUMMARY_SCAN_BYTES) {
    await scanFileRange(sessionFile, state, {
      start: 0,
      end: info.size - 1,
      fastPath: true,
    });
  } else {
    await scanFileRange(sessionFile, state, {
      start: 0,
      end: HEAD_TAIL_SCAN_BYTES - 1,
      fastPath: true,
    });
    await scanFileRange(sessionFile, state, {
      start: Math.max(HEAD_TAIL_SCAN_BYTES, info.size - HEAD_TAIL_SCAN_BYTES),
      end: info.size - 1,
      skipFirstLine: true,
      fastPath: true,
    });
  }

  if (!state.header?.id) return { summary: null, headerPrefix };

  return {
    headerPrefix,
    nextOffset: state.nextOffset,
    summary: {
      sessionGuid: state.header.id,
      sessionFile,
      cwd: state.header.cwd || null,
      sessionName: state.sessionName,
      preview: state.firstUserText,
      lastMessageAt: state.lastMessageAt,
      updatedAt: state.updatedAt || info.mtimeMs,
    },
  };
}

function getFileFingerprint(info) {
  return {
    size: info.size,
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
    dev: info.dev,
    ino: info.ino,
  };
}

function hasSameFingerprint(left, right) {
  return (
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.dev === right.dev &&
    left.ino === right.ino
  );
}

function cloneSummary(summary) {
  return summary ? { ...summary } : null;
}

function pruneCaches(sessionDir, seenFiles) {
  for (const cacheKey of summaryCache.keys()) {
    if (isWithinDirectory(sessionDir, cacheKey) && !seenFiles.has(cacheKey)) {
      summaryCache.delete(cacheKey);
    }
  }
}

function isWithinDirectory(directory, file) {
  const relative = path.relative(directory, file);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function normalizeTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

function sanitizeMessage(message, fallbackTimestamp) {
  if (!message || typeof message !== "object") return null;

  if (message.role === "user") {
    const text = extractUserText(message.content);
    if (!text) return null;
    return {
      role: "user",
      timestamp: normalizeTimestamp(message.timestamp || fallbackTimestamp),
      text,
    };
  }

  if (message.role === "assistant") {
    const text = extractAssistantText(message.content);
    const thinkingText = extractAssistantThinkingText(message.content);
    if (!text && !thinkingText && message.stopReason === "toolUse") return null;
    return {
      role: "assistant",
      timestamp: normalizeTimestamp(message.timestamp || fallbackTimestamp),
      text: text || (message.stopReason === "toolUse" ? "" : `[${message.stopReason || "done"}]`),
      thinkingText: thinkingText || undefined,
      stopReason: message.stopReason,
    };
  }

  if (message.role === "toolResult") {
    return {
      role: "toolResult",
      timestamp: normalizeTimestamp(message.timestamp || fallbackTimestamp),
      ...(message.toolCallId !== undefined ? { toolCallId: message.toolCallId } : {}),
      toolName: message.toolName || "tool",
      ...(message.isNotification === true ? { isNotification: true } : {}),
      text: extractToolResultText(message.content),
      isError: !!message.isError,
    };
  }

  return null;
}

function extractPreview(message) {
  if (typeof message.content === "string") {
    return compactText(message.content);
  }

  if (!Array.isArray(message.content)) return null;

  const text = message.content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      if (part.type === "text") return part.text || "";
      if (part.type === "image") return "[image]";
      return "";
    })
    .join(" ");

  return compactText(text);
}

function extractUserText(content) {
  if (typeof content === "string") return normalizeText(content);
  if (!Array.isArray(content)) return "";
  return normalizeText(
    content.map(extractContentPart).filter(Boolean).join(""),
  );
}

function extractAssistantText(content) {
  if (!Array.isArray(content)) return "";
  return normalizeText(
    content
      .filter((part) => part?.type === "text")
      .map((part) => part.text || "")
      .join(""),
  );
}

function extractAssistantThinkingText(content) {
  if (!Array.isArray(content)) return "";
  return normalizeText(
    content
      .filter((part) => part?.type === "thinking")
      .map((part) => part.thinking || "")
      .join("\n\n"),
  );
}

function extractToolResultText(content) {
  if (!Array.isArray(content)) return "";
  return normalizeText(
    content.map(extractContentPart).filter(Boolean).join(""),
  );
}

function extractContentPart(part) {
  if (!part || typeof part !== "object") return "";
  if (part.type === "text") return part.text || "";
  if (part.type === "image") return "\n[image]\n";
  return "";
}

function normalizeText(text) {
  const normalized = String(text || "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!normalized) return "";
  return truncateText(normalized);
}

function truncateText(text) {
  return text.length > DEFAULT_MESSAGE_LIMIT
    ? `${text.slice(0, DEFAULT_MESSAGE_LIMIT - 1)}…`
    : text;
}

function limitHistoryByBytes(history, maxBytes) {
  let bytes = 0;
  let start = history.length;
  while (start > 0) {
    let entryBytes = 0;
    try {
      entryBytes = Buffer.byteLength(JSON.stringify(history[start - 1]), "utf8");
    } catch {
      start -= 1;
      continue;
    }
    if (bytes + entryBytes > maxBytes) break;
    bytes += entryBytes;
    start -= 1;
  }
  return history.slice(start);
}

function compactText(text) {
  const trimmed = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!trimmed) return null;
  return trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed;
}
