// FAC-563: GET/PUT /api/settings. "Show costs" is off for everyone until they turn it on; a missing row means off.
import { beforeEach, describe, expect, test } from "bun:test";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";

let db: TestD1, env: Env, call: ReturnType<typeof client>;
let A: { userId: string; cookie: string }, B: { userId: string; cookie: string };

beforeEach(async () => {
  db = await TestD1.migrated();
  ({ env } = makeEnv(db));
  call = client(env);
  A = await testSession(env, "a@example.test");
  B = await testSession(env, "b@example.test");
});

const read = async (who: { cookie: string }) => {
  const res = await call("/api/settings", { cookie: who.cookie });
  expect(res.status).toBe(200);
  return (await res.json()) as { showCosts: boolean };
};
const write = (who: { cookie: string }, body: unknown) => call("/api/settings", { cookie: who.cookie, method: "PUT", body });

describe("Show costs", () => {
  test("is off for a new user", async () => {
    expect(await read(A)).toMatchObject({ showCosts: false });
  });

  test("is off for a user who only has a library_id row", async () => {
    db.sqlite.query("INSERT INTO user_settings(user_id,key,value,updated_at) VALUES(?,'library_id','lib-1','now')").run(A.userId);
    expect(await read(A)).toMatchObject({ showCosts: false });
  });

  test("a PUT is read back by a fresh GET, and turning it off again sticks", async () => {
    const on = await write(A, { showCosts: true });
    expect(on.status).toBe(200);
    expect((await on.json()) as { showCosts: boolean }).toMatchObject({ showCosts: true });
    expect(await read(A)).toMatchObject({ showCosts: true });
    expect((await write(A, { showCosts: false })).status).toBe(200);
    expect(await read(A)).toMatchObject({ showCosts: false });
  });

  test("a PUT leaves the user's other settings alone", async () => {
    db.sqlite.query("INSERT INTO user_settings(user_id,key,value,updated_at) VALUES(?,'library_id','lib-1','now')").run(A.userId);
    await write(A, { showCosts: true });
    expect(db.sqlite.query("SELECT value FROM user_settings WHERE user_id=? AND key='library_id'").get(A.userId)).toEqual({ value: "lib-1" });
  });

  test("users are isolated", async () => {
    await write(A, { showCosts: true });
    expect(await read(B)).toMatchObject({ showCosts: false });
  });

  test.each([[{}], [{ showCosts: "yes" }], [{ showCosts: 1 }], [{ showCosts: null }], [[]]])("rejects %j with a 400 and stores nothing", async (body) => {
    const res = await write(A, body);
    expect(res.status).toBe(400);
    expect(await read(A)).toMatchObject({ showCosts: false });
  });

  test("needs a signed-in user", async () => {
    expect((await call("/api/settings")).status).toBe(401);
    expect((await call("/api/settings", { method: "PUT", body: { showCosts: true } })).status).toBe(401);
  });
});
