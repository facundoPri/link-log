// FAC-642: the private error feed. Real faults of the service show up grouped in /api/admin/alerts and are pushed
// while an admin watches, without anything from a user's library or account.
import { beforeEach, describe, expect, test } from "bun:test";
import type { Alert, AlertFeed } from "../src/types";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";

const ADMIN = "admin@example.test";
let db: TestD1;
let admin: { userId: string; cookie: string }, user: { userId: string; cookie: string };
let call: ReturnType<typeof client>;

beforeEach(async () => {
  db = await TestD1.migrated();
  const { env } = makeEnv(db, { ADMIN_EMAILS: ADMIN });
  admin = await testSession(env, ADMIN);
  user = await testSession(env, "user@example.test");
  call = client(env);
});

const feed = async () => (await (await call("/api/admin/alerts", { cookie: admin.cookie })).json()) as AlertFeed;
/** A user's read that fails inside the Worker: its table is gone for the duration of the request. */
const breakTags = async (path = "/api/library") => {
  db.sqlite.exec("ALTER TABLE lenses RENAME TO lenses_gone");
  try {
    return await call(path, { cookie: user.cookie });
  } finally {
    db.sqlite.exec("ALTER TABLE lenses_gone RENAME TO lenses");
  }
};

describe("request errors", () => {
  test("a request that fails unexpectedly opens one alert", async () => {
    expect((await feed()).alerts).toEqual([]);
    expect((await breakTags()).status).toBe(500);
    const { alerts } = await feed();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: "request", subject: "GET /api/library", status: "open", count: 1, episode: 1, resolution: null });
  });

  test("the same fault again adds to its alert, and another route opens its own", async () => {
    await breakTags();
    await breakTags();
    await breakTags("/api/library?again=1");
    db.sqlite.exec("ALTER TABLE user_settings RENAME TO settings_gone");
    await call("/api/settings", { cookie: user.cookie });
    db.sqlite.exec("ALTER TABLE settings_gone RENAME TO user_settings");
    expect((await feed()).alerts.map((a) => [a.subject, a.count]).sort()).toEqual([["GET /api/library", 3], ["GET /api/settings", 1]]);
  });

  test("an answer the user caused is not an alert", async () => {
    expect((await call("/api/links", { cookie: user.cookie, body: { url: "not a url" } })).status).toBe(400);
    expect((await call("/api/batches/missing", { cookie: user.cookie })).status).toBe(404);
    expect((await call("/api/library")).status).toBe(401);
    expect((await feed()).alerts).toEqual([]);
  });

  test("a fault that can't be recorded leaves the user's answer as it was", async () => {
    db.sqlite.exec("DROP TABLE alerts");
    expect((await breakTags()).status).toBe(500);
  });
});

describe("faults behind the answer", () => {
  test("a sign-in email that could not be sent, without its address or link", async () => {
    const { env } = makeEnv(db, { ADMIN_EMAILS: ADMIN, EMAIL: { send: async () => { throw new Error("rejected newcomer@example.test https://x.test/?token=abc"); } } });
    await client(env)("/api/auth/sign-up/email", { body: { email: "newcomer@example.test", password: "correct horse battery", name: "New" } });
    expect((await feed()).alerts).toMatchObject([{ kind: "background", subject: "auth_email/verify", cause: "Error" }]);
    expect(JSON.stringify(db.sqlite.query("SELECT * FROM alerts").all())).not.toMatch(/newcomer|token|x\.test/);
  });

  test("a session that could not be checked", async () => {
    db.sqlite.exec("ALTER TABLE session RENAME TO session_gone");
    expect((await call("/api/library", { cookie: user.cookie })).status).toBe(503);
    db.sqlite.exec("ALTER TABLE session_gone RENAME TO session");
    expect((await feed()).alerts).toMatchObject([{ kind: "background", subject: "auth/session_lookup" }]);
  });

  test("an error whose type is not a plain name is stored as unknown", async () => {
    const odd = Object.assign(new Error("x"), { name: "https://leak.test/?q=secret" });
    const { env } = makeEnv(db, { ADMIN_EMAILS: ADMIN, EMAIL: { send: async () => { throw odd; } } });
    await client(env)("/api/auth/sign-in/magic-link", { body: { email: ADMIN } });
    expect((await feed()).alerts).toMatchObject([{ subject: "auth_email/magic", cause: "unknown" }]);
  });
});

describe("resolving", () => {
  const resolve = (id: string, episode: number, cookie = admin.cookie) => call("/api/admin/alerts/resolve", { cookie, body: { id, episode } });

  test("an admin closes an alert, and the next occurrence opens it again as a new episode", async () => {
    await breakTags();
    await breakTags();
    const [open] = (await feed()).alerts;
    const answer = await resolve(open!.id, open!.episode);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ id: open!.id, status: "resolved", resolution: "admin", count: 2 });
    expect((await feed()).alerts[0]).toMatchObject({ status: "resolved", resolution: "admin" });

    await breakTags();
    const { alerts } = await feed();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ id: open!.id, status: "open", resolution: null, resolvedAt: null, episode: 2, count: 1, firstSeenAt: open!.firstSeenAt });
  });

  test("a stale screen can't close an episode it never showed", async () => {
    await breakTags();
    const [first] = (await feed()).alerts;
    await resolve(first!.id, 1);
    await breakTags();
    expect((await resolve(first!.id, 1)).status).toBe(409);
    expect((await feed()).alerts[0]).toMatchObject({ status: "open", episode: 2 });
  });

  test("an unknown alert is 404 and a malformed request 400", async () => {
    expect((await resolve("request:nope:Error", 1)).status).toBe(404);
    expect((await call("/api/admin/alerts/resolve", { cookie: admin.cookie, body: { id: 3 } })).status).toBe(400);
  });
});

describe("who sees the alerts", () => {
  const paths: [string, { method?: string; body?: unknown }][] = [
    ["/api/admin/alerts", {}],
    ["/api/admin/alerts/stream", {}],
    ["/api/admin/alerts/resolve", { body: { id: "request:GET /api/library:SQLiteError", episode: 1 } }],
  ];
  test.each(paths)("only an admin: %s", async (path, init) => {
    await breakTags();
    expect((await call(path, { ...init, cookie: user.cookie })).status).toBe(404);
    expect((await call(path, init)).status).toBe(401);
    expect((await feed()).alerts[0]).toMatchObject({ status: "open" });
  });
});

describe("live updates", () => {
  /** Opens the stream as the browser's EventSource does and reads it, event by event. */
  const watch = async (after: number | string, headers: Record<string, string> = {}) => {
    const response = await call(`/api/admin/alerts/stream?after=${after}`, { cookie: admin.cookie, headers });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    /** Every alert event received within `ms`, or as soon as there are `count`. */
    const take = async (count: number, ms = 3_000) => {
      const events: { id: string; alert: Alert }[] = [];
      const ends = Date.now() + ms;
      while (events.length < count) {
        const chunk = await Promise.race([reader.read(), Bun.sleep(Math.max(0, ends - Date.now())).then(() => null)]);
        if (!chunk || chunk.done) break;
        text += decoder.decode(chunk.value, { stream: true });
        const blocks = text.split("\n\n");
        text = blocks.pop()!;
        for (const block of blocks) {
          const field = (name: string) => block.split("\n").find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
          if (field("event") === "alert") events.push({ id: field("id")!, alert: JSON.parse(field("data")!) as Alert });
        }
      }
      return events;
    };
    return { response, take, close: () => reader.cancel() };
  };

  test("an alert that opens while an admin watches is pushed", async () => {
    const live = await watch((await feed()).cursor);
    expect(live.response.headers.get("content-type")).toContain("text/event-stream");
    expect(live.response.headers.get("cache-control")).toContain("no-store");
    const pushed = live.take(1);
    await breakTags();
    expect((await pushed).map((e) => e.alert)).toEqual((await feed()).alerts);
    await live.close();
  });

  test("a reader that comes back gets what it missed, once each, and nothing it already had", async () => {
    await breakTags();
    const { cursor, alerts } = await feed();
    // Missed while disconnected: the known alert twice more, resolved and back, and a new one.
    await breakTags();
    await call("/api/admin/alerts/resolve", { cookie: admin.cookie, body: { id: alerts[0]!.id, episode: 1 } });
    await breakTags();
    db.sqlite.exec("ALTER TABLE user_settings RENAME TO settings_gone");
    await call("/api/settings", { cookie: user.cookie });
    db.sqlite.exec("ALTER TABLE settings_gone RENAME TO user_settings");

    const live = await watch(cursor);
    const events = await live.take(3, 1_500);
    await live.close();
    expect(events.map((e) => [e.alert.subject, e.alert.episode, e.alert.count])).toEqual([["GET /api/library", 2, 1], ["GET /api/settings", 1, 1]]);

    // The browser reconnects with the last id it saw, which wins over the address it first opened.
    const again = await watch(cursor, { "last-event-id": events[0]!.id });
    expect((await again.take(2, 1_500)).map((e) => e.alert.subject)).toEqual(["GET /api/settings"]);
    await again.close();
  });

  test.each(["-1", "x", "1.5"])("a cursor that is not one is refused: %s", async (after) => {
    expect((await call(`/api/admin/alerts/stream?after=${after}`, { cookie: admin.cookie })).status).toBe(400);
  });
});
