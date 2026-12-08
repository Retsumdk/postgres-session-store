import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { describe, test } from "node:test";
import { migrate } from "../src/migrate.js";
import { DATABASE_URL, skipReason } from "./support.js";
import type { Queryable } from "../src/types.js";

async function emptySchema(): Promise<{ db: Queryable; schema: string; done: () => Promise<void> }> {
  const client = new Client({ connectionString: DATABASE_URL });
  await client.connect();
  const schema = `m_${randomBytes(6).toString("hex")}`;
  await client.query(`CREATE SCHEMA "${schema}"`);
  await client.query(`SET search_path TO "${schema}"`);
  return {
    db: client as unknown as Queryable,
    schema,
    done: async () => {
      await client.query(`DROP SCHEMA "${schema}" CASCADE`);
      await client.end();
    },
  };
}

describe("migrate", { skip: skipReason() }, () => {
  test("applies every migration once and records a checksum", async () => {
    const { db, done } = await emptySchema();
    try {
      const first = await migrate(db);
      assert.ok(first.applied.includes("001_sessions.sql"));
      assert.equal(first.skipped.length, 0);

      const second = await migrate(db);
      assert.deepEqual(second.applied, []);
      assert.ok(second.skipped.includes("001_sessions.sql"));

      const { rows } = await db.query("SELECT name, checksum FROM schema_migrations ORDER BY name");
      assert.equal(rows.length, 1);
      assert.match((rows[0] as { checksum: string }).checksum, /^[0-9a-f]{64}$/);
      const table = await db.query("SELECT to_regclass('sessions') IS NOT NULL AS present");
      assert.equal((table.rows[0] as { present: boolean }).present, true);
    } finally {
      await done();
    }
  });

  test("refuses to run when an applied migration has been edited", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pgsess-"));
    const original = readFileSync(new URL("../../migrations/001_sessions.sql", import.meta.url), "utf8");
    writeFileSync(join(dir, "001_sessions.sql"), original);
    const { db, done } = await emptySchema();
    try {
      await migrate(db, { dir });
      writeFileSync(join(dir, "001_sessions.sql"), `${original}\n-- silent edit\n`);
      await assert.rejects(migrate(db, { dir }), /has changed since it was applied/);
    } finally {
      await done();
    }
  });
});
