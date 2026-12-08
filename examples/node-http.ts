/**
 * A working HTTP server with no framework and no dependency beyond `pg`.
 *
 *   DATABASE_URL=postgres://localhost/app node --experimental-strip-types examples/node-http.ts
 *
 * Then:
 *
 *   curl -i -X POST localhost:8099/login -d '{"userId":"ada"}' -H 'content-type: application/json'
 *   curl -s localhost:8099/me -H 'cookie: sid=…'
 *
 * Every route below is the whole integration: mint a token, set a cookie, read
 * it back, rotate it, retire it. There is no session middleware to configure.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Client } from "pg";
import { SessionError, SessionStore, clearSessionCookie, readCookie, sessionCookie } from "../src/index.js";

const COOKIE = "sid";

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function send(response: ServerResponse, status: number, body: unknown, cookie?: string): void {
  const payload = JSON.stringify(body, null, 2);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    ...(cookie ? { "set-cookie": cookie } : {}),
  });
  response.end(payload);
}

function tokenOf(request: IncomingMessage): string | null {
  return readCookie(request.headers.cookie ?? null, COOKIE);
}

const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

const store = new SessionStore({ db: client, ttlSeconds: 60 * 60 * 24 * 14, idleSeconds: 60 * 60 });

const server = createServer((request, response) => {
  void (async () => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const token = tokenOf(request);
    const secure = { name: COOKIE, secure: process.env.NODE_ENV === "production" };

    try {
      if (request.method === "POST" && url.pathname === "/login") {
        const body = await readJson(request);
        const userId = typeof body.userId === "string" ? body.userId : "";
        const issued = await store.create({
          userId,
          data: { plan: "trial" },
          userAgent: request.headers["user-agent"] ?? null,
          ip: request.socket.remoteAddress?.replace("::ffff:", "") ?? null,
        });
        send(response, 201, { userId, sessionId: issued.session.id }, sessionCookie(COOKIE, issued.token, secure));
        return;
      }

      if (request.method === "GET" && url.pathname === "/me") {
        if (!token) return send(response, 401, { error: "no cookie" });
        const session = await store.validate(token);
        return send(response, 200, {
          userId: session.userId,
          data: session.data,
          lastUsedAt: session.lastUsedAt,
          idleUntil: session.idleExpiresAt,
        });
      }

      if (request.method === "POST" && url.pathname === "/rotate") {
        if (!token) return send(response, 401, { error: "no cookie" });
        const next = await store.rotate(token);
        return send(response, 200, { sessionId: next.session.id }, sessionCookie(COOKIE, next.token, secure));
      }

      if (request.method === "GET" && url.pathname === "/sessions") {
        if (!token) return send(response, 401, { error: "no cookie" });
        const current = await store.validate(token);
        const sessions = await store.listForUser(current.userId);
        return send(response, 200, sessions.map((s) => ({ id: s.id, lastUsedAt: s.lastUsedAt, ip: s.ip })));
      }

      if (request.method === "POST" && url.pathname === "/logout") {
        if (token) {
          const current = await store.validate(token).catch(() => null);
          if (current) await store.revokeAllForUser(current.userId, { exceptSessionId: current.id, reason: "logout_all" });
          await store.revoke(token, "logout");
        }
        return send(response, 200, { ok: true }, clearSessionCookie(COOKIE, secure));
      }

      send(response, 404, { error: "not found" });
    } catch (error) {
      if (error instanceof SessionError) return send(response, 401, { error: error.code, reason: error.reason });
      send(response, 500, { error: (error as Error).message });
    }
  })();
});

const port = Number(process.env.PORT ?? 8099);
server.listen(port, () => {
  process.stdout.write(`listening on http://localhost:${port}\n`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(async () => {
      await client.end();
      process.exit(0);
    });
  });
}
