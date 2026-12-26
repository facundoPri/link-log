// FAC-639: POST /api/feedback stores a report in the private inbox, and only an operator, on the operations web, reads it back.
import { beforeEach, describe, expect, test } from "bun:test";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testApiKey, testSession } from "./support/auth.test-instance";
import { OPERATOR, OPS_VARS, opsClient } from "./support/ops";

type Who = { userId: string; cookie: string };
let db: TestD1, call: ReturnType<typeof client>, ops: ReturnType<typeof opsClient>, ana: Who, ben: Who;

beforeEach(async () => {
  db = await TestD1.migrated();
  const { env } = makeEnv(db, OPS_VARS);
  call = client(env);
  ops = opsClient(env);
  ana = await testSession(env, "ana@example.test");
  ben = await testSession(env, "ben@example.test");
});

const report = (over: Record<string, unknown> = {}) => ({ id: crypto.randomUUID(), kind: "bug", message: "The list jumps to the top.", ...over });
const send = (who: Who, body: unknown) => call("/api/feedback", { cookie: who.cookie, body });
const inbox = async (query = "") => {
  const res = await ops(`/api/ops/feedback${query}`);
  expect(res.status).toBe(200);
  return (await res.json()) as { items: Record<string, any>[]; next: string | null };
};

describe("sending a report", () => {
  test("it reaches the operators' inbox as new, with what the user wrote", async () => {
    const body = report();
    const res = await send(ana, body);
    expect(res.status).toBe(201);
    expect((await res.json()) as unknown).toEqual({ id: body.id, issue: null });
    expect((await inbox()).items).toMatchObject([{ id: body.id, kind: "bug", message: "The list jumps to the top.", status: "new" }]);
  });

  test("two accounts sending the same id at once: one is stored, and the other is refused", async () => {
    const id = crypto.randomUUID();
    // Ana's report lands after Ben's request looked for the id and before it writes.
    db.sqlite.exec(`CREATE TRIGGER race AFTER INSERT ON app_rate_limits WHEN new.key LIKE 'feedback:%' BEGIN
      INSERT INTO feedback(id,user_id,kind,message,created_at,updated_at,issue_ref) VALUES('${id}','${ana.userId}','bug','From Ana','2026-12-24','2026-12-24','ref'); END`);
    expect((await send(ben, report({ id }))).status).toBe(409);
    expect((await inbox()).items).toMatchObject([{ id, message: "From Ana" }]);
  });

  test.each([
    ["nothing configured", { OPS_URL: undefined, OPS_ACCESS_TEAM_DOMAIN: undefined, OPS_ACCESS_AUD: undefined, OPERATOR_EMAILS: undefined, FEEDBACK_INBOX: undefined }],
    ["an operations web whose inbox nobody said is in use", { FEEDBACK_INBOX: undefined }],
    ["the inbox turned off", { FEEDBACK_INBOX: "0" }],
    ["the inbox on and no operator", { OPERATOR_EMAILS: " , " }],
    ["the inbox on and half an operations web", { OPS_ACCESS_AUD: undefined }],
    ["only what opened /admin before", { OPERATOR_EMAILS: undefined, ADMIN_EMAILS: OPERATOR }],
  ])("a server with %s takes no reports: nobody could read them", async (_, over) => {
    const without = client(makeEnv(db, { ...OPS_VARS, ...over }).env);
    expect((await without("/api/feedback", { cookie: ana.cookie })).status).toBe(404);
    expect((await without("/api/feedback", { cookie: ana.cookie, body: report() })).status).toBe(404);
    expect((await inbox()).items).toEqual([]);
    expect((await call("/api/feedback", { cookie: ana.cookie })).status).toBe(200);
  });

  test("turning the inbox off keeps the reports, and the operators still read them", async () => {
    await send(ana, report());
    const off = opsClient(makeEnv(db, { ...OPS_VARS, FEEDBACK_INBOX: undefined }).env);
    expect(((await (await off("/api/ops/feedback")).json()) as { items: unknown[] }).items).toHaveLength(1);
  });

  test("deleting the account takes its reports out of the inbox, and nobody else's", async () => {
    await send(ana, report({ message: "From Ana", canContact: true }));
    await send(ben, report({ message: "From Ben" }));
    expect((await call("/api/account", { method: "DELETE", cookie: ana.cookie, body: { email: "ana@example.test" } })).status).toBe(200);
    expect((await inbox()).items).toMatchObject([{ message: "From Ben" }]);
    expect(db.sqlite.query("SELECT count(*) n FROM feedback").get()).toEqual({ n: 1 });
  });

  test("sending the same report again, after an answer that got lost, stores it once", async () => {
    const body = report();
    expect((await send(ana, body)).status).toBe(201);
    const again = await send(ana, body);
    expect(again.status).toBe(200);
    expect((await again.json()) as unknown).toEqual({ id: body.id, issue: null });
    expect((await inbox()).items).toHaveLength(1);
    expect((await send(ben, body)).status).toBe(409);
    expect((await send(ana, { ...body, message: "Something else." })).status).toBe(409);
    expect((await inbox()).items).toMatchObject([{ message: "The list jumps to the top." }]);
  });

  test.each([
    ["no id", { id: undefined }],
    ["an id that is not a UUID", { id: "1" }],
    ["an unknown kind", { kind: "praise" }],
    ["no message", { message: undefined }],
    ["a blank message", { message: " \n " }],
    ["a message over 4,000 characters", { message: "a".repeat(4001) }],
    ["an array for a message", { message: ["text"] }],
  ])("refuses %s, and stores nothing", async (_, over) => {
    expect((await send(ana, report(over))).status).toBe(400);
    expect((await inbox()).items).toEqual([]);
  });

  test("the server keeps only the context it knows, and the email only if the user agreed to be contacted", async () => {
    const context = { screen: "browser", browser: "Chrome 140", width: 390, url: "https://private.example/x", title: "Secret title" };
    await send(ana, report({ context, canContact: true, email: "someone@else.test", status: "closed", adminNote: "x" }));
    await send(ben, report({ context: { screen: "somewhere", browser: "<b>".repeat(50), width: "wide" } }));
    const { items } = await inbox();
    const of = (who: string | null) => items.find((i) => i.email === who)!;
    expect(of("ana@example.test")).toMatchObject({ context: { screen: "browser", browser: "Chrome 140", width: 390 }, status: "new", note: "" });
    expect(of(null)).toMatchObject({ context: {} });
    const text = JSON.stringify(items);
    for (const secret of ["private.example", "Secret title", "someone@else.test", "ben@example.test", ben.userId, ana.userId]) expect(text).not.toContain(secret);
  });

  test("five reports an hour per user; a repeat does not count, and the sixth says when to try again", async () => {
    const first = report();
    await send(ana, first);
    await send(ana, first);
    for (let i = 0; i < 4; i++) expect((await send(ana, report())).status).toBe(201);
    const sixth = await send(ana, report());
    expect(sixth.status).toBe(429);
    expect(Number(sixth.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await sixth.json()) as unknown).toMatchObject({ code: "feedback" });
    expect((await send(ana, first)).status).toBe(200);
    expect((await send(ben, report())).status).toBe(201);
    expect((await inbox()).items).toHaveLength(6);
  });
});

const patch = (id: string, body: unknown) => ops(`/api/ops/feedback/${id}`, { method: "PATCH", body });
const sent = async (over: Record<string, unknown> = {}, who = ana) => {
  const body = report(over);
  expect((await send(who, body)).status).toBe(201);
  return body.id;
};

describe("who reaches it", () => {
  // Who opens the inbox is in tests/ops-access.test.ts.
  test("only a session sends: neither an API key nor another site does", async () => {
    const { key } = await testApiKey(makeEnv(db).env, ana.userId);
    const bearer = { headers: { authorization: `Bearer ${key}` } };
    expect((await call("/api/feedback", { body: report() })).status).toBe(401);
    expect((await call("/api/feedback", { body: report(), ...bearer })).status).toBe(401);
    expect((await call("/api/v1/feedback", { body: report(), ...bearer })).status).toBe(404);
    expect((await call("/api/feedback", { cookie: ana.cookie, body: report(), origin: "https://elsewhere.example" })).status).toBe(403);
    expect((await inbox()).items).toEqual([]);
  });
});

describe("the operators' inbox", () => {
  test("a status and a note stay on the report, and the status filters the list", async () => {
    const first = await sent({ message: "First" }), second = await sent({ message: "Second" });
    expect((await patch(first, { status: "planned", note: "  Same as the scroll bug.  " })).status).toBe(200);
    expect((await patch(first, { note: "Looked at it." })).status).toBe(200);
    expect((await inbox("?status=planned")).items).toMatchObject([{ id: first, status: "planned", note: "Looked at it." }]);
    expect((await inbox("?status=new")).items.map((i) => i.id)).toEqual([second]);
  });

  test("refuses an unknown status, a note over 2,000 characters and a report that does not exist", async () => {
    const id = await sent();
    expect((await ops("/api/ops/feedback?status=lost")).status).toBe(400);
    expect((await patch(id, { status: "lost" })).status).toBe(400);
    expect((await patch(id, { note: "a".repeat(2001) })).status).toBe(400);
    expect((await patch(crypto.randomUUID(), { status: "closed" })).status).toBe(404);
    expect((await inbox()).items).toMatchObject([{ status: "new", note: "" }]);
  });

  test("lists 30 at a time, newest first, and the cursor continues without skipping reports sent in the same instant", async () => {
    const insert = db.sqlite.query("INSERT INTO feedback(id,user_id,kind,message,created_at,updated_at,issue_ref) VALUES(?,?,'idea',?,?,'now','r')");
    for (let i = 0; i < 65; i++) insert.run(`id-${String(i).padStart(2, "0")}`, ana.userId, `Report ${i}`, i < 40 ? "2026-12-01T00:00:00.000Z" : "2026-12-02T00:00:00.000Z");
    const pages = [];
    for (let next: string | null = "", n = 0; next !== null && n < 9; n++) {
      const page = await inbox(next ? `?cursor=${encodeURIComponent(next)}` : "");
      pages.push(page.items.map((i) => i.message as string));
      next = page.next;
    }
    expect(pages.map((p) => p.length)).toEqual([30, 30, 5]);
    expect(pages.flat()).toEqual(Array.from({ length: 65 }, (_, i) => `Report ${64 - i}`));
    expect((await ops("/api/ops/feedback?cursor=nonsense")).status).toBe(400);
  });
});
