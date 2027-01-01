import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { backupBeforeUpgrade } from "../src/host.ts";

function store(file: string, version: number): void {
	const db = new DatabaseSync(file);
	db.exec("CREATE TABLE durable_schema (singleton INTEGER PRIMARY KEY, version INTEGER NOT NULL); CREATE TABLE t (x)");
	db.prepare("INSERT INTO durable_schema VALUES (1, ?)").run(version);
	db.prepare("INSERT INTO t VALUES (?)").run("kept");
	db.close();
}

test("an older store is copied once before the upgrade; a current one is left alone", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "optchat-backup-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const reports: unknown[] = [];
	const old = join(dir, "old.sqlite");
	store(old, 1);
	const backup = await backupBeforeUpgrade(old, (e) => reports.push(e));
	assert.equal(backup, `${old}.schema-v1.bak`);
	const copy = new DatabaseSync(backup!, { readOnly: true });
	assert.equal((copy.prepare("SELECT x FROM t").get() as { x: string }).x, "kept");
	copy.close();
	assert.equal(reports.length, 1);
	assert.equal(await backupBeforeUpgrade(old, (e) => reports.push(e)), backup);
	assert.equal(reports.length, 1, "the backup is made once");

	const current = join(dir, "current.sqlite");
	store(current, CURRENT_SQLITE_SCHEMA_VERSION);
	assert.equal(await backupBeforeUpgrade(current, () => {}), undefined);
	assert.equal(await backupBeforeUpgrade(join(dir, "missing.sqlite"), () => {}), undefined);
	assert.equal(existsSync(`${current}.schema-v${CURRENT_SQLITE_SCHEMA_VERSION}.bak`), false);
});
