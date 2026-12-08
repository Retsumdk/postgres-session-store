import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { SessionError } from "../src/errors.js";
import { fixture, skipReason, type Fixture } from "./support.js";

describe("SessionStore", { skip: skipReason() }, () => {
  let f: Fixture;
  before(async () => {
    f = await fixture();
  });
  after(async () => {
    await f.close();
  });

  test("create issues a token and stores only its digest", async () => {
    const { token, session } = await f.store.create({
      userId: "user-1",
      data: { role: "admin" },
      userAgent: "curl/8.5.0",
      ip: "203.0.113.9",
    });
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(session.userId, "user-1");
    assert.deepEqual(session.data, { role: "admin" });
    assert.equal(session.ip, "203.0.113.9");
    assert.equal(session.revokedAt, null);
    assert.ok(session.expiresAt.getTime() > session.idleExpiresAt.getTime() - 86_400_000);

    const { rows } = await f.db.query("SELECT encode(token_hash, 'hex') AS hash FROM sessions");
    assert.equal((rows[0] as { hash: string }).hash, createHash("sha256").update(token).digest("hex"));
    const raw = await f.db.query("SELECT * FROM sessions");
    assert.ok(!JSON.stringify(raw.rows).includes(token), "the plaintext token must never reach the row");
  });

  test("validate returns the session and leaves a fresh row untouched", async () => {
    const { token, session } = await f.store.create({ userId: "user-2" });
    const seen = await f.store.validate(token);
    assert.equal(seen.id, session.id);
    assert.equal(seen.lastUsedAt.getTime(), session.lastUsedAt.getTime());
    const again = await f.store.validate(token);
    assert.equal(again.id, session.id);
  });

  test("validate renews the idle window once the row is older than renewAfterSeconds", async () => {
    const { token, session } = await f.store.create({ userId: "user-3", idleSeconds: 60 });
    await f.db.query(
      "UPDATE sessions SET last_used_at = now() - interval '120 seconds', idle_expires_at = now() + interval '5 seconds' WHERE id = $1",
      [session.id],
    );
    const renewed = await f.store.validate(token);
    assert.ok(renewed.idleExpiresAt.getTime() > session.idleExpiresAt.getTime() + 30_000);
    assert.ok(renewed.lastUsedAt.getTime() > session.lastUsedAt.getTime());
  });

  test("the idle window never extends past the absolute expiry", async () => {
    const { token, session } = await f.store.create({ userId: "user-4", idleSeconds: 3600 });
    await f.db.query("UPDATE sessions SET idle_expires_at = now() + interval '2 seconds', expires_at = now() + interval '10 seconds' WHERE id = $1", [session.id]);
    const renewed = await f.store.validate(token);
    assert.ok(renewed.idleExpiresAt.getTime() <= renewed.expiresAt.getTime());
  });

  test("a token that was never issued is not found", async () => {
    const { token, session } = await f.store.create({ userId: "user-5" });
    assert.ok(token.length > 0);
    assert.ok(session.id);
    await assert.rejects(f.store.validate("A".repeat(43)), (error: unknown) => {
      assert.ok(error instanceof SessionError);
      assert.equal(error.code, "not_found");
      return true;
    });
  });

  test("an idle-expired session says so and is not renewed", async () => {
    const { token, session } = await f.store.create({ userId: "user-6" });
    await f.db.query("UPDATE sessions SET idle_expires_at = now() - interval '2 seconds' WHERE id = $1", [session.id]);
    await assert.rejects(f.store.validate(token), (error: unknown) => {
      assert.ok(error instanceof SessionError);
      assert.equal(error.code, "expired_idle");
      return true;
    });
    const { rows } = await f.db.query("SELECT idle_expires_at < now() AS dead FROM sessions WHERE id = $1", [session.id]);
    assert.equal((rows[0] as { dead: boolean }).dead, true);
  });

  test("an absolutely expired session says so", async () => {
    const { token, session } = await f.store.create({ userId: "user-7" });
    await f.db.query(
      "UPDATE sessions SET idle_expires_at = now() - interval '2 seconds', expires_at = now() - interval '1 second' WHERE id = $1",
      [session.id],
    );
    await assert.rejects(f.store.validate(token), (error: unknown) => {
      assert.ok(error instanceof SessionError);
      assert.equal(error.code, "expired_absolute");
      return true;
    });
  });

  test("revoke ends the session, is idempotent and records the reason", async () => {
    const { token, session } = await f.store.create({ userId: "user-8" });
    assert.equal(await f.store.revoke(token, "logout"), true);
    assert.equal(await f.store.revoke(token, "logout"), false);
    await assert.rejects(f.store.validate(token), (error: unknown) => {
      assert.ok(error instanceof SessionError);
      assert.equal(error.code, "revoked");
      return true;
    });
    const { rows } = await f.db.query("SELECT revoked_reason FROM sessions WHERE id = $1", [session.id]);
    assert.equal((rows[0] as { revoked_reason: string }).revoked_reason, "logout");
  });

  test("revokeAllForUser spares the session named in exceptSessionId", async () => {
    const a = await f.store.create({ userId: "user-9" });
    const b = await f.store.create({ userId: "user-9" });
    const c = await f.store.create({ userId: "user-9" });
    assert.equal(await f.store.revokeAllForUser("user-9", { exceptSessionId: a.session.id }), 2);
    assert.equal((await f.store.validate(a.token)).id, a.session.id);
    await assert.rejects(f.store.validate(b.token), /session has been revoked/i);
    await assert.rejects(f.store.validate(c.token), /session has been revoked/i);
    assert.equal(await f.store.countActiveForUser("user-9"), 1);
  });

  test("listForUser returns live sessions newest first and hides dead ones", async () => {
    const first = await f.store.create({ userId: "user-10" });
    const second = await f.store.create({ userId: "user-10" });
    await f.db.query("UPDATE sessions SET last_used_at = now() - interval '1 hour' WHERE id = $1", [first.session.id]);
    const dead = await f.store.create({ userId: "user-10" });
    await f.store.revoke(dead.token, "test");
    const list = await f.store.listForUser("user-10");
    assert.deepEqual(
      list.map((s) => s.id),
      [second.session.id, first.session.id],
    );
  });

  test("mergeData patches the document without replacing it", async () => {
    const { token, session } = await f.store.create({ userId: "user-11", data: { plan: "pro", seen: 1 } });
    const updated = await f.store.mergeData(token, { seen: 2, beta: true });
    assert.deepEqual(updated?.data, { plan: "pro", seen: 2, beta: true });
    await f.store.revoke(token, "test");
    assert.equal(await f.store.mergeData(token, { seen: 3 }), null);
    const { rows } = await f.db.query("SELECT data FROM sessions WHERE id = $1", [session.id]);
    assert.deepEqual((rows[0] as { data: Record<string, unknown> }).data, { plan: "pro", seen: 2, beta: true });
  });

  test("stats separates live, idle-expired, absolutely expired and revoked rows", async () => {
    const live = await f.store.create({ userId: "user-12" });
    const idle = await f.store.create({ userId: "user-12" });
    const absolute = await f.store.create({ userId: "user-12" });
    const revoked = await f.store.create({ userId: "user-12" });
    await f.db.query("UPDATE sessions SET idle_expires_at = now() - interval '1 second' WHERE id = $1", [idle.session.id]);
    await f.db.query(
      "UPDATE sessions SET idle_expires_at = now() - interval '2 seconds', expires_at = now() - interval '1 second' WHERE id = $1",
      [absolute.session.id],
    );
    await f.store.revoke(revoked.token, "test");
    const before = await f.store.stats();
    assert.equal(before.active >= 1, true);
    assert.equal(before.idleExpired >= 1, true);
    assert.equal(before.absoluteExpired >= 1, true);
    assert.equal(before.revoked >= 1, true);
    assert.ok(await f.store.validate(live.token));
  });

  test("sweep removes only rows past the retention window", async () => {
    const fresh = await f.store.create({ userId: "user-13" });
    const stale = await f.store.create({ userId: "user-13" });
    await f.db.query(
      "UPDATE sessions SET idle_expires_at = now() - interval '9 days', expires_at = now() - interval '9 days' WHERE id = $1",
      [stale.session.id],
    );
    const { deleted } = await f.store.sweep({ retentionSeconds: 7 * 86_400 });
    assert.ok(deleted >= 1);
    const { rows } = await f.db.query("SELECT id FROM sessions WHERE id = ANY($1::uuid[])", [[fresh.session.id, stale.session.id]]);
    assert.deepEqual(
      rows.map((r) => (r as { id: string }).id),
      [fresh.session.id],
    );
  });

  test("invalid arguments are refused before any SQL runs", async () => {
    await assert.rejects(f.store.create({ userId: "" }), /userId/);
    await assert.rejects(f.store.create({ userId: "u", ip: "not-an-ip" }), /IPv4 or IPv6/);
    await assert.rejects(f.store.create({ userId: "u", ttlSeconds: -1 }), /ttlSeconds/);
    await assert.rejects(f.store.create({ userId: "u", idleSeconds: 0 }), /idleSeconds/);
    await assert.rejects(f.store.validate("short"), /token/);
  });

  test("identifiers with quotes and unicode round-trip untouched", async () => {
    const userId = `o'brien-"><script>ü`;
    const { token } = await f.store.create({ userId, data: { note: `'; DROP TABLE sessions; --` } });
    const seen = await f.store.validate(token);
    assert.equal(seen.userId, userId);
    assert.equal(seen.data.note, "'; DROP TABLE sessions; --");
  });
});
