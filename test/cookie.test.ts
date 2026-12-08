import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { clearSessionCookie, parseCookies, sessionCookie } from "../src/cookie.js";

describe("cookies", () => {
  test("serialises a hardened cookie", () => {
    const header = sessionCookie("sid", "abc", { secure: true, maxAgeSeconds: 60 });
    assert.match(header, /^sid=abc;/);
    assert.match(header, /HttpOnly/);
    assert.match(header, /Secure/);
    assert.match(header, /SameSite=Lax/);
    assert.match(header, /Path=\//);
    assert.match(header, /Max-Age=60/);
  });

  test("__Host- names must be secure, path-rooted and domain-free", () => {
    const header = sessionCookie("__Host-sid", "abc");
    assert.match(header, /Secure/);
    assert.match(header, /Path=\//);
    assert.doesNotMatch(header, /Domain=/);
    assert.throws(() => sessionCookie("__Host-sid", "abc", { secure: false, path: "/" }), /__Host-/);
    assert.throws(() => sessionCookie("__Host-sid", "abc", { domain: "example.com" }), /__Host-/);
  });

  test("clearing sends an empty value that expires immediately", () => {
    const header = clearSessionCookie("sid", { secure: true });
    assert.match(header, /^sid=;/);
    assert.match(header, /Max-Age=0/);
    assert.match(header, /Expires=Thu, 01 Jan 1970/);
  });

  test("parses a Cookie header, first name wins, malformed segments are ignored", () => {
    const jar = parseCookies("a=1; broken; b=%E2%9C%93; a=2;");
    assert.equal(jar.a, "1");
    assert.equal(jar.b, "✓");
    assert.equal(jar.broken, undefined);
  });

  test("rejects a token that could break out of the header", () => {
    assert.throws(() => sessionCookie("sid", "abc\r\nSet-Cookie: evil=1"), /token/);
  });
});
