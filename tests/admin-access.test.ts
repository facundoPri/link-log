// FAC-638: /api/admin/* opens only for a session whose verified email is in ADMIN_EMAILS. To everyone else it answers
// exactly like a route that does not exist, and without the secret nobody is an admin.
import { beforeEach, describe, expect, test } from "bun:test";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testApiKey, testSession } from "./support/auth.test-instance";

const ADMIN = "admin@example.test";
const USAGE = "/api/admin/usage?from=2026-12-01&to=2026-12-01";
let db: TestD1;
let admin: { userId: string; cookie: string }, user: { userId: string; cookie: string };

/** The Worker with this ADMIN_EMAILS secret (undefined: not set), over the same database and sessions. */
const withAdmins = (ADMIN_EMAILS: string | undefined) => client(makeEnv(db, { ADMIN_EMAILS }).env);

beforeEach(async () => {
  db = await TestD1.migrated();
  const { env } = makeEnv(db);
  admin = await testSession(env, ADMIN);
  user = await testSession(env, "user@example.test");
});

type Call = ReturnType<typeof client>;
/** An admin route refuses this request with the very answer a route that does not exist gives it. */
const refused = async (call: Call, init: Parameters<Call>[1] = {}) => {
  const [real, missing] = [await call(USAGE, init), await call("/api/no-such-route", init)];
  expect(real.status).toBe(missing.status);
  expect((await real.json()) as unknown).toEqual((await missing.json()) as unknown);
  return real.status;
};

describe("who reaches /api/admin", () => {
  test("a session whose verified email is listed", async () => {
    expect((await withAdmins(ADMIN)(USAGE, { cookie: admin.cookie })).status).toBe(200);
  });

  test("the list ignores case and spaces, and may name several emails", async () => {
    expect((await withAdmins(` other@example.test , ${ADMIN.toUpperCase()}\n`)(USAGE, { cookie: admin.cookie })).status).toBe(200);
  });

  test("nobody else: a signed-in user, an anonymous visitor and the admin's own API key", async () => {
    const call = withAdmins(ADMIN);
    const { key } = await testApiKey(makeEnv(db).env, admin.userId);
    expect(await refused(call, { cookie: user.cookie })).toBe(404);
    expect(await refused(call)).toBe(401);
    expect(await refused(call, { headers: { authorization: `Bearer ${key}` } })).toBe(401);
    expect(await refused(call, { headers: { "x-api-key": key } })).toBe(401);
    expect(await refused(call, { cookie: user.cookie, body: {} })).toBe(404);
    expect(await refused(call, { cookie: user.cookie, body: {}, origin: "https://elsewhere.example" })).toBe(403);
  });

  test.each([[undefined], [""], [" , "]])("nobody at all when ADMIN_EMAILS is %j", async (emails) => {
    expect(await refused(withAdmins(emails), { cookie: admin.cookie })).toBe(404);
  });

  test("a listed email matches whole, never as part of another", async () => {
    expect(await refused(withAdmins(`super-${ADMIN},${ADMIN}.example`), { cookie: admin.cookie })).toBe(404);
  });

  test("not a listed email that is not verified", async () => {
    db.sqlite.query('UPDATE user SET "emailVerified"=0 WHERE id=?').run(admin.userId);
    expect(await refused(withAdmins(ADMIN), { cookie: admin.cookie })).toBe(404);
  });

  test("a revoked session stops working on the next request", async () => {
    const call = withAdmins(ADMIN);
    expect((await call(USAGE, { cookie: admin.cookie })).status).toBe(200);
    db.sqlite.query('DELETE FROM session WHERE "userId"=?').run(admin.userId);
    expect(await refused(call, { cookie: admin.cookie })).toBe(401);
  });

  test("a session lookup that failed is a 503, not a refusal", async () => {
    db.sqlite.exec("ALTER TABLE session RENAME TO session_gone");
    expect((await withAdmins(ADMIN)(USAGE, { cookie: admin.cookie })).status).toBe(503);
  });

  test("answers are never stored by a cache", async () => {
    expect((await withAdmins(ADMIN)(USAGE, { cookie: admin.cookie })).headers.get("cache-control")).toBe("no-store");
  });
});

describe("GET /api/settings", () => {
  const settings = async (cookie: string) => (await withAdmins(ADMIN)("/api/settings", { cookie })).json() as Promise<unknown>;

  test("says who is an admin, so only they see the link to /admin", async () => {
    expect(await settings(admin.cookie)).toEqual({ admin: true });
    expect(await settings(user.cookie)).toEqual({ admin: false });
  });

  test("ignores a stored Show costs choice, from before costs were private", async () => {
    for (const { userId } of [admin, user]) db.sqlite.query("INSERT INTO user_settings(user_id,key,value,updated_at) VALUES(?,'show_costs','true','2026-12-01T00:00:00.000Z')").run(userId);
    expect(await settings(admin.cookie)).toEqual({ admin: true });
    expect(await settings(user.cookie)).toEqual({ admin: false });
  });
});

test.each([["an admin", () => admin], ["a user", () => user]] as const)("the routes that carried costs are gone, even for %s", async (_, who) => {
  const call = withAdmins(ADMIN), { cookie } = who();
  expect((await call("/api/usage", { cookie })).status).toBe(404);
  expect((await call("/api/settings", { cookie, method: "PUT", body: { showCosts: true } })).status).toBe(404);
});
