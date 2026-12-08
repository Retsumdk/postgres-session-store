/**
 * Anything that can run a parameterised statement. `pg.Pool`, `pg.Client`,
 * `postgres.js`'s `sql` wrapper (via a thin shim) and PgBouncer-fronted pools
 * all satisfy this, so the store never depends on one driver.
 */
export interface Queryable {
  query(text: string, values?: readonly any[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

/** A session as stored, with the token nowhere in sight. */
export interface Session {
  id: string;
  userId: string;
  data: Record<string, unknown>;
  familyId: string;
  rotatedFrom: string | null;
  createdAt: Date;
  lastUsedAt: Date;
  idleExpiresAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  revokedReason: string | null;
  userAgent: string | null;
  ip: string | null;
}

/** A session plus the bearer token that proves it. Returned once, never stored. */
export interface Issued {
  token: string;
  session: Session;
}

export interface StoreOptions {
  db: Queryable;
  /** Absolute lifetime of a session. Default 30 days. */
  ttlSeconds?: number;
  /** Inactivity lifetime, pushed forward on use. Default 7 days. */
  idleSeconds?: number;
  /**
   * Only rewrite the row when the idle window is this stale. Default 60.
   * Zero means "write on every request".
   */
  renewAfterSeconds?: number;
  /**
   * A retired token seen again within this margin is treated as a request
   * racing its own rotation, not as a replay. Default 5.
   */
  reuseGraceSeconds?: number;
  /** How long dead rows linger for forensics. Default 7 days. */
  sweepRetentionSeconds?: number;
}

export interface CreateOptions {
  userId: string;
  data?: Record<string, unknown>;
  ttlSeconds?: number;
  idleSeconds?: number;
  userAgent?: string | null;
  ip?: string | null;
  /** Continue an existing rotation family instead of starting a new one. */
  familyId?: string;
}

export interface ValidateOptions {
  /** Override the store's write-amortisation window for this call. */
  renewAfterSeconds?: number;
}

export interface RevokeAllOptions {
  exceptSessionId?: string;
  reason?: string;
}

export interface SweepOptions {
  retentionSeconds?: number;
}

export interface Stats {
  total: number;
  active: number;
  idleExpired: number;
  absoluteExpired: number;
  revoked: number;
  users: number;
}

export interface SweepResult {
  deleted: number;
}
