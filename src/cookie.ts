import { InvalidArgumentError } from "./errors.js";

export interface CookieOptions {
  /** Default 30 days. `null` makes it a session cookie that dies with the browser tab. */
  maxAgeSeconds?: number | null;
  /** Default true. A session cookie without Secure leaks over plain HTTP. */
  secure?: boolean;
  /** Default `lax`. */
  sameSite?: "lax" | "strict" | "none";
  /** Default `/`. */
  path?: string;
  /** Default `HttpOnly`: the token must never be reachable from JavaScript. */
  httpOnly?: boolean;
  domain?: string | null;
}

const NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** RFC 6265 cookie-octet: printable ASCII minus DQUOTE, comma, semicolon and backslash. */
const VALUE_PATTERN = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;

const DOMAIN_PATTERN = /^[.]?[A-Za-z0-9-]+([.][A-Za-z0-9-]+)*$/;

/** Headers are strings, so a stray CR/LF in either half would split the response. */
export function assertCookieName(name: string): void {
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    throw new InvalidArgumentError(`invalid cookie name: ${JSON.stringify(name)}`);
  }
  if (name.startsWith("__Host-") && name.length <= "__Host-".length) {
    throw new InvalidArgumentError("a __Host- cookie needs a name after the prefix");
  }
}

export function assertCookieValue(value: string): void {
  if (typeof value !== "string" || !VALUE_PATTERN.test(value)) {
    throw new InvalidArgumentError("token contains characters that cannot appear in a cookie value");
  }
}

/**
 * The `Set-Cookie` value that carries a freshly issued token.
 *
 * Defaults are the strict ones: `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`.
 * A `__Host-` name additionally forbids `Domain` and any path but `/`, and those
 * rules are enforced here rather than left to the browser to reject silently.
 */
export function sessionCookie(name: string, token: string, options: CookieOptions = {}): string {
  assertCookieName(name);
  assertCookieValue(token);
  if (options.domain != null && options.domain !== "" && !DOMAIN_PATTERN.test(options.domain)) {
    throw new InvalidArgumentError(`invalid cookie domain: ${JSON.stringify(options.domain)}`);
  }

  const secure = options.secure ?? true;
  const path = options.path ?? "/";
  const httpOnly = options.httpOnly ?? true;
  const sameSite = options.sameSite ?? "lax";
  const maxAgeSeconds = options.maxAgeSeconds === undefined ? 30 * 86_400 : options.maxAgeSeconds;

  if (name.startsWith("__Host-")) {
    if (!secure) throw new InvalidArgumentError("a __Host- cookie must be Secure");
    if (path !== "/") throw new InvalidArgumentError("a __Host- cookie must use Path=/");
    if (options.domain) throw new InvalidArgumentError("a __Host- cookie must not set Domain");
  }
  if (sameSite === "none" && !secure) {
    throw new InvalidArgumentError("SameSite=None requires Secure; browsers reject the cookie otherwise");
  }
  if (maxAgeSeconds !== null && !(Number.isFinite(maxAgeSeconds) && maxAgeSeconds >= 0)) {
    throw new InvalidArgumentError("maxAgeSeconds must be a non-negative number, or null for a session cookie");
  }

  const parts = [`${name}=${token}`, `Path=${path}`];
  if (options.domain) parts.push(`Domain=${options.domain}`);
  if (maxAgeSeconds !== null) parts.push(`Max-Age=${Math.floor(maxAgeSeconds)}`);
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");
  parts.push(`SameSite=${sameSite[0]!.toUpperCase()}${sameSite.slice(1)}`);
  return parts.join("; ");
}

/** Expire the cookie the browser holds. The attributes must match how it was set. */
export function clearSessionCookie(name: string, options: CookieOptions = {}): string {
  return `${sessionCookie(name, "", { ...options, maxAgeSeconds: 0 })}; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

/**
 * Parse a `Cookie:` request header. The first occurrence of a name wins — that
 * is the browser's own ordering, and a second cookie of the same name cannot
 * be allowed to shadow the first.
 */
export function parseCookies(header: string | null | undefined): Record<string, string> {
  const jar: Record<string, string> = {};
  if (!header) return jar;
  for (const segment of header.split(";")) {
    const index = segment.indexOf("=");
    if (index <= 0) continue;
    const name = segment.slice(0, index).trim();
    if (!NAME_PATTERN.test(name)) continue;
    if (Object.prototype.hasOwnProperty.call(jar, name)) continue;
    let value = segment.slice(index + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      jar[name] = decodeURIComponent(value);
    } catch {
      jar[name] = value;
    }
  }
  return jar;
}

/** One cookie out of a request header, or null when absent or empty. */
export function readCookie(header: string | null | undefined, name = "sid"): string | null {
  const value = parseCookies(header)[name];
  return value === undefined || value === "" ? null : value;
}
