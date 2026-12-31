import assert from "node:assert/strict";
import test from "node:test";
import { buildEarlierPage, MAX_HISTORY_PAGE_BYTES } from "../history-page.js";

const rows = (count, extra = {}) => Array.from({ length: count }, (_, i) => ({ entryId: `m${i}`, role: "toolResult", toolName: "bash", isError: false, text: `${i}`, ...extra }));
const ids = (page) => page.messages.map((message) => message.entryId);

test("pages before a message are complete, in order and do not overlap", () => {
  const messages = rows(7, { args: { command: "ls" } });
  const first = buildEarlierPage(messages, { before: "m5", last: 3 });
  assert.deepEqual([ids(first), first.hasMore, first.complete], [["m2", "m3", "m4"], true, false]);
  assert.deepEqual(first.messages[0].args, { command: "ls" });
  const second = buildEarlierPage(messages, { before: ids(first)[0], last: 3 });
  assert.deepEqual([ids(second), second.hasMore, second.complete], [["m0", "m1"], false, true]);
  assert.deepEqual(ids(buildEarlierPage(messages, { before: "m0" })), []);
  assert.throws(() => buildEarlierPage(messages, { before: "gone" }), { code: "cursor_not_found" });
});

test("a page stays below the size limit, even with a message that alone exceeds it", () => {
  const messages = [...rows(40, { args: { content: "x".repeat(60_000) } }), { entryId: "huge", role: "toolResult", toolName: "write", isError: false, text: "y".repeat(100_000), args: { content: "z".repeat(MAX_HISTORY_PAGE_BYTES) } }, { entryId: "end", role: "user", text: "end" }];
  const seen = [];
  let before = "end", hasMore = true;
  while (hasMore) {
    const page = buildEarlierPage(messages, { before, last: 1000 });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= MAX_HISTORY_PAGE_BYTES);
    assert.ok(page.messages.length > 0);
    seen.unshift(...ids(page));
    ({ hasMore } = page);
    before = seen[0];
  }
  assert.deepEqual(seen, messages.slice(0, -1).map((message) => message.entryId));
});
