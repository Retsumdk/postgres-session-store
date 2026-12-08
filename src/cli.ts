#!/usr/bin/env node
import { SessionStore } from "./store.js";
import { migrate } from "./migrate.js";
import { hashToken } from "./tokens.js";
import type { Queryable } from "./types.js";

const USAGE = `pg-session-store — operate a sessions table

Usage:
  pg-session-store migrate           apply pending migrations
  pg-session-store stats [--json]    counts by state
  pg-session-store sweep [--retention DAYS]  delete rows dead for N days (default 7)
  pg-session-store list <user-id>    live sessions for a user
  pg-session-store inspect <token>   what a token resolves to
  pg-session-store revoke <token>    retire one token

Connection comes from DATABASE_URL (or the standard PGHOST/PGUSER/... set).
Force a plaintext connection for a loopback database with PGSSLMODE=disable.
`;

async function connect(): Promise<Queryable & { end(): Promise<void> }> {
  if (!process.env.DATABASE_URL && !process.env.PGHOST) {
    throw new Error("DATABASE_URL is not set: export DATABASE_URL=postgres://user:pass@host/db");
  }
  let pg: typeof import("pg");
  try {
    pg = await import("pg");
  } catch {
    throw new Error("the CLI needs the `pg` package: npm install pg");
  }
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  return client;
}

function formatDate(value: Date | null): string {
  return value ? value.toISOString().replace(".000Z", "Z") : "—";
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(USAGE);
    return 0;
  }

  const db = await connect();
  try {
    if (command === "migrate") {
      const result = await migrate(db);
      for (const name of result.applied) process.stdout.write(`applied ${name}\n`);
      if (result.applied.length === 0) {
        process.stdout.write(`schema is current (${result.skipped.length} migration(s) already applied)\n`);
      }
      return 0;
    }

    const store = new SessionStore({ db });

    if (command === "stats") {
      const stats = await store.stats();
      if (rest.includes("--json")) {
        process.stdout.write(`${JSON.stringify(stats)}\n`);
        return 0;
      }
      process.stdout.write(
        `total ${stats.total}  active ${stats.active}  idle-expired ${stats.idleExpired}  ` +
          `absolute-expired ${stats.absoluteExpired}  revoked ${stats.revoked}  users ${stats.users}\n`,
      );
      return 0;
    }

    if (command === "sweep") {
      const flag = rest.indexOf("--retention");
      let retentionSeconds: number | undefined;
      if (flag !== -1) {
        const days = Number(rest[flag + 1]);
        if (!Number.isFinite(days) || days < 0) {
          process.stderr.write("--retention needs a non-negative number of days\n");
          return 2;
        }
        retentionSeconds = days * 86_400;
      }
      const { deleted } = await store.sweep(retentionSeconds === undefined ? {} : { retentionSeconds });
      process.stdout.write(`deleted ${deleted} row(s)\n`);
      return 0;
    }

    if (command === "list") {
      const userId = rest[0];
      if (!userId) {
        process.stderr.write("list needs a user id\n");
        return 2;
      }
      const sessions = await store.listForUser(userId);
      if (sessions.length === 0) {
        process.stdout.write(`no live sessions for ${userId}\n`);
        return 0;
      }
      for (const session of sessions) {
        process.stdout.write(
          `${session.id}  last used ${formatDate(session.lastUsedAt)}  idle until ${formatDate(session.idleExpiresAt)}` +
            `  ${session.ip ?? "no ip"}  ${session.userAgent ?? "no agent"}\n`,
        );
      }
      return 0;
    }

    if (command === "inspect") {
      const token = rest[0];
      if (!token) {
        process.stderr.write("inspect needs a token\n");
        return 2;
      }
      const { rows } = await db.query(
        `SELECT id::text AS id, user_id, created_at, last_used_at, idle_expires_at, expires_at,
                revoked_reason, host(ip) AS ip, length(data::text) AS data_bytes
         FROM sessions WHERE token_hash = $1`,
        [hashToken(token)],
      );
      const row = rows[0];
      if (!row) {
        process.stdout.write("no session for that token\n");
        return 1;
      }
      process.stdout.write(
        `id ${row.id}\nuser ${row.user_id}\ncreated ${formatDate(row.created_at)}\nlast used ${formatDate(row.last_used_at)}\n` +
          `idle until ${formatDate(row.idle_expires_at)}\nabsolute until ${formatDate(row.expires_at)}\n` +
          `state ${row.revoked_reason ? `revoked (${row.revoked_reason})` : "live"}\nip ${row.ip ?? "—"}\ndata ${row.data_bytes} bytes\n`,
      );
      return 0;
    }

    if (command === "revoke") {
      const token = rest[0];
      if (!token) {
        process.stderr.write("revoke needs a token\n");
        return 2;
      }
      const revoked = await store.revoke(token, "cli");
      process.stdout.write(revoked ? "revoked\n" : "nothing to revoke\n");
      return revoked ? 0 : 1;
    }

    process.stderr.write(`unknown command: ${command}\n\n${USAGE}`);
    return 2;
  } finally {
    await db.end();
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  },
);
