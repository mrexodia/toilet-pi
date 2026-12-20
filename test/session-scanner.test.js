import assert from "node:assert/strict";
import { mkdtemp, appendFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  readSessionHistory,
  readSessionSnapshot,
  scanSessions,
} from "../session-scanner.js";

function encodeEntries(entries) {
  return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

async function createFixture() {
  const sessionDir = await mkdtemp(path.join(tmpdir(), "toilet-pi-scanner-"));
  const sessionFile = path.join(sessionDir, "session.jsonl");
  await writeFile(
    sessionFile,
    encodeEntries([
      { type: "session", id: "session-1", cwd: "/tmp/project" },
      {
        type: "message",
        timestamp: 1,
        message: { role: "user", content: "initial prompt", timestamp: 1 },
      },
      { type: "session_info", name: "Initial name", timestamp: 2 },
    ]),
  );
  return { sessionDir, sessionFile };
}

test("scanSessions reuses immutable cached summaries and reparses changed files", async () => {
  const fixture = await createFixture();
  try {
    const first = await scanSessions(fixture.sessionDir);
    assert.equal(first.length, 1);
    assert.equal(first[0].sessionName, "Initial name");

    first[0].sessionName = "Mutated by caller";
    const unchanged = await scanSessions(fixture.sessionDir);
    assert.equal(unchanged[0].sessionName, "Initial name");

    await appendFile(
      fixture.sessionFile,
      encodeEntries([
        { type: "session_info", name: "Updated name", timestamp: 3 },
      ]),
    );
    const changed = await scanSessions(fixture.sessionDir);
    assert.equal(changed[0].sessionName, "Updated name");
    assert.equal(changed[0].updatedAt, 3);
    assert.equal(changed[0].lastMessageAt, 1);

    const rename = Buffer.from(encodeEntries([{ type: "session_info", name: "Split 🌱", timestamp: 4 }]));
    const split = rename.indexOf("🌱") + 1;
    await appendFile(fixture.sessionFile, rename.subarray(0, split));
    assert.equal((await scanSessions(fixture.sessionDir))[0].sessionName, "Updated name");
    await appendFile(fixture.sessionFile, rename.subarray(split));
    assert.equal((await scanSessions(fixture.sessionDir))[0].sessionName, "Split 🌱");

    await unlink(fixture.sessionFile);
    assert.deepEqual(await scanSessions(fixture.sessionDir), []);
  } finally {
    await rm(fixture.sessionDir, { recursive: true, force: true });
  }
});

test("visible custom entries keep their IDs and timestamps in snapshots and paginated history", async (t) => {
  const { sessionDir, sessionFile } = await createFixture();
  t.after(() => rm(sessionDir, { recursive: true, force: true }));
  const notice = { type: "custom_message", display: true, customType: "pi-background-bash",
    content: "finished", details: { exitCode: 0, private: true } };
  await appendFile(sessionFile, encodeEntries([
    { ...notice, id: "one", timestamp: new Date(100).toISOString() },
    { ...notice, id: "two", timestamp: 200, customType: "other-extension",
      content: [{ type: "text", text: "result" }, { type: "image", data: "secret" }] },
    { ...notice, id: "three", timestamp: 300, display: false },
    { ...notice, id: "four", timestamp: 400, display: undefined },
    { type: "custom", customType: "private-state", display: true, data: "secret", timestamp: 500 },
  ]));
  const expected = [
    { role: "toolResult", isNotification: true, toolName: "pi-background-bash", isError: false,
      timestamp: 100, entryId: "one", text: "finished" },
    { role: "toolResult", isNotification: true, toolName: "other-extension", isError: false,
      timestamp: 200, entryId: "two", text: "result\n[image]" },
  ];
  assert.deepEqual((await readSessionSnapshot(sessionFile)).history.slice(1), expected);
  assert.deepEqual((await readSessionHistory(sessionFile)).messages.slice(1), expected);
  const page = await readSessionHistory(sessionFile, { since: "one" });
  assert.deepEqual(page.messages, expected.slice(1));
  assert.equal(page.nextCursor, "two");
  const [summary] = await scanSessions(sessionDir);
  assert.equal(summary.lastMessageAt, 200);
  assert.equal(summary.preview, "initial prompt");
});

test("readSessionSnapshot reads current history on demand", async () => {
  const fixture = await createFixture();
  try {
    const first = await readSessionSnapshot(fixture.sessionFile);
    assert.equal(first.history.length, 1);
    first.history[0].text = "Mutated by caller";

    const unchanged = await readSessionSnapshot(fixture.sessionFile);
    assert.equal(unchanged.history[0].text, "initial prompt");

    await appendFile(
      fixture.sessionFile,
      encodeEntries([
        {
          type: "message",
          timestamp: 4,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "new response" }],
            stopReason: "stop",
            timestamp: 4,
          },
        },
      ]),
    );
    const changed = await readSessionSnapshot(fixture.sessionFile);
    assert.equal(changed.history.length, 2);
    assert.equal(changed.history[1].text, "new response");
    assert.equal(changed.updatedAt, 4);
  } finally {
    await rm(fixture.sessionDir, { recursive: true, force: true });
  }
});

test("readSessionSnapshot reads sessionName from active branch and does not force v1 flat sessions into tree mode", async () => {
  const sessionDir = await mkdtemp(path.join(tmpdir(), "toilet-pi-scanner-branch-"));
  try {
    // v3 tree session with an abandoned branch carrying a different session_info name.
    const treeFile = path.join(sessionDir, "tree.jsonl");
    await writeFile(
      treeFile,
      encodeEntries([
        { type: "session", version: 3, id: "tree-1", cwd: "/tmp/project" },
        { type: "message", id: "u1", parentId: null, timestamp: 1, message: { role: "user", content: "root" } },
        { type: "session_info", id: "n1", parentId: "u1", name: "  Active Name  ", timestamp: 2 },
        { type: "session_info", id: "abandoned", parentId: "u1", name: "Abandoned Name", timestamp: 3 },
        { type: "message", id: "u2", parentId: "n1", timestamp: 4, message: { role: "user", content: "leaf" } },
      ]),
    );
    const treeSnapshot = await readSessionSnapshot(treeFile);
    assert.equal(treeSnapshot.sessionName, "Active Name");

    // v1 flat session where only one entry happens to carry an id (no parentId, no version >= 2).
    const flatFile = path.join(sessionDir, "flat.jsonl");
    await writeFile(
      flatFile,
      encodeEntries([
        { type: "session", id: "flat-1", cwd: "/tmp/project" },
        { type: "message", id: "only-one-id", timestamp: 1, message: { role: "user", content: "first" } },
        { type: "message", timestamp: 2, message: { role: "user", content: "second" } },
      ]),
    );
    const flatSnapshot = await readSessionSnapshot(flatFile);
    assert.deepEqual(flatSnapshot.history.map((m) => m.text), ["first", "second"]);

    // Large growing file (> 256 KiB) updates incrementally on append.
    const bigFile = path.join(sessionDir, "big.jsonl");
    const padding = "a".repeat(300_000);
    await writeFile(
      bigFile,
      encodeEntries([
        { type: "session", id: "big-1", cwd: "/tmp/project", timestamp: 10 },
        { type: "message", timestamp: 11, message: { role: "user", content: "hello big" } },
        { type: "message", timestamp: 15, message: { role: "assistant", timestamp: 12, content: [{ type: "text", text: padding }] } },
        { type: "model_change", timestamp: 16 },
      ]),
    );
    const firstScan = await scanSessions(sessionDir);
    const bigFirst = firstScan.find((s) => s.sessionGuid === "big-1");
    assert.equal(bigFirst.preview, "hello big");
    assert.equal(bigFirst.sessionName, null);
    assert.equal(bigFirst.lastMessageAt, 12);

    await appendFile(bigFile, encodeEntries([{ type: "session_info", name: "Renamed Big", timestamp: 99 }]));
    const secondScan = await scanSessions(sessionDir);
    const bigSecond = secondScan.find((s) => s.sessionGuid === "big-1");
    assert.equal(bigSecond.sessionName, "Renamed Big");
    assert.equal(bigSecond.updatedAt, 99);
    assert.equal(bigSecond.lastMessageAt, 12);
  } finally {
    await rm(sessionDir, { recursive: true, force: true });
  }
});
