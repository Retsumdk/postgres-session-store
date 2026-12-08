# postgres-session-store

Server-side sessions in Postgres. The token lives only in the client's cookie — the database keeps a SHA-256 of it, the idle window slides without a write on every request, and a token that comes back after it was rotated revokes its whole family.

[![CI](https://github.com/Retsumdk/postgres-session-store/actions/workflows/ci.yml/badge.svg)](https://github.com/Retsumdk/postgres-session-store/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![PostgreSQL 13+](https://img.shields.io/badge/postgresql-13%2B-336791.svg)](https://www.postgresql.org/docs/13/functions-uuid.html)
[![Node 20+](https://img.shields.io/badge/node-20%2B-339933.svg)](https://nodejs.org)

---

## The problem

Sessions are the part of an application that is easiest to get wrong and most expensive to get wrong.

- **A store in process memory** is lost on deploy, breaks the moment a second instance starts, and cannot be inspected. `express-session`'s default `MemoryStore` says this out loud in its own documentation and still ships as the default.
- **A signed JWT in the cookie** cannot be revoked. "Sign out everywhere", "kill the session of the laptop that was stolen", "force re-login after a password change" all become impossible without bolting on a lookup table — at which point the token is a session id with extra steps.
- **A table that stores the token** turns every backup, replica, `pg_dump` handed to a support engineer and read-replica query log into a list of live credentials. The common Postgres session stores write the raw session id into a column and call it done.

## What this does differently

| | postgres-session-store | `connect-pg-simple` | JWT in a cookie | Redis store |
|---|---|---|---|---|
| Survives a deploy / many instances | yes | yes | yes | yes |
| Revocable server-side | yes | yes | no | yes |
| Token recoverable from a database dump | **no** (SHA-256 only) | yes (raw sid) | n/a | yes |
| Rotates the session id, detects replay | **yes, family-wide** | no | no | no |
| Writes per request | **one per `renewAfterSeconds`** | one per request | zero | one per request |
| One extra service to operate | no | no | no | **yes** |
| Works behind PgBouncer (transaction mode) | **yes, one statement per call** | yes | yes | n/a |

The design goal is a session store you can leave running for years: the hot path is a single `UPDATE … RETURNING`, the failure modes are named, and the token in a stolen backup is useless.

## How it works

### Schema

```sql
CREATE TABLE sessions (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash      bytea       NOT NULL UNIQUE,   -- sha256 of the cookie value
  user_id         text        NOT NULL CHECK (length(user_id) BETWEEN 1 AND 255),
  data            jsonb       NOT NULL DEFAULT '{}'::jsonb,
  family_id       uuid        NOT NULL,
  rotated_from    uuid        REFERENCES sessions (id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_used_at    timestamptz NOT NULL DEFAULT now(),
  idle_expires_at timestamptz NOT NULL,
  expires_at      timestamptz NOT NULL,
  revoked_at      timestamptz,
  revoked_reason  text,
  user_agent      text,
  ip              inet,
  CONSTRAINT sessions_expiry_ordered CHECK (idle_expires_at <= expires_at),
  CONSTRAINT sessions_revoked_has_time CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
```

Four indexes: live sessions per user (partial), expiring rows, idle-expiring rows, and live rows per family.

### The three statements that matter

**Validate** — the check, the expiry comparison and the renewal are one statement, so a burst of parallel requests cannot each believe it is the first:

```sql
UPDATE sessions SET
  last_used_at    = CASE WHEN last_used_at <= now() - ($3::double precision * interval '1 second') THEN now() ELSE last_used_at END,
  idle_expires_at = CASE WHEN last_used_at <= now() - ($3::double precision * interval '1 second')
                         THEN LEAST(now() + ($2::double precision * interval '1 second'), expires_at)
                         ELSE idle_expires_at END
WHERE token_hash = $1
  AND revoked_at IS NULL
  AND expires_at > now()
  AND idle_expires_at > now()
RETURNING …;
```

The `CASE` is the write amortisation: with the default `renewAfterSeconds = 60`, an active session is rewritten at most once a minute instead of on every request, and `idle_expires_at` is capped by `expires_at` so sliding can never outlive the absolute lifetime. The row's clock is the database's `now()`, not the application's, so two app servers with drifting clocks cannot disagree about whether a session is alive.

**Rotate** — one statement, one implicit transaction, no explicit `BEGIN`, therefore safe on a pooled connection:

```sql
WITH current AS (
  SELECT id, user_id, data, family_id, expires_at, user_agent, ip
  FROM sessions
  WHERE token_hash = $1 AND revoked_at IS NULL
    AND expires_at > now() AND idle_expires_at > now()
  FOR UPDATE
), fresh AS (
  INSERT INTO sessions (token_hash, user_id, data, idle_expires_at, expires_at,
                        family_id, rotated_from, user_agent, ip)
  SELECT $2, user_id, data, LEAST(now() + ($3::double precision * interval '1 second'), expires_at),
         expires_at, family_id, id, user_agent, ip
  FROM current
  RETURNING …
), retired AS (
  UPDATE sessions SET revoked_at = now(), revoked_reason = 'rotated'
  WHERE id IN (SELECT id FROM current)
)
SELECT * FROM fresh;
```

`FOR UPDATE` serialises concurrent rotations of the same token: eight parallel calls produce exactly one new token and seven `rotated` errors, which the test suite asserts.

**Replay** — a token that was rotated away and then presented again is not just rejected, it is treated as evidence. After the grace window the store revokes every live session sharing `family_id` and answers `reuse_detected`. A stolen token used after the real client rotated is therefore detectable and self-limiting: the thief and the victim are both logged out, which is the correct outcome.

### The grace window

Two browser tabs can race a rotation. With `reuseGraceSeconds = 5` (default), a retired token seen inside the window is `rotated` — refused, but no purge. Outside it, `reuse_detected` — the family dies. Set it to `0` if every client is a single-threaded API caller and you would rather be strict; the rotation test suite runs both.

## Install

```bash
npm install postgres-session-store pg
```

Requires Node 20+ and PostgreSQL 13+ (`gen_random_uuid()` is core there — no extension needed on managed Postgres where `CREATE EXTENSION` is forbidden).

## Migrate

```bash
export DATABASE_URL=postgres://app@localhost/appdb
npx pg-session-store migrate
```

```
applied 001_sessions.sql
```

Running it again is a no-op:

```
schema is current (1 migration(s) already applied)
```

`migrate()` takes a single connection (`pg.Client`, not a pool), because the advisory lock and each migration's transaction belong to one session. It records a SHA-256 of every file it applies and refuses to continue if an already-applied file was edited — edit a migration in place and you get:

```
001_sessions.sql changed after it was applied (checksum d1d74b48538b → c8836fe0aebb);
add a new migration instead of editing this one
```

## Use it

```ts
import { Client } from "pg";
import { SessionStore } from "postgres-session-store";

const db = new Client({ connectionString: process.env.DATABASE_URL });
await db.connect();

const store = new SessionStore({ db });          // ttl 30 days, idle 7 days
const { token, session } = await store.create({ userId: "ada", data: { plan: "trial" } });
// token → Set-Cookie; session.id → log line; the token is never stored anywhere else

const live = await store.validate(token);        // slides the idle window
await store.mergeData(token, { plan: "pro" });   // shallow jsonb merge
const next = await store.rotate(token);          // new token, same session, old one retired
await store.revoke(next.token, "logout");        // returns false if already gone
```

A complete server is in [`examples/node-http.ts`](./examples/node-http.ts) — 120 lines, no framework, one cookie, five routes.

```bash
npm run build && node dist/examples/node-http.js
```

```
listening on http://localhost:8099
```

Real transcript against that server and a real database:

```
$ curl -i -c jar -X POST localhost:8099/login -H 'content-type: application/json' -d '{"userId":"ada"}'
HTTP/1.1 201 Created
set-cookie: sid=SZ_kYgVTPEgKFQ_ohu0BdxqRV7yztxBswU7BM74tRmU; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax

{ "userId": "ada", "sessionId": "9629c31e-9b6b-41f6-bb07-f147915b9109" }

$ curl -b jar localhost:8099/me
{
  "userId": "ada",
  "data": { "plan": "trial" },
  "lastUsedAt": "2026-12-08T15:23:44.249Z",
  "idleUntil": "2026-12-08T16:23:44.249Z"
}

$ curl -b jar localhost:8099/sessions
[ { "id": "9629c31e-…", "lastUsedAt": "2026-12-08T15:23:44.249Z", "ip": "127.0.0.1" } ]
```

Replay detection, with `reuseGraceSeconds: 0`:

```
old token    reuse_detected  token replay detected; every session in the family was revoked
new token    revoked         session has been revoked (reuse_detected)
```

## API

`new SessionStore(options)` — `db` (anything with `query(text, values)`), plus `ttlSeconds` (30 days), `idleSeconds` (7 days), `renewAfterSeconds` (60), `reuseGraceSeconds` (5), `sweepRetentionSeconds` (7 days). Configuration is validated in the constructor; `idleSeconds > ttlSeconds` throws rather than silently making the idle window unreachable.

| Method | Returns | Notes |
|---|---|---|
| `create({ userId, data?, ttlSeconds?, idleSeconds?, userAgent?, ip?, familyId? })` | `{ token, session }` | token is 43 chars, 256 bits of CSPRNG |
| `validate(token, { renewAfterSeconds? })` | `Session` | one statement; throws a `SessionError` with a code |
| `rotate(token)` | `{ token, session }` | new token, same session and family, absolute expiry preserved |
| `revoke(token, reason?)` | `boolean` | `false` when the token was already dead |
| `revokeAllForUser(userId, { exceptSessionId?, reason? })` | `number` | "sign out everywhere" |
| `listForUser(userId)` | `Session[]` | live only, most recently used first |
| `countActiveForUser(userId)` | `number` | for "you have 4 active sessions" screens |
| `mergeData(token, patch)` | `Session \| null` | shallow `jsonb` merge; `null` when the session is dead |
| `sweep({ retentionSeconds? })` | `{ deleted }` | one indexed `DELETE`; run it from cron |
| `stats()` | `Stats` | `total, active, idleExpired, absoluteExpired, revoked, users` |

### Errors

Every rejection is a `SessionError` with a `code` you can switch on — never a `null`:

| `code` | Meaning | Usual handling |
|---|---|---|
| `not_found` | no row for that token (also: malformed token) | redirect to login |
| `expired_idle` / `expired_absolute` (`reason` is `idle` / `absolute`) | the row exists and is past its lifetime | redirect to login, clear cookie |
| `revoked` (`reason` = why) | logout, `revokeAllForUser`, or a replay purge | redirect to login |
| `rotated` | retired moments ago, inside the grace window | retry once, or treat as logged out |
| `reuse_detected` | a replay; the family has been revoked | force full re-authentication, log a security event |
| `invalid_argument` / `configuration` | programmer error, thrown before any SQL | fix the call |

## Cookies

`sessionCookie(name, token, options)` returns a hardened `Set-Cookie` value; `parseCookies(header)` reads the request header; `clearSessionCookie(name, options)` expires it with `Max-Age=0` and the epoch `Expires`. `__Host-` names are enforced (Secure, `Path=/`, no `Domain`), `SameSite=None` without `Secure` is refused, and a token containing CR/LF throws instead of splitting the response header.

```ts
import { sessionCookie, parseCookies } from "postgres-session-store";

res.setHeader("Set-Cookie", sessionCookie("__Host-sid", token, { maxAgeSeconds: 30 * 86_400 }));
const token = parseCookies(req.headers.cookie)["__Host-sid"];
```

## Operations

```bash
npx pg-session-store stats              # total 4  active 1  idle-expired 0  absolute-expired 0  revoked 3  users 1
npx pg-session-store stats --json       # {"total":4,"active":1,…}
npx pg-session-store sweep --retention 7
npx pg-session-store list ada
npx pg-session-store inspect <token>    # what a token resolves to, including its state
npx pg-session-store revoke <token>
```

`sweep` only removes rows that have been dead for the retention period, so a user writing in about "I was logged out yesterday" can still be answered. Keep revocation history for a week; keep it longer if you need it for incident review.

A cron entry is enough:

```
17 4 * * *  DATABASE_URL=… npx pg-session-store sweep --retention 7
```

Worth alerting on: `stats().active` collapsing to zero (cookie or clock problem), `reuse_detected` counts rising, and `sweep` deleting nothing for days (the cron is not running).

## Design decisions

**Hash only.** A session table is a credential store; treat it like one. The token is 256 bits of CSPRNG output, so a SHA-256 of it cannot be brute-forced, and no lookup ever needs the plaintext. `tokensEqual()` is exposed for callers comparing tokens outside the database.

**Server clock, not app clock.** Every comparison uses Postgres `now()`. Two instances behind a load balancer with clocks a few seconds apart would otherwise disagree about expiry for no reason.

**One statement per operation.** No explicit transactions means no pinning a connection between statements, which is what makes the store safe behind PgBouncer in transaction mode — the common failure of "works in staging, deadlocks in production".

**Idle capped by absolute.** `CHECK (idle_expires_at <= expires_at)` makes a 30-day session unable to become a permanent one through use, and the cap is applied in SQL rather than in application code so a direct write cannot break it.

**Rotation on privilege change.** Log in, change a password, elevate a role: rotate. The old token is retired immediately and a replay of it is evidence of theft rather than an unexplained 401.

**No signing layer.** Cookies do not need an HMAC: the token is already unguessable and the server is the source of truth. Adding a signature would only add a secret to rotate without changing any attacker's capability.

## Limits and non-goals

- **Bearer tokens need TLS.** A session cookie is a bearer credential; serve over HTTPS and set `Secure`. Nothing here can compensate for plaintext HTTP.
- **Not a rate limiter or bot detector.** `validate()` is cheap, but protecting a login endpoint is a different job.
- **No encryption at rest beyond what Postgres gives you.** `data` is `jsonb` — put nothing there you would not put in a backup. The *token* is hashed, which is the part that matters.
- **Not multi-region.** Correctness leans on one primary's clock and on `ON CONFLICT`-free single-statement writes; a multi-primary topology would need a different design.
- **`sweep` is not automatic.** There is no background timer inside a library. Run the CLI, or call `store.sweep()` from your scheduler.
- **Rotation does not extend life.** By design, `expires_at` is inherited; a session's absolute lifetime is decided at `create()` and never renewed.

## Tests

31 tests across five files, all against a real PostgreSQL server — the store's whole job is SQL, so a mocked driver would test the mock:

| File | Covers |
|---|---|
| `test/store.test.ts` | token never stored in the clear, sliding renewal with write amortisation, idle vs absolute expiry, revocation, `revokeAllForUser` with an exception, listing, `jsonb` merge, `stats`, `sweep`, argument validation, quotes and unicode round-trip |
| `test/rotation.test.ts` | rotation keeps the family, grace-window behaviour, replay purges the family, absolute expiry is inherited, eight concurrent rotations produce one winner |
| `test/migrate.test.ts` | applied once, checksummed, idempotent; edited migration refused |
| `test/cookie.test.ts` | hardened attributes, `__Host-` rules, expiry, parsing, CRLF injection refused |
| `test/cli.test.ts` | a real database created, migrated, inspected and dropped through the CLI process |

```bash
createdb pgsess_test
DATABASE_URL=postgres://localhost/pgsess_test npm test
```

Each test file works in its own throwaway schema and drops it afterwards, so a shared database is fine. Without `DATABASE_URL` the database suites skip with a message rather than failing.

CI runs the matrix on PostgreSQL 13, 15 and 16 against Node 20 and 22 (`.github/workflows/ci.yml`).

## License

MIT — see [LICENSE](./LICENSE).
