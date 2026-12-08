-- gen_random_uuid() is core since PostgreSQL 13; this repo supports 13+.
DO $$
BEGIN
  IF current_setting('server_version_num')::int < 130000 THEN
    RAISE EXCEPTION 'postgres-session-store requires PostgreSQL 13 or newer (found %)',
      current_setting('server_version');
  END IF;
END $$;

CREATE TABLE sessions (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash      bytea       NOT NULL UNIQUE,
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

COMMENT ON TABLE sessions IS 'Server-side sessions; the bearer token itself is never stored, only its sha256.';
COMMENT ON COLUMN sessions.token_hash IS 'sha256 of the opaque token held in the client cookie (32 bytes).';
COMMENT ON COLUMN sessions.family_id IS 'Every session derived from one login shares a family, so a replay can revoke them together.';

CREATE INDEX sessions_user_live_idx ON sessions (user_id, last_used_at DESC)
  WHERE revoked_at IS NULL;
CREATE INDEX sessions_expiry_idx ON sessions (expires_at);
CREATE INDEX sessions_idle_idx ON sessions (idle_expires_at);
CREATE INDEX sessions_family_idx ON sessions (family_id) WHERE revoked_at IS NULL;
