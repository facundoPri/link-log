// FAC-629: DELETE /api/account, the signed-in user's own way to delete their account. What each table holds and the
// owner's script are in delete-account.test.ts; here are who may ask, what stops working, and that nothing stored
// late (work in flight, an R2 failure) survives.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { FAKE_SLACK_ENV, fakeSlack } from "../qa/video/fake-slack";
import { deleteRows } from "../worker/delete-account";
import { putLinkContent } from "../worker/delete-links";
import { consumeJevJobs } from "../worker/jev-queue";
import { dispatch } from "../worker/jobs";
import { sealToken } from "../worker/slack";
import { importChannel } from "../worker/slack-import";
import { TestD1 } from "./support/d1";
import { client, cookieOf, linkFrom, makeEnv, runCron, signUpVerified, type FakeR2, type SentEmail } from "./support/env";
import { createTestAuth, testApiKey, testSession } from "./support/auth.test-instance";

const HOUR_MS = 3_600_000;
type User = { userId: string; cookie: string };
let db: TestD1, env: Env, r2: FakeR2, outbox: SentEmail[], call: ReturnType<typeof client>;
let A: User, B: User;
let slackCalls: string[], slackAnswer: (() => Response) | undefined;
/** Workflow instances asked to stop, and what a stop does. */
let terminated: string[], onTerminate: (id: string) => void;
const realFetch = globalThis.fetch;

beforeEach(async () => {
  terminated = [];
  onTerminate = () => {};
  slackCalls = [];
  slackAnswer = undefined;
  const instances = { get: async (id: string) => ({ terminate: async () => (terminated.push(id), onTerminate(id)), status: async () => ({ status: "running" }) }) };
  db = await TestD1.migrated();
  ({ env, r2, outbox } = makeEnv(db, { ...FAKE_SLACK_ENV, JEV_PROVIDER: "fixture", ALLOW_FIXTURE_JEV: "1", PROCESS_LINK: instances, SLACK_IMPORT: instances }));
  call = client(env);
  A = await testSession(env, "a@example.test");
  B = await testSession(env, "b@example.test");
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    if (new URL(request.url).hostname !== "slack.com") throw new Error(`Unexpected request to ${request.url}`);
    slackCalls.push(new URL(request.url).pathname);
    return slackAnswer?.() ?? fakeSlack(request, { clientId: FAKE_SLACK_ENV.SLACK_CLIENT_ID, clientSecret: FAKE_SLACK_ENV.SLACK_CLIENT_SECRET, firstUse: async () => true });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const remove = (cookie: string | undefined, body: unknown = { email: "a@example.test" }, init: { origin?: string | null; headers?: Record<string, string> } = {}) =>
  call("/api/account", { method: "DELETE", cookie, body, ...init });
const exists = (userId: string) => !!db.sqlite.query('SELECT 1 FROM "user" WHERE id=?').get(userId);
const pending = () => (db.sqlite.query("SELECT user_id FROM account_deletions").all() as { user_id: string }[]).map((r) => r.user_id);
const keysOf = (userId: string) => [...r2.objects.keys()].filter((k) => k.startsWith(`users/${userId}/`));
const countersOf = (userId: string) => db.sqlite.query("SELECT key FROM app_rate_limits WHERE instr(key,?)>0").all(userId);
/** The deletion as if it had happened that long ago. */
const age = (ms: number) => db.sqlite.query("UPDATE account_deletions SET deleted_at=deleted_at-?").run(ms);

async function save(who: User, path: string) {
  const res = await call("/api/links", { cookie: who.cookie, body: { url: `https://example.com/${path}` } });
  expect(res.status).toBeLessThan(300);
  const { id } = (await res.json()) as { id: string };
  const job = db.sqlite.query("SELECT id,batch_id FROM jobs WHERE link_id=?").get(id) as { id: string; batch_id: string };
  return { id, job: job.id, batch: job.batch_id };
}
/** A link with stored content and nothing running. */
async function saveWithContent(who: User, path: string) {
  const link = await save(who, path);
  db.sqlite.query("UPDATE jobs SET status='done' WHERE id=?").run(link.job);
  expect((await call(`/api/links/${link.id}/content`, { method: "PUT", cookie: who.cookie, body: { markdown: path } })).status).toBe(200);
  return link;
}
async function connectSlack(who: User, team: string, slackUser: string) {
  const sealed = await sealToken({ secret: String(env.BETTER_AUTH_SECRET) }, `xoxb-fake-${team}`);
  db.sqlite
    .query("INSERT INTO slack_connections(team_id,slack_user_id,user_id,team_name,bot_token,bot_user_id,channels,created_at,installed_at) VALUES(?,?,?,?,?,'UBOT','[\"C0READ1\"]',?,?)")
    .run(team, slackUser, who.userId, `${team} Inc`, sealed, new Date().toISOString(), Date.now());
}

describe("who may delete an account", () => {
  const refused = async (res: Response, status: number) => {
    expect(res.status).toBe(status);
    expect([exists(A.userId), exists(B.userId)]).toEqual([true, true]);
    expect(pending()).toEqual([]);
  };

  test("only with the session's own email: a wrong one, another user's or none deletes nothing", async () => {
    await saveWithContent(A, "kept");
    for (const body of [{ email: "typo@example.test" }, { email: "b@example.test" }, { email: "" }, { email: null }, {}]) {
      const res = await remove(A.cookie, body);
      expect((await res.clone().json()) as object).toMatchObject({ code: "email-mismatch" });
      await refused(res, 400);
    }
    expect(keysOf(A.userId)).toHaveLength(1);
    expect((await call("/api/library", { cookie: A.cookie })).status).toBe(200);
  });

  test("the email is matched whatever its case and outer spaces", async () => {
    expect((await remove(A.cookie, { email: "  A@Example.Test " })).status).toBe(200);
    expect([exists(A.userId), exists(B.userId)]).toEqual([false, true]);
  });

  test("an account can't be named: a request that carries an id is refused, for anyone's id", async () => {
    for (const id of [B.userId, A.userId]) for (const key of ["userId", "user_id", "id"]) await refused(await remove(A.cookie, { email: "a@example.test", [key]: id }), 400);
    await refused(await call(`/api/account/${B.userId}`, { method: "DELETE", cookie: A.cookie, body: { email: "b@example.test" } }), 404);
  });

  test("without a session it is 401, and an API key is not a session", async () => {
    await refused(await remove(undefined), 401);
    const { key } = await testApiKey(env, A.userId);
    const headers = { authorization: `Bearer ${key}`, "x-api-key": key };
    await refused(await remove(undefined, undefined, { headers }), 401);
    await refused(await call("/api/v1/account", { method: "DELETE", body: { email: "a@example.test" }, headers }), 404);
  });

  test("another site can't send it, and Better Auth's own delete routes stay off", async () => {
    await refused(await remove(A.cookie, undefined, { origin: "https://evil.example" }), 403);
    await refused(await remove(A.cookie, undefined, { origin: null }), 403);
    await refused(await call("/api/auth/delete-user", { cookie: A.cookie, body: {} }), 404);
    await refused(await call("/api/auth/delete-user/callback?token=x", { cookie: A.cookie }), 404);
  });
});

test("a busy integration that spent the write quota doesn't block it; its own attempts are limited", async () => {
  const minute = Math.floor(Date.now() / 60_000) * 60;
  // Both windows, so the minute turning during the test changes nothing.
  for (const start of [minute, minute + 60]) db.sqlite.query("INSERT OR REPLACE INTO app_rate_limits(key,window_start,count) VALUES(?,?,120)").run(`writes:${A.userId}`, start);
  const answers: number[] = [];
  for (let i = 0; i < 21; i++) answers.push((await remove(A.cookie, { email: "typo@example.test" })).status);
  expect(answers[0]).toBe(400);
  expect(answers).toContain(429);
  expect(exists(A.userId)).toBe(true);
  db.sqlite.query("DELETE FROM app_rate_limits WHERE key=?").run(`account-delete:${A.userId}`);
  expect((await remove(A.cookie)).status).toBe(200);
  expect(countersOf(A.userId)).toEqual([]);
});

test("deleting a user looks up every row it cascades to by an index, never by scanning everyone's", () => {
  const all = (sql: string) => db.sqlite.query(sql).all() as Record<string, string & number>[];
  const scans = all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").flatMap(({ name }) => {
    const indexes = all(`PRAGMA index_list("${name}")`).filter((i) => !i.partial).map((i) => all(`PRAGMA index_info("${i.name}")`).map((c) => c.name));
    return [...Map.groupBy(all(`PRAGMA foreign_key_list("${name}")`), (f) => f.id).values()]
      .map((columns) => columns.map((c) => c.from))
      .filter((from) => !indexes.some((index) => from.every((column) => index.slice(0, from.length).includes(column))))
      .map((from) => `${name}(${from})`);
  });
  expect(scans).toEqual([]);
});

describe("what stops working", () => {
  test("every session and API key answers 401 on its next request, this browser's cookies and cache go, and B is as it was", async () => {
    await saveWithContent(A, "mine");
    await saveWithContent(B, "theirs");
    const ctx = await createTestAuth(env).$context;
    const other = (await ctx.test.login({ userId: A.userId })).cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const { key } = await testApiKey(env, A.userId);
    const keyB = await testApiKey(env, B.userId);
    const submit = (secret: string) => call("/api/v1/links", { body: { urls: ["https://example.com/by-key"] }, headers: { authorization: `Bearer ${secret}` } });
    const library = async () => ((await (await call("/api/library", { cookie: B.cookie })).json()) as { links: unknown[] }).links;
    const before = await library(), keysB = keysOf(B.userId);

    const res = await remove(A.cookie);
    expect(res.status).toBe(200);
    expect((await res.json()) as object).toEqual({ deleted: true, slackNotRemoved: [] });
    expect(res.headers.get("clear-site-data")).toBe('"cache"');
    expect(res.headers.getSetCookie().some((c) => /session_token=;/.test(c) && /max-age=0/i.test(c))).toBe(true);

    for (const cookie of [A.cookie, other]) {
      expect((await call("/api/library", { cookie })).status).toBe(401);
      // What the page hands to the extension comes through this read, so the extension is cut off with the session.
      expect((await call("/api/browser/catalog", { cookie })).status).toBe(401);
      expect((await remove(cookie)).status).toBe(401);
    }
    expect((await submit(key)).status).toBe(401);
    expect(keysOf(A.userId)).toEqual([]);
    expect(countersOf(A.userId)).toEqual([]);

    expect(await library()).toEqual(before);
    expect(keysOf(B.userId)).toEqual(keysB);
    expect((await submit(keyB.key)).status).toBeLessThan(300);
  });

  test("every per-user counter goes, saved-link lookups included", async () => {
    expect((await call("/api/links/lookup", { cookie: A.cookie, body: { urls: ["https://example.com/x"] } })).status).toBe(200);
    expect(countersOf(A.userId)).toContainEqual({ key: `lookups:${A.userId}` });
    await remove(A.cookie);
    expect(countersOf(A.userId)).toEqual([]);
  });

  test("the old password and links already emailed don't work, and signing up again starts an empty account", async () => {
    const email = "again@example.test", password = "correct horse battery";
    const cookie = await signUpVerified(call, outbox, email, password);
    const old = (db.sqlite.query('SELECT id FROM "user" WHERE email=?').get(email) as { id: string }).id;
    await saveWithContent({ userId: old, cookie }, "old");
    await call("/api/auth/sign-in/magic-link", { body: { email: "Again@Example.Test", callbackURL: "/" }, ip: "203.0.113.31" });
    await call("/api/auth/request-password-reset", { body: { email, redirectTo: "/reset-password" }, ip: "203.0.113.31" });
    await call("/api/auth/sign-in/magic-link", { body: { email: "b@example.test", callbackURL: "/" }, ip: "203.0.113.31" });
    const magic = linkFrom(outbox, email, "Sign in");
    expect(db.sqlite.query("SELECT count(*) n FROM verification").get()).toEqual({ n: 3 });

    expect((await remove(cookie, { email })).status).toBe(200);
    // Only B's own link is left.
    expect((db.sqlite.query("SELECT value FROM verification").all() as { value: string }[]).map((v) => JSON.parse(v.value).email)).toEqual(["b@example.test"]);
    expect((await call("/api/auth/sign-in/email", { body: { email, password }, ip: "203.0.113.32" })).status).toBe(401);
    expect(cookieOf(await call(magic.pathname + magic.search, { ip: "203.0.113.32" }))).toBe("");
    expect(db.sqlite.query('SELECT 1 FROM "user" WHERE email=?').get(email)).toBeNull();

    const fresh = await signUpVerified(call, outbox, email, password, "203.0.113.33");
    const now = (db.sqlite.query('SELECT id FROM "user" WHERE email=?').get(email) as { id: string }).id;
    expect(now).not.toBe(old);
    expect(((await (await call("/api/library", { cookie: fresh })).json()) as { links: unknown[] }).links).toEqual([]);
    // The sweep of the old account never reaches the new one.
    await saveWithContent({ userId: now, cookie: fresh }, "new");
    age(2 * HOUR_MS);
    await runCron(env);
    expect(keysOf(now)).toHaveLength(1);
  });

  test("a second request that raced the first is 401, not an error", async () => {
    const [a, b] = await Promise.all([remove(A.cookie), remove(A.cookie)]);
    expect([200, 401]).toContain(a.status);
    expect([200, 401]).toContain(b.status);
    expect([a.status, b.status]).toContain(200);
    expect(exists(A.userId)).toBe(false);
  });
});

describe("Slack", () => {
  test("Linklog is uninstalled where it was the last connection, kept where B uses it, and A's messages are dropped", async () => {
    await connectSlack(A, "T0SOLO", "U_A1");
    await connectSlack(A, "T0SHARED", "U_A2");
    await connectSlack(B, "T0SHARED", "U_B2");
    expect((await (await remove(A.cookie)).json()) as object).toEqual({ deleted: true, slackNotRemoved: [] });
    expect(slackCalls).toEqual(["/api/apps.uninstall"]);
    expect(db.sqlite.query("SELECT team_id,user_id FROM slack_connections").all()).toEqual([{ team_id: "T0SHARED", user_id: B.userId }]);
  });

  test("when Slack refuses, the account goes anyway and the answer names the workspace, never a token", async () => {
    await connectSlack(A, "T0LIMITED", "U_A1");
    slackAnswer = () => Response.json({ ok: false, error: "ratelimited" }, { status: 429 });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await (await remove(A.cookie)).json()) as object).toEqual({ deleted: true, slackNotRemoved: ["T0LIMITED Inc"] });
      const logged = warn.mock.calls.flat().join("\n");
      expect(logged).toContain("ratelimited");
      for (const secret of ["xoxb", "T0LIMITED Inc", "a@example.test"]) expect(logged).not.toContain(secret);
    } finally {
      warn.mockRestore();
    }
    expect(exists(A.userId)).toBe(false);
  });

  test("workspaces are asked at once, and one that fails in an unexpected way only leaves itself", async () => {
    for (const team of ["T0ONE", "T0TWO", "T0THREE"]) await connectSlack(A, team, `U_${team}`);
    db.sqlite.exec("CREATE TRIGGER refuse BEFORE DELETE ON slack_connections WHEN OLD.team_id='T0TWO' AND EXISTS (SELECT 1 FROM \"user\" WHERE id=OLD.user_id) BEGIN SELECT RAISE(ABORT, 'refused'); END");
    let asked = 0, atOnce = 0;
    const answer = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      atOnce = Math.max(atOnce, ++asked);
      await Bun.sleep(20);
      asked--;
      return answer(...args);
    }) as typeof fetch;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect((await (await remove(A.cookie)).json()) as object).toEqual({ deleted: true, slackNotRemoved: ["T0TWO Inc"] });
    } finally {
      warn.mockRestore();
    }
    expect(atOnce).toBe(3);
    expect(exists(A.userId)).toBe(false);
  });

  test("a server that lost its Slack credentials still deletes, and names only the workspaces left with the app", async () => {
    await connectSlack(A, "T0SOLO", "U_A1");
    await connectSlack(A, "T0SHARED", "U_A2");
    await connectSlack(B, "T0SHARED", "U_B2");
    env.SLACK_CLIENT_SECRET = undefined;
    expect((await (await remove(A.cookie)).json()) as object).toEqual({ deleted: true, slackNotRemoved: ["T0SOLO Inc"] });
    expect(slackCalls).toEqual([]);
    expect(exists(A.userId)).toBe(false);
  });
});

describe("work in flight", () => {
  test("running Workflows and Slack imports are stopped, B's are not, and queued messages do nothing", async () => {
    const running = await save(A, "running"), queued = await save(A, "queued"), other = await save(B, "other");
    db.sqlite.query("UPDATE jobs SET status='running' WHERE id IN (?,?)").run(running.job, other.job);
    await connectSlack(A, "T0SOLO", "U_A1");
    const now = new Date().toISOString();
    db.sqlite.query("INSERT INTO slack_imports(team_id,slack_user_id,channel_id,user_id,status,instance_id,started_at,updated_at) VALUES('T0SOLO','U_A1','C0READ1',?,'running','run-0',?,?)").run(A.userId, now, now);
    let rowsWhenStopped = true;
    onTerminate = () => void (rowsWhenStopped &&= exists(A.userId));
    await remove(A.cookie);
    expect(terminated.sort()).toEqual([running.job, "run-0"].sort());
    // The rows go first: if that fails nothing was stopped, and once they are gone no write of a job can land.
    expect(rowsWhenStopped).toBe(false);

    const acked: string[] = [];
    const batch = { queue: "linklog-jobs", messages: [running, queued].map(({ job }) => ({ body: { id: job }, ack: () => acked.push(job), retry: () => { throw new Error("retried"); } })) } as unknown as MessageBatch<{ id: string }>;
    await dispatch(batch, env);
    await consumeJevJobs(batch, env);
    expect(acked).toHaveLength(4);
    const step = { do: async (_: string, ...rest: unknown[]) => (rest.at(-1) as () => Promise<unknown>)(), sleep: async () => {} } as never;
    slackCalls = [];
    await importChannel(env, { teamId: "T0SOLO", slackUserId: "U_A1", channelId: "C0READ1", run: "run", generation: 0 }, step);
    expect(slackCalls).toEqual([]);
    expect(db.sqlite.query("SELECT status FROM jobs").all()).toEqual([{ status: "running" }]);
  });

  test("a job that starts while Slack answers is stopped too", async () => {
    const link = await save(A, "started-late");
    await connectSlack(A, "T0SOLO", "U_A1");
    slackAnswer = () => {
      db.sqlite.query("UPDATE jobs SET status='running' WHERE id=?").run(link.job);
      return Response.json({ ok: true });
    };
    await remove(A.cookie);
    expect(terminated).toEqual([link.job]);
  });

  test("a Workflow that can't be stopped doesn't block the deletion, and what it stores afterwards is removed", async () => {
    const link = await save(A, "late");
    db.sqlite.query("UPDATE jobs SET status='running' WHERE id=?").run(link.job);
    onTerminate = () => { throw new Error("engine down"); };
    expect((await remove(A.cookie)).status).toBe(200);
    await putLinkContent(env, link.id, `users/${A.userId}/links/${link.id}/${link.job}-1.md`, "late");
    expect(keysOf(A.userId)).toEqual([]);
  });

  test("an object stored after the first sweep by work cut short is swept by the cron, which then forgets the id", async () => {
    await saveWithContent(B, "theirs");
    await remove(A.cookie);
    expect(pending()).toEqual([A.userId]);
    // Stopped between storing and its own check, or a Browser capture stored after its request's rows went.
    const late = () => r2.objects.set(`users/${A.userId}/browser/req/late.md`, "late");
    late();
    db.sqlite.query("INSERT INTO app_rate_limits(key,window_start,count) VALUES(?,?,1)").run(`writes:${A.userId}`, Math.floor(Date.now() / 1000));
    expect(await runCron(env)).toBe(0);
    expect([keysOf(A.userId), countersOf(A.userId)]).toEqual([[], []]);
    // Still watched: something slower may land.
    expect(pending()).toEqual([A.userId]);
    late();
    age(HOUR_MS);
    await runCron(env);
    expect([keysOf(A.userId), pending()]).toEqual([[], []]);
    expect(keysOf(B.userId)).toHaveLength(1);
  });
});

describe("a failure part way", () => {
  test("R2 down: the account is gone and signed out, and the cron finishes the files without anyone asking", async () => {
    await saveWithContent(A, "mine");
    await saveWithContent(B, "theirs");
    const works = r2.delete.bind(r2);
    r2.delete = async () => { throw new Error(`delete: internal error for users/${A.userId}/`); };
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await remove(A.cookie)).status).toBe(200);
      // The log says what failed, never whose files.
      expect(error.mock.calls).toEqual([[JSON.stringify({ event: "account_sweep_deferred", detail: "Error: internal error" })]]);
      expect([exists(A.userId), (await call("/api/library", { cookie: A.cookie })).status]).toEqual([false, 401]);
      expect(keysOf(A.userId)).toHaveLength(1);
      // Past its hour and still failing: it stays on the list and the failure reaches the operators' alerts.
      age(2 * HOUR_MS);
      expect(await runCron(env)).toBe(1);
      expect(pending()).toEqual([A.userId]);
      expect(db.sqlite.query("SELECT 1 FROM alerts WHERE subject='cron/finishAccountDeletions'").get()).not.toBeNull();
    } finally {
      error.mockRestore();
    }
    r2.delete = works;
    expect(await runCron(env)).toBe(0);
    expect([keysOf(A.userId), pending(), keysOf(B.userId).length]).toEqual([[], [], 1]);
  });

  test("one account that keeps failing doesn't hold back the others", async () => {
    for (const who of [A, B]) await saveWithContent(who, "mine");
    const works = r2.delete.bind(r2);
    r2.delete = async () => { throw new Error("R2 unavailable"); };
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      await remove(A.cookie);
      await remove(B.cookie, { email: "b@example.test" });
      r2.delete = async (keys) => {
        if ([keys].flat().some((k) => k.includes(A.userId))) throw new Error("R2 unavailable");
        await works(keys);
      };
      await runCron(env);
    } finally {
      error.mockRestore();
    }
    expect([keysOf(A.userId).length, keysOf(B.userId).length]).toEqual([1, 0]);
  });

  test("D1 refusing the deletion leaves the account whole and signed in", async () => {
    const link = await save(A, "running");
    db.sqlite.query("UPDATE jobs SET status='running' WHERE id=?").run(link.job);
    db.sqlite.exec(`CREATE TRIGGER refuse BEFORE DELETE ON "user" BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await remove(A.cookie)).status).toBe(500);
    } finally {
      error.mockRestore();
    }
    expect([exists(A.userId), pending(), terminated]).toEqual([true, [], []]);
    expect((await call("/api/library", { cookie: A.cookie })).status).toBe(200);
  });

  test("the sweep never touches an id whose account exists", async () => {
    await saveWithContent(A, "mine");
    db.sqlite.query("INSERT INTO account_deletions(user_id,deleted_at) VALUES(?,0)").run(A.userId);
    await runCron(env);
    expect(keysOf(A.userId)).toHaveLength(1);
  });

  describe("an account restored by hand, still listed from its first deletion", () => {
    const deletedAt = (userId: string) => (db.sqlite.query("SELECT deleted_at FROM account_deletions WHERE user_id=?").get(userId) as { deleted_at: number } | null)?.deleted_at;
    const listed = (userId: string, at: number) => db.sqlite.query("INSERT INTO account_deletions(user_id,deleted_at) VALUES(?,?)").run(userId, at);
    const late = () => r2.objects.set(`users/${A.userId}/browser/req/late.md`, "late");

    test("can be deleted again, and its files are swept for a whole new hour", async () => {
      for (const who of [A, B]) await saveWithContent(who, "mine");
      listed(A.userId, 0);
      const start = Date.now();
      expect((await remove(A.cookie)).status).toBe(200);
      expect([exists(A.userId), keysOf(A.userId)]).toEqual([false, []]);
      expect(deletedAt(A.userId)).toBeGreaterThanOrEqual(start);

      late();
      await runCron(env);
      expect([keysOf(A.userId), pending()]).toEqual([[], [A.userId]]);
      late();
      age(HOUR_MS);
      await runCron(env);
      expect([keysOf(A.userId), pending()]).toEqual([[], []]);
      expect([exists(B.userId), keysOf(B.userId).length]).toEqual([true, 1]);
    });

    test("a sweep that read the old mark doesn't drop the one renewed meanwhile", async () => {
      for (const who of [A, B]) await saveWithContent(who, "mine");
      // The cron reads both marks, and A is deleted while it sweeps the other one.
      const other = "another-deleted-account";
      listed(other, 0);
      listed(A.userId, 1);
      const list = r2.list.bind(r2);
      let status = 0;
      r2.list = async (options) => {
        if (!status && options?.prefix === `users/${other}/`) {
          status = -1;
          status = (await remove(A.cookie)).status;
        }
        return list(options);
      };
      const start = Date.now();
      expect(await runCron(env)).toBe(0);
      expect(status).toBe(200);
      expect(pending()).toEqual([A.userId]);
      expect(deletedAt(A.userId)).toBeGreaterThanOrEqual(start);
      late();
      await runCron(env);
      expect([keysOf(A.userId), keysOf(B.userId).length]).toEqual([[], 1]);
    });

    test("deleting a user who doesn't exist lists nothing and renews nothing", async () => {
      const gone = "a-user-who-is-gone";
      await deleteRows(env.DB, { id: gone, email: "gone@example.test" });
      expect(pending()).toEqual([]);
      listed(gone, 5);
      await deleteRows(env.DB, { id: gone, email: "gone@example.test" });
      expect(deletedAt(gone)).toBe(5);
    });
  });
});
