import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** 32 CSPRNG bytes, base64url, unpadded: 43 characters, 256 bits. */
export const TOKEN_LENGTH = 43;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function mintToken(): string {
  return randomBytes(32).toString("base64url");
}

export function looksLikeToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

/**
 * What the database keeps. A dumped table therefore hands an attacker nothing
 * usable: the token itself exists only in the client's cookie.
 */
export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/** Constant-time comparison, for callers comparing tokens outside the database. */
export function tokensEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}
