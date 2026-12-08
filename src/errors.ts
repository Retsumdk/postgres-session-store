export type SessionErrorCode =
  | "not_found"
  | "expired_idle"
  | "expired_absolute"
  | "revoked"
  | "rotated"
  | "reuse_detected"
  | "invalid_argument"
  | "configuration";

export class SessionError extends Error {
  readonly code: SessionErrorCode;
  /** For `revoked`: why the row was retired. For `expired`: `idle` or `absolute`. */
  readonly reason: string | null;

  constructor(code: SessionErrorCode, message: string, reason: string | null = null) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.reason = reason;
  }
}

/** No row carries that token. Also the verdict for a malformed token. */
export class SessionNotFoundError extends SessionError {
  constructor(message = "no session for that token") {
    super("not_found", message);
  }
}

export class SessionExpiredError extends SessionError {
  constructor(reason: "idle" | "absolute") {
    super(
      reason === "idle" ? "expired_idle" : "expired_absolute",
      reason === "idle" ? "session expired through inactivity" : "session reached its absolute lifetime",
      reason,
    );
  }
}

export class SessionRevokedError extends SessionError {
  constructor(reason: string | null) {
    super("revoked", `session has been revoked${reason ? ` (${reason})` : ""}`, reason);
  }
}

/** A retired token seen inside the grace window: most likely a racing request. */
export class SessionRotatedError extends SessionError {
  constructor() {
    super("rotated", "token was rotated moments ago; the replacement is still valid");
  }
}

/** A retired token seen after the grace window: the family has been revoked. */
export class SessionReuseDetectedError extends SessionError {
  constructor() {
    super("reuse_detected", "token replay detected; every session in the family was revoked");
  }
}

export class InvalidArgumentError extends SessionError {
  constructor(message: string) {
    super("invalid_argument", message);
  }
}

export class ConfigurationError extends SessionError {
  constructor(message: string) {
    super("configuration", message);
  }
}
