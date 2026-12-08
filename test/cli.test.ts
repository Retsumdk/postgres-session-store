import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "pg";
import { describe, test } from "node:test";
import { DATABASE_URL, skipReason } from "./support.js";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));

async function databaseUrlForNewDb(name: string): Promise<{ url: string; drop: () => Promise<void> }> {
  const admin = new Client({ connectionString: DATABASE_URL });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } catch (error) {
    await admin.end();
    throw error;
  }
  // A connection string may put the socket in ?host=, which URL would reject; swap the path instead.
  const url = DATABASE_URL.replace(/(\/\/[^/]*\/)[^?]*/, `$1${name}`);
  return {
    url,
    drop: async () => {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      await admin.end();
    },
  };
}

describe("cli", { skip: skipReason() }, () => {
  test("migrate, stats and sweep work against a real database", async () => {
    const name = `pgsess_cli_${randomBytes(4).toString("hex")}`;
    const { url, drop } = await databaseUrlForNewDb(name);
    const env = { ...process.env, DATABASE_URL: url };
    try {
      const init = await run(process.execPath, [cli, "migrate"], { env });
      assert.match(init.stdout, /applied 001_sessions\.sql/);

      const stats = await run(process.execPath, [cli, "stats", "--json"], { env });
      const parsed = JSON.parse(stats.stdout) as { active: number; total: number };
      assert.equal(parsed.active, 0);
      assert.equal(parsed.total, 0);

      const sweep = await run(process.execPath, [cli, "sweep", "--retention", "1"], { env });
      assert.match(sweep.stdout, /deleted 0/);
    } finally {
      await drop();
    }
  });

  test("a missing DATABASE_URL is a readable error, not a stack trace", async () => {
    const env = { ...process.env, DATABASE_URL: "" };
    await assert.rejects(run(process.execPath, [cli, "stats"], { env }), (error: unknown) => {
      const failure = error as { stderr: string; code: number };
      assert.equal(failure.code, 1);
      assert.match(failure.stderr, /DATABASE_URL/);
      assert.doesNotMatch(failure.stderr, /at Object/);
      return true;
    });
  });
});
