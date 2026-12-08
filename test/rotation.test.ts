import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { SessionError } from "../src/errors.js";
import { fixture, type Fixture } from "./support.js";
import { skipReason } from "./support.js";

describe("rotation", { skip: skipReason() }, () => {
  let f: Fixture;
  before(async () => {
    f = await fixture();
  });
  after(async () => {
    await f.close();
  });

  test("rotate issues a new token, retires the old one and keeps the family", async () => {
    const created = await f.store.create({ userId: "rot-1", data: { theme: "dark" } });
    const next = await f.store.rotate(created.token);
    assert.notEqual(next.token, created.token);
    assert.equal(next.session.familyId, created.session.familyId);
    assert.equal(next.session.rotatedFrom, created.session.id);
    assert.deepEqual(next.session.data, { theme: "dark" });
    assert.equal((await f.store.validate(next.token)).id, next.session.id);
  });

  test("a token presented again inside the grace window is refused without a purge", async () => {
    const created = await f.store.create({ userId: "rot-2" });
    const next = await f.store.rotate(created.token);
    await assert.rejects(f.store.validate(created.token), (error: unknown) => {
      assert.ok(error instanceof SessionError);
      assert.equal(error.code, "rotated");
      return true;
    });
    assert.equal((await f.store.validate(next.token)).id, next.session.id);
  });

  test("a token presented after the grace window is replayed, so the family dies", async () => {
    const strict = await fixture({ reuseGraceSeconds: 0 });
    try {
      const created = await strict.store.create({ userId: "rot-3" });
      const next = await strict.store.rotate(created.token);
      await assert.rejects(strict.store.validate(created.token), (error: unknown) => {
        assert.ok(error instanceof SessionError);
        assert.equal(error.code, "reuse_detected");
        return true;
      });
      await assert.rejects(strict.store.validate(next.token), (error: unknown) => {
        assert.ok(error instanceof SessionError);
        assert.equal(error.code, "revoked");
        assert.equal(error.reason, "reuse_detected");
        return true;
      });
    } finally {
      await strict.close();
    }
  });

  test("rotation cannot extend the absolute expiry", async () => {
    const created = await f.store.create({ userId: "rot-4", ttlSeconds: 600, idleSeconds: 600 });
    await f.db.query(
      "UPDATE sessions SET idle_expires_at = now() + interval '5 seconds', expires_at = now() + interval '5 seconds' WHERE id = $1",
      [created.session.id],
    );
    const next = await f.store.rotate(created.token);
    assert.ok(next.session.expiresAt.getTime() < Date.now() + 10_000);
    assert.ok(next.session.idleExpiresAt.getTime() <= next.session.expiresAt.getTime());
  });

  test("concurrent rotations produce exactly one winner and no false replay", async () => {
    const created = await f.store.create({ userId: "rot-5" });
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => f.store.rotate(created.token)));
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(won.length, 1);
    assert.equal(lost.length, 7);
    for (const failure of lost) {
      assert.ok(failure.reason instanceof SessionError);
      assert.equal(failure.reason.code, "rotated");
    }
    const winner = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof f.store.rotate>>>).value;
    assert.equal((await f.store.validate(winner.token)).id, winner.session.id);
  });

  test("rotating a token that was never issued is not found", async () => {
    await assert.rejects(f.store.rotate("B".repeat(43)), (error: unknown) => {
      assert.ok(error instanceof SessionError);
      assert.equal(error.code, "not_found");
      return true;
    });
  });

  test("rotating a revoked token is refused", async () => {
    const created = await f.store.create({ userId: "rot-6" });
    await f.store.revoke(created.token, "logout");
    await assert.rejects(f.store.rotate(created.token), (error: unknown) => {
      assert.ok(error instanceof SessionError);
      assert.equal(error.code, "revoked");
      return true;
    });
  });
});
