import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigurationError } from "./errors.js";
import type { Queryable } from "./types.js";

/** Arbitrary but fixed: two processes migrating at once must pick the same key. */
const LOCK_KEY = 4_815_162_342_111;

export const DEFAULT_MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export interface MigrateOptions {
  dir?: string;
  /** Skip the advisory lock (only when the caller already holds one). Default false. */
  skipLock?: boolean;
}

/**
 * Apply `migrations/*.sql` in filename order, each file in its own transaction.
 *
 * `db` must be a single connection (`pg.Client`), not a pool: the advisory lock
 * and the transaction both belong to a session, and a pool would hand each
 * statement to a different one. A file that changes after it was applied is an
 * error, not a silent divergence.
 */
export async function migrate(db: Queryable, options: MigrateOptions = {}): Promise<MigrationResult> {
  const dir = options.dir ?? DEFAULT_MIGRATIONS_DIR;
  let entries: string[];
  try {
    entries = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
  } catch (error) {
    throw new ConfigurationError(`cannot read migrations from ${dir}: ${(error as Error).message}`);
  }
  if (entries.length === 0) throw new ConfigurationError(`no .sql migrations in ${dir}`);

  if (!options.skipLock) await db.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
  try {
    await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name        text        PRIMARY KEY,
      checksum    text        NOT NULL,
      applied_at  timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await db.query("SELECT name, checksum FROM schema_migrations");
    const seen = new Map<string, string>((rows as { name: string; checksum: string }[]).map((row) => [row.name, row.checksum]));

    const applied: string[] = [];
    const skipped: string[] = [];
    for (const name of entries) {
      const sql = await readFile(join(dir, name), "utf8");
      const checksum = createHash("sha256").update(sql, "utf8").digest("hex");
      const previous = seen.get(name);
      if (previous !== undefined) {
        if (previous !== checksum) {
          throw new ConfigurationError(
            `${name} has changed since it was applied (checksum ${previous.slice(0, 12)} → ${checksum.slice(0, 12)}); ` +
              "add a new migration instead of editing this one",
          );
        }
        skipped.push(name);
        continue;
      }
      await db.query("BEGIN");
      try {
        await db.query(sql);
        await db.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [name, checksum]);
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      }
      applied.push(name);
    }
    return { applied, skipped };
  } finally {
    if (!options.skipLock) await db.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]);
  }
}
