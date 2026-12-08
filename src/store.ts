import { isIP } from "node:net";
import {
  ConfigurationError,
  InvalidArgumentError,
  SessionExpiredError,
  SessionNotFoundError,
  SessionReuseDetectedError,
  SessionRevokedError,
  SessionRotatedError,
} from "./errors.js";
import { hashToken, looksLikeToken, mintToken } from "./tokens.js";
import type {
  CreateOptions,
  Issued,
  Queryable,
  RevokeAllOptions,
  Session,
  Stats,
  StoreOptions,
  SweepResult,
  SweepOptions,
  ValidateOptions,
} from "./types.js";

export const DAY = 86_400;

const COLUMNS = `id::text AS id, user_id, data, family_id::text AS family_id,
  rotated_from::text AS rotated_from, created_at, last_used_at, idle_expires_at,
  expires_at, revoked_at, revoked_reason, user_agent, host(ip) AS ip`;

interface Row {
  id: string;
  user_id: string;
  data: Record<string, unknown>;
  family_id: string;
  rotated_from: string | null;
  created_at: Date;
  last_used_at: Date;
  idle_expires_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  revoked_reason: string | null;
  user_agent: string | null;
  ip: string | null;
}

function toSession(row: Row): Session {
  return {
    id: row.id,
    userId: row.user_id,
    data: row.data,
    familyId: row.family_id,
    rotatedFrom: row.rotated_from,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    idleExpiresAt: row.idle_expires_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason,
    userAgent: row.user_agent,
    ip: row.ip,
  };
}

/** `now() + n seconds`, with the number bound as a parameter rather than spliced in. */
const AFTER = (param: number) => `now() + ($${param}::double precision * interval '1 second')`;

/**
 * Server-side sessions in Postgres.
 *
 * Three properties drive the shape of every statement here:
 * the token is hashed before it is stored, the idle window slides without a
 * write on every request, and no operation needs more than one round trip —
 * so the store is safe behind PgBouncer in transaction mode.
 */
export class SessionStore {
  readonly ttlSeconds: number;
  readonly idleSeconds: number;
  readonly renewAfterSeconds: number;
  readonly reuseGraceSeconds: number;
  readonly sweepRetentionSeconds: number;

  #db: Queryable;

  constructor(options: StoreOptions) {
    if (!options || typeof options !== "object") {
      throw new ConfigurationError("SessionStore needs an options object with a `db`");
    }
    const db = options.db;
    if (!db || typeof db.query !== "function") {
      throw new ConfigurationError("SessionStore needs `db`: a pg Pool or Client (anything with query(text, values))");
    }
    this.#db = db;
    this.ttlSeconds = options.ttlSeconds ?? 30 * DAY;
    this.idleSeconds = options.idleSeconds ?? 7 * DAY;
    this.renewAfterSeconds = options.renewAfterSeconds ?? 60;
    this.reuseGraceSeconds = options.reuseGraceSeconds ?? 5;
    this.sweepRetentionSeconds = options.sweepRetentionSeconds ?? 7 * DAY;

    for (const [name, value] of [
      ["ttlSeconds", this.ttlSeconds],
      ["idleSeconds", this.idleSeconds],
      ["renewAfterSeconds", this.renewAfterSeconds],
      ["reuseGraceSeconds", this.reuseGraceSeconds],
      ["sweepRetentionSeconds", this.sweepRetentionSeconds],
    ] as const) {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        throw new ConfigurationError(`${name} must be a non-negative number, got ${String(value)}`);
      }
    }
    if (this.ttlSeconds <= 0) throw new ConfigurationError("ttlSeconds must be greater than zero");
    if (this.idleSeconds <= 0) throw new ConfigurationError("idleSeconds must be greater than zero");
    if (this.idleSeconds > this.ttlSeconds) {
      throw new ConfigurationError("idleSeconds cannot exceed ttlSeconds: the idle window would never be reachable");
    }
  }

  /** Start a session. The token is returned once and never written in the clear. */
  async create(options: CreateOptions): Promise<Issued> {
    if (!options || typeof options !== "object") throw new InvalidArgumentError("create() needs an options object");
    const { userId } = options;
    if (typeof userId !== "string" || userId.trim() === "") {
      throw new InvalidArgumentError("userId must be a non-empty string");
    }
    const ttlSeconds = options.ttlSeconds ?? this.ttlSeconds;
    const idleSeconds = options.idleSeconds ?? this.idleSeconds;
    if (!(idleSeconds > 0) || !(ttlSeconds > 0)) {
      throw new InvalidArgumentError("ttlSeconds and idleSeconds must be greater than zero");
    }
    if (idleSeconds > ttlSeconds) throw new InvalidArgumentError("idleSeconds cannot exceed ttlSeconds");
    if (options.ip != null && (typeof options.ip !== "string" || isIP(options.ip) === 0)) {
      throw new InvalidArgumentError("ip must be an IPv4 or IPv6 address, or null");
    }

    const token = mintToken();
    const data = options.data ?? {};
    const { rows } = await this.#db.query(
      `INSERT INTO sessions (token_hash, user_id, data, idle_expires_at, expires_at, family_id, user_agent, ip)
       VALUES ($1, $2, $3::jsonb, ${AFTER(4)}, ${AFTER(5)}, COALESCE($6::uuid, gen_random_uuid()), $7, $8::inet)
       RETURNING ${COLUMNS}`,
      [hashToken(token), userId, JSON.stringify(data), idleSeconds, ttlSeconds, options.familyId ?? null, options.userAgent ?? null, options.ip ?? null],
    );
    const row = rows[0] as Row | undefined;
    if (!row) throw new Error("create() inserted nothing; is the sessions table migrated?");
    return { token, session: toSession(row) };
  }

  /**
   * Check a token and slide its idle window.
   *
   * One statement does the check, the expiry comparison and the renewal, so a
   * burst of requests cannot each believe it is the first. The row is rewritten
   * only when the idle window is older than `renewAfterSeconds`, which turns
   * "a write per request" into "a write per minute per session".
   */
  async validate(token: string, options: ValidateOptions = {}): Promise<Session> {
    if (!looksLikeToken(token)) throw new SessionNotFoundError("malformed token");

    const renewAfter = options.renewAfterSeconds ?? this.renewAfterSeconds;
    const stale = `last_used_at <= now() - ($${3}::double precision * interval '1 second')`;
    const { rows } = await this.#db.query(
      `UPDATE sessions SET
         last_used_at = CASE WHEN ${stale} THEN now() ELSE last_used_at END,
         idle_expires_at = CASE WHEN ${stale} THEN LEAST(${AFTER(2)}, expires_at) ELSE idle_expires_at END
       WHERE token_hash = $1
         AND revoked_at IS NULL
         AND expires_at > now()
         AND idle_expires_at > now()
       RETURNING ${COLUMNS}`,
      [hashToken(token), this.idleSeconds, renewAfter],
    );
    const row = rows[0] as Row | undefined;
    if (row) return toSession(row);

    throw await this.#explainMiss(hashToken(token));
  }

  /**
   * Replace a token with a fresh one, same session, same family. Doing this at
   * login, privilege change and periodically limits how long a stolen token
   * lives; replaying the retired one revokes the whole family.
   */
  async rotate(token: string): Promise<Issued> {
    if (!looksLikeToken(token)) throw new SessionNotFoundError("malformed token");

    const next = mintToken();
    const { rows } = await this.#db.query(
      `WITH current AS (
         SELECT id, user_id, data, family_id, expires_at, user_agent, ip
         FROM sessions
         WHERE token_hash = $1
           AND revoked_at IS NULL
           AND expires_at > now()
           AND idle_expires_at > now()
         FOR UPDATE
       ), fresh AS (
         INSERT INTO sessions (token_hash, user_id, data, idle_expires_at, expires_at, family_id, rotated_from, user_agent, ip)
         SELECT $2, user_id, data, LEAST(${AFTER(3)}, expires_at), expires_at, family_id, id, user_agent, ip
         FROM current
         RETURNING ${COLUMNS}
       ), retired AS (
         UPDATE sessions SET revoked_at = now(), revoked_reason = 'rotated'
         WHERE id IN (SELECT id FROM current)
       )
       SELECT * FROM fresh`,
      [hashToken(token), hashToken(next), this.idleSeconds],
    );
    const row = rows[0] as Row | undefined;
    if (!row) throw await this.#explainMiss(hashToken(token));
    return { token: next, session: toSession(row) };
  }

  /** Retire one token. Returns false when it was already gone. */
  async revoke(token: string, reason = "logout"): Promise<boolean> {
    if (!looksLikeToken(token)) return false;
    const result = await this.#db.query(
      `UPDATE sessions SET revoked_at = now(), revoked_reason = $2
       WHERE token_hash = $1 AND revoked_at IS NULL`,
      [hashToken(token), reason],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /** Every other device, gone. The usual body of "sign out everywhere". */
  async revokeAllForUser(userId: string, options: RevokeAllOptions = {}): Promise<number> {
    if (typeof userId !== "string" || userId.trim() === "") {
      throw new InvalidArgumentError("userId must be a non-empty string");
    }
    const result = await this.#db.query(
      `UPDATE sessions SET revoked_at = now(), revoked_reason = $2
       WHERE user_id = $1
         AND revoked_at IS NULL
         AND ($3::uuid IS NULL OR id <> $3::uuid)`,
      [userId, options.reason ?? "logout_all", options.exceptSessionId ?? null],
    );
    return result.rowCount ?? 0;
  }

  /** Live sessions for a user, most recently used first. */
  async listForUser(userId: string): Promise<Session[]> {
    if (typeof userId !== "string" || userId.trim() === "") {
      throw new InvalidArgumentError("userId must be a non-empty string");
    }
    const { rows } = await this.#db.query(
      `SELECT ${COLUMNS} FROM sessions
       WHERE user_id = $1
         AND revoked_at IS NULL
         AND expires_at > now()
         AND idle_expires_at > now()
       ORDER BY last_used_at DESC`,
      [userId],
    );
    return (rows as Row[]).map(toSession);
  }

  async countActiveForUser(userId: string): Promise<number> {
    if (typeof userId !== "string" || userId.trim() === "") {
      throw new InvalidArgumentError("userId must be a non-empty string");
    }
    const { rows } = await this.#db.query(
      `SELECT count(*)::int AS n FROM sessions
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() AND idle_expires_at > now()`,
      [userId],
    );
    return (rows[0] as { n: number }).n;
  }

  /** Shallow-merge into the session's JSON payload. `null` when the session is gone. */
  async mergeData(token: string, patch: Record<string, unknown>): Promise<Session | null> {
    if (!looksLikeToken(token)) throw new SessionNotFoundError("malformed token");
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new InvalidArgumentError("patch must be a plain object");
    }
    const { rows } = await this.#db.query(
      `UPDATE sessions SET data = data || $2::jsonb
       WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now() AND idle_expires_at > now()
       RETURNING ${COLUMNS}`,
      [hashToken(token), JSON.stringify(patch)],
    );
    const row = rows[0] as Row | undefined;
    return row ? toSession(row) : null;
  }

  /** Delete dead rows. Run it from cron; it is a single indexed DELETE. */
  async sweep(options: SweepOptions = {}): Promise<SweepResult> {
    const retention = options.retentionSeconds ?? this.sweepRetentionSeconds;
    const result = await this.#db.query(
      `DELETE FROM sessions
       WHERE (revoked_at IS NOT NULL AND revoked_at < now() - ($1::double precision * interval '1 second'))
          OR expires_at < now() - ($1::double precision * interval '1 second')`,
      [retention],
    );
    return { deleted: result.rowCount ?? 0 };
  }

  async stats(): Promise<Stats> {
    const { rows } = await this.#db.query(
      `SELECT
         count(*)::int AS total,
         count(*) FILTER (WHERE revoked_at IS NULL AND expires_at > now() AND idle_expires_at > now())::int AS active,
         count(*) FILTER (WHERE revoked_at IS NULL AND expires_at > now() AND idle_expires_at <= now())::int AS idle_expired,
         count(*) FILTER (WHERE revoked_at IS NULL AND expires_at <= now())::int AS absolute_expired,
         count(*) FILTER (WHERE revoked_at IS NOT NULL)::int AS revoked,
         count(DISTINCT user_id) FILTER (WHERE revoked_at IS NULL AND expires_at > now() AND idle_expires_at > now())::int AS users
       FROM sessions`,
    );
    const row = rows[0] as {
      total: number;
      active: number;
      idle_expired: number;
      absolute_expired: number;
      revoked: number;
      users: number;
    };
    return {
      total: row.total,
      active: row.active,
      idleExpired: row.idle_expired,
      absoluteExpired: row.absolute_expired,
      revoked: row.revoked,
      users: row.users,
    };
  }

  /**
   * The statement above failed because the row is not usable. Say why, and in
   * the one case that matters — a retired token coming back — kill the family
   * so a replay cannot outlive the original.
   */
  async #explainMiss(tokenHash: Buffer) {
    const { rows } = await this.#db.query(
      `SELECT revoked_reason, family_id::text AS family_id, expires_at, idle_expires_at,
              EXTRACT(EPOCH FROM (now() - revoked_at)) AS seconds_since_revoke
       FROM sessions WHERE token_hash = $1`,
      [tokenHash],
    );
    const row = rows[0] as
      | { revoked_reason: string | null; family_id: string; expires_at: Date; idle_expires_at: Date; seconds_since_revoke: string | null }
      | undefined;
    if (!row) return new SessionNotFoundError();

    if (row.revoked_reason !== null) {
      if (row.revoked_reason === "rotated") {
        const since = Number(row.seconds_since_revoke ?? Number.POSITIVE_INFINITY);
        if (since <= this.reuseGraceSeconds) return new SessionRotatedError();
        await this.#revokeFamily(row.family_id, "reuse_detected");
        return new SessionReuseDetectedError();
      }
      return new SessionRevokedError(row.revoked_reason);
    }
    const now = Date.now();
    if (row.expires_at.getTime() <= now) return new SessionExpiredError("absolute");
    if (row.idle_expires_at.getTime() <= now) return new SessionExpiredError("idle");
    // Reachable only if the row expired between the two statements.
    return new SessionExpiredError("idle");
  }

  async #revokeFamily(familyId: string, reason: string): Promise<number> {
    const result = await this.#db.query(
      `UPDATE sessions SET revoked_at = now(), revoked_reason = $2
       WHERE family_id = $1::uuid AND revoked_at IS NULL`,
      [familyId, reason],
    );
    return result.rowCount ?? 0;
  }
}
