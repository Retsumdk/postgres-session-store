import { randomBytes } from "node:crypto";
import { Client, Pool } from "pg";
import { migrate } from "../src/migrate.js";
import { SessionStore } from "../src/store.js";
import type { Queryable, StoreOptions } from "../src/types.js";

export const DATABASE_URL = process.env.DATABASE_URL ?? "";

export function skipReason(): string | false {
  return DATABASE_URL ? false : "set DATABASE_URL to a Postgres database to run these tests";
}

export interface Fixture {
  store: SessionStore;
  /** A pool, so a test can genuinely race two statements the way a server does. */
  db: Queryable;
  schema: string;
  close: () => Promise<void>;
}

/**
 * A throwaway schema, migrated and handed to the store.
 *
 * Each connection pins `search_path` through the startup `options` parameter, so
 * every client in the pool sees the fixture's tables and nothing else — the same
 * isolation a per-test database would give, without the cost of creating one.
 */
export async function fixture(options: Omit<StoreOptions, "db"> = {}): Promise<Fixture> {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const admin = new Client({ connectionString: DATABASE_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA "${schema}"`);
  await admin.query(`SET search_path TO "${schema}"`);
  await migrate(admin as unknown as Queryable);

  const pool = new Pool({
    connectionString: DATABASE_URL,
    options: `-c search_path=${schema}`,
    max: 10,
  });
  const db = pool as unknown as Queryable;
  return {
    store: new SessionStore({ ...options, db }),
    db,
    schema,
    close: async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.end();
    },
  };
}
