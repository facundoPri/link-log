// FAC-358: scripts/delete-account.ts removes one account and everything stored for it, and nothing else.
// A real user is built through the Worker's routes on the migrated schema (local D1 shim, FakeR2); what the
// routes don't write is inserted so that every table that can hold user data has a row before the deletion.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { symmetricEncrypt } from "better-auth/crypto";
import { lensFingerprint } from "@linklog/browser-protocol";
import { deleteAccount, finishCleanup, formatPlan, isClean, planDeletion, planFinish, type Target } from "../scripts/delete-account";
import { FAKE_SLACK_ENV, fakeSlack } from "../qa/video/fake-slack";
import { indexOwner } from "../worker/search-index";
import { TestD1 } from "./support/d1";
import { client, makeEnv, type FakeR2 } from "./support/env";
import { createTestAuth, testApiKey, testSession } from "./support/auth.test-instance";

type User = { userId: string; cookie: string };
let db: TestD1, env: Env, r2: FakeR2, call: ReturnType<typeof client>, target: Target;
let A: User, B: User;

// Tables with no user column and no foreign key path to `user`. A new table must either reach `user` through
// a foreign key (then it is covered below) or be listed here on purpose. The deletion handles `verification` (pending
// sign-in and reset links) and `app_rate_limits` by their own keys; `account_deletions` is its record of the random id
// whose files are still being swept, so it can't reference the user row, and `payment_cancellations` and
// `payment_deleted_refs` its lists of random ids whose subscriptions must not go on charging. The rest hold no user data.
const NOT_USER_DATA = ["_cf_KV", "d1_migrations", "rateLimit", "settings", "verification", "app_rate_limits", "alerts", "account_deletions", "payment_cancellations", "payment_deleted_refs"];

type Fk = { id: number; from: string; table: string; to: string };
const tables = () =>
  (db.sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
const fksOf = (table: string) => db.sqlite.query(`PRAGMA foreign_key_list("${table}")`).all() as Fk[];

/** SQL condition selecting the rows of `table` that belong to the user (bound as ?1), following foreign keys up to `user`. */
function ownedBy(table: string): string | null {
  if (table === "user") return `"user".id=?1`;
  // A composite foreign key (slack_imports to slack_connections) lists one row per column, under one id.
  const keys = Map.groupBy(fksOf(table), (fk) => fk.id);
  const parts = [...keys.values()].flatMap((cols) => {
    const fk = cols[0]!;
    if (fk.table === "user") return [`"${table}"."${fk.from}"=?1`];
    const parent = ownedBy(fk.table);
    const list = (names: string[], of = "") => `(${names.map((n) => `${of}"${n}"`).join(",")})`;
    return parent ? [`${list(cols.map((c) => c.from), `"${table}".`)} IN (SELECT ${cols.map((c) => `"${c.to}"`).join(",")} FROM "${fk.table}" WHERE ${parent})`] : [];
  });
  return parts.length ? parts.join(" OR ") : null;
}
const ownedTables = () => tables().filter((t) => ownedBy(t));

const rowsOf = (table: string, userId: string) => db.sqlite.query(`SELECT * FROM "${table}" WHERE ${ownedBy(table)} ORDER BY rowid`).all(userId);
const rowidsOf = (table: string, userId: string) => (db.sqlite.query(`SELECT rowid FROM "${table}" WHERE ${ownedBy(table)}`).all(userId) as { rowid: number }[]).map((r) => r.rowid);
const survivors = (table: string, rowids: number[]) => rowids.filter((id) => db.sqlite.query(`SELECT 1 FROM "${table}" WHERE rowid=?`).get(id));
const everythingOf = (userId: string) => Object.fromEntries(ownedTables().map((t) => [t, rowsOf(t, userId)]));
const dumpAll = () => Object.fromEntries(tables().map((t) => [t, db.sqlite.query(`SELECT * FROM "${t}" ORDER BY rowid`).all()]));
const keysUnder = (prefix: string) => [...r2.objects.keys()].filter((k) => k.startsWith(prefix));


/** A user with every kind of data the product writes. */
async function seed(who: User, tag: string) {
  const send = async (path: string, body: unknown = {}, method = "POST") => {
    const res = await call(path, { cookie: who.cookie, body, method });
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
    return (await res.json()) as any;
  };
  const link = await send("/api/links", { url: `https://example.com/${tag}`, tags: [tag] });
  db.sqlite.query("UPDATE jobs SET status='done' WHERE link_id=?").run(link.id);
  await send(`/api/links/${link.id}/content`, { markdown: "First draft" }, "PUT");
  await send(`/api/links/${link.id}/content`, { markdown: `# ${tag}` }, "PUT");
  await indexOwner(env, who.userId, "both");
  await send("/api/lenses", { name: `Lens ${tag}`, type: "noul", question: "Relevant?", scope: "browser" });
  const library = (await (await call("/api/library", { cookie: who.cookie })).json()) as any;
  const lensId = library.lenses[0].id as string;
  const tagId = library.tags[0].id as string;
  const batchId = library.batches[0].id as string;
  const catalog = (await (await call("/api/browser/catalog", { cookie: who.cookie })).json()) as { libraryId: string };
  const fingerprint = lensFingerprint(library.lenses[0]);
  await send("/api/browser/evaluations", {
    requestId: `req-${tag}`,
    libraryId: catalog.libraryId,
    sessionId: "s",
    kind: "lens",
    lens: { id: lensId, fingerprint },
    targets: ["t1", "t2"].map((k) => ({
      targetKey: k,
      url: `https://x.dev/${tag}/${k}`,
      title: k,
      capture: { source: "dom", capturedAt: new Date().toISOString(), completeness: "complete", reasons: [], facts: [], markdown: `page ${k}` },
    })),
  });
  await send("/api/browser/groups", { id: `group-${tag}`, name: "Work", color: "blue" });
  await testApiKey(env, who.userId, `key ${tag}`);
  await testApiKey(env, who.userId, `second key ${tag}`);
  const ctx = await createTestAuth(env).$context;
  await ctx.test.login({ userId: who.userId });

  const jobId = (db.sqlite.query("SELECT id FROM jobs WHERE link_id=?").get(link.id) as { id: string }).id;
  const now = new Date().toISOString();
  db.sqlite.query("INSERT INTO account(id,accountId,providerId,userId,createdAt,updatedAt) VALUES(?,?,?,?,?,?)").run(`acc-${tag}`, who.userId, "credential", who.userId, now, now);
  db.sqlite.query("INSERT INTO usage_events(id,user_id,batch_id,job_id,link_id,provider,service,model,operation,status,created_at) VALUES(?,?,?,?,?,'p','s','m','o','ok',?)").run(`use-${tag}`, who.userId, batchId, jobId, link.id, now);
  db.sqlite.query("INSERT INTO media_items(link_id,media_key,position,kind,url,updated_at) VALUES(?,?,0,'image','https://example.com/i.png',?)").run(link.id, `media-${tag}`, now);
  db.sqlite.query("INSERT INTO hidden_related_links(link_id,url,hidden_at) VALUES(?,'https://example.com/hidden',?)").run(link.id, now);
  db.sqlite.query("INSERT INTO tag_evaluations(link_id,tag_id,probability,threshold,tag_version,description,content_version,model,evaluated_at,batch_id) VALUES(?,?,0.9,0.5,1,'d',1,'m',?,?)").run(link.id, tagId, now, batchId);
  db.sqlite.query("INSERT INTO lens_results(link_id,lens_id,answer,lens_version,content_version,model,evaluated_at,batch_id) VALUES(?,?,'{}',1,1,'m',?,?)").run(link.id, lensId, now, batchId);
  db.sqlite.query("INSERT INTO provider_leases(job_id,expires_at,pool) VALUES(?,?,'p')").run(jobId, Date.now() + 60_000);
  db.sqlite.query("INSERT INTO provider_waiters(job_id,user_id,pool,arrival) VALUES(?,?,'p',1)").run(jobId, who.userId);
  db.sqlite.query("INSERT INTO provider_turns(user_id,pool,turn) VALUES(?,'p',1)").run(who.userId);
  db.sqlite.query("INSERT INTO slack_connections(team_id,slack_user_id,user_id,team_name,bot_token,bot_user_id,created_at,installed_at) VALUES('T0ACME',?,?,'Acme','sealed','UBOT',?,?)").run(`U_${tag}`, who.userId, now, Date.now());
  db.sqlite.query("INSERT INTO slack_imports(team_id,slack_user_id,channel_id,user_id,status,instance_id,started_at,updated_at) VALUES('T0ACME',?,'C0READ1',?,'running','run-0',?,?)").run(`U_${tag}`, who.userId, now, now);
  db.sqlite.query("INSERT INTO app_rate_limits(key,window_start,count) VALUES(?,?,1)").run(`slack-install:${who.userId}`, Math.floor(Date.now() / 1000 / 3600) * 3600);
  db.sqlite.query("INSERT INTO feedback(id,user_id,kind,message,created_at,updated_at,issue_ref) VALUES(?,?,'bug','It jumps',?,?,'ref')").run(`report-${tag}`, who.userId, now, now);
  for (const key of ["feedback", "feedback-issues"]) db.sqlite.query("INSERT INTO app_rate_limits(key,window_start,count) VALUES(?,?,1)").run(`${key}:${who.userId}`, Math.floor(Date.now() / 1000 / 86_400) * 86_400);
  db.sqlite.query("INSERT INTO user_plans(user_id,plan,started_at) VALUES(?,'plus',?)").run(who.userId, Date.now());
  db.sqlite.query("INSERT INTO payment_accounts(user_id,ref) VALUES(?,?)").run(who.userId, `ref-${tag}`);
  db.sqlite.query("INSERT INTO payment_subscriptions(id,user_id,plan,plan_at,status,status_at) VALUES(?,?,'plus',1,'active',1)").run(`sub_${tag}`, who.userId);
  db.sqlite.query("INSERT INTO payment_checkouts(user_id,checkout_id,url,plan,status,status_at) VALUES(?,?,'https://x','plus','pending',1)").run(who.userId, `ch_${tag}`);
  db.sqlite.query("INSERT INTO payment_periods(subscription_id,starts_at,ends_at) VALUES(?,1,2)").run(`sub_${tag}`);
  db.sqlite.query("INSERT INTO payment_charges(id,user_id,subscription_id,starts_at,ends_at) VALUES(?,?,?,1,2)").run(`tran_${tag}`, who.userId, `sub_${tag}`);
  db.sqlite.query("INSERT INTO payment_failures(subscription_id,at,plan,every) VALUES(?,2,'plus','month')").run(`sub_${tag}`);
  db.sqlite.query("INSERT INTO payment_events(id,user_id,subscription_id,type,created_at) VALUES(?,?,?,'subscription.paid',?)").run(`evt_${tag}`, who.userId, `sub_${tag}`, Date.now());
  return { linkId: link.id as string };
}

beforeEach(async () => {
  db = await TestD1.migrated();
  ({ env, r2 } = makeEnv(db, { JEV_PROVIDER: "fixture", ALLOW_FIXTURE_JEV: "1" }));
  call = client(env);
  target = { db: db.d1, bucket: r2 as unknown as R2Bucket, slack: { clientId: FAKE_SLACK_ENV.SLACK_CLIENT_ID, clientSecret: FAKE_SLACK_ENV.SLACK_CLIENT_SECRET, secret: env.BETTER_AUTH_SECRET! } };
  A = await testSession(env, "a@example.test");
  B = await testSession(env, "b@example.test");
  uninstalled = [];
  slackOverride = undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    if (new URL(request.url).hostname !== "slack.com") return realFetch(input as RequestInfo, init);
    uninstalled.push(request.headers.get("authorization") ?? "");
    return slackOverride?.() ?? fakeSlack(request, { clientId: FAKE_SLACK_ENV.SLACK_CLIENT_ID, clientSecret: FAKE_SLACK_ENV.SLACK_CLIENT_SECRET, firstUse: async () => true });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const realFetch = globalThis.fetch;
/** The bot token of every slack.com call the script made (only apps.uninstall), and an optional answer to them. */
let uninstalled: string[] = [];
let slackOverride: (() => Response | undefined) | undefined;

const run = async (email: string) => {
  const plan = await planDeletion(target, email);
  if (!plan) throw new Error("no account");
  return deleteAccount(target, plan);
};

describe("which tables hold user data", () => {
  test("every table is covered through the schema or listed as holding none, and no user column hides outside a foreign key", () => {
    const owned = ownedTables();
    expect(owned).toContain("browser_targets");
    expect(owned).toContain("provider_leases");
    expect(tables().filter((t) => !owned.includes(t)).sort()).toEqual(NOT_USER_DATA.filter((t) => tables().includes(t)).sort());
    for (const table of tables()) {
      const columns = (db.sqlite.query(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((c) => c.name);
      const userColumns = columns.filter((c) => /^(user|reference|owner)_?id$/i.test(c));
      const viaFk = new Set(fksOf(table).map((f) => f.from));
      for (const column of userColumns) if (table !== "user" && table !== "account_deletions" && !viaFk.has(column)) throw new Error(`${table}.${column} looks like a user column without a foreign key to user`);
    }
  });
});

describe("deleting an account", () => {
  test("leaves no row, counter or R2 key of the user, an empty foreign_key_check, and the second user untouched", async () => {
    await seed(A, "alpha");
    await seed(B, "beta");
    for (const table of ownedTables()) expect({ table, rows: rowsOf(table, A.userId).length > 0 }).toEqual({ table, rows: true });
    expect(keysUnder(`users/${A.userId}/`).length).toBeGreaterThan(2);
    db.sqlite.query("INSERT INTO app_rate_limits(key,window_start,count) VALUES(?,0,3)").run(`youtube-transcripts:${A.userId}`);
    expect(db.sqlite.query("SELECT key FROM app_rate_limits WHERE key IN (?,?,?) ORDER BY key").all(`links:${A.userId}`, `writes:${A.userId}`, `youtube-transcripts:${A.userId}`)).toHaveLength(3);
    const rowidsA = Object.fromEntries(ownedTables().map((t) => [t, rowidsOf(t, A.userId)]));
    const keptB = everythingOf(B.userId);
    const keptKeys = keysUnder(`users/${B.userId}/`);
    const keptCounters = db.sqlite.query("SELECT * FROM app_rate_limits WHERE key LIKE '%' || ? ORDER BY key").all(B.userId);
    const unrelated = db.sqlite.query("SELECT * FROM app_rate_limits WHERE key NOT LIKE '%' || ? ORDER BY key").all(A.userId);

    const plan = (await planDeletion(target, "a@example.test"))!;
    expect(plan).toMatchObject({ userId: A.userId, email: "a@example.test", counters: [`feedback-issues:${A.userId}`, `feedback:${A.userId}`, `links:${A.userId}`, `slack-install:${A.userId}`, `writes:${A.userId}`, `youtube-transcripts:${A.userId}`] });
    expect(plan.rows).toMatchObject({ links: 1, tags: 1, lenses: 1, api_keys: 2, browser_requests: 1, browser_targets: 2, browser_groups: 1 });
    expect(plan.rows.sessions).toBeGreaterThanOrEqual(2);
    expect(plan.r2Objects).toBe(keysUnder(`users/${A.userId}/`).length);
    expect(await planDeletion(target, "a@example.test")).toEqual(plan);

    const left = await deleteAccount(target, plan);
    expect(left).toEqual({ userRow: false, counters: [], r2Keys: [], foreignKeyViolations: 0 });
    expect(isClean(left)).toBe(true);

    for (const table of ownedTables()) expect({ table, rows: rowsOf(table, A.userId) }).toEqual({ table, rows: [] });
    for (const table of ownedTables()) expect({ table, survivors: survivors(table, rowidsA[table]!) }).toEqual({ table, survivors: [] });
    expect(db.sqlite.query("SELECT * FROM \"user\" WHERE email='a@example.test'").all()).toEqual([]);
    expect(db.sqlite.query("SELECT * FROM app_rate_limits WHERE key LIKE '%' || ?").all(A.userId)).toEqual([]);
    expect(keysUnder(`users/${A.userId}/`)).toEqual([]);
    expect(db.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);

    expect(everythingOf(B.userId)).toEqual(keptB);
    expect(keysUnder(`users/${B.userId}/`)).toEqual(keptKeys);
    expect(db.sqlite.query("SELECT * FROM app_rate_limits WHERE key LIKE '%' || ? ORDER BY key").all(B.userId)).toEqual(keptCounters);
    expect(db.sqlite.query("SELECT * FROM app_rate_limits WHERE key NOT LIKE '%' || ? ORDER BY key").all(A.userId)).toEqual(unrelated);
    for (const table of ownedTables()) expect({ table, rows: rowsOf(table, B.userId).length > 0 }).toEqual({ table, rows: true });
  });

  test("the account is found by its email whatever the case", async () => {
    expect((await planDeletion(target, "  A@Example.TEST "))?.userId).toBe(A.userId);
  });

  test("an unknown email, and a second run for the same one, find nothing and change nothing", async () => {
    await seed(A, "alpha");
    await seed(B, "beta");
    const before = dumpAll();
    const objects = new Map(r2.objects);
    expect(await planDeletion(target, "nobody@example.test")).toBeNull();
    expect({ tables: dumpAll(), objects: r2.objects }).toEqual({ tables: before, objects });

    await run("a@example.test");
    const afterFirst = dumpAll();
    const objectsAfterFirst = new Map(r2.objects);
    expect(await planDeletion(target, "a@example.test")).toBeNull();
    expect({ tables: dumpAll(), objects: r2.objects }).toEqual({ tables: afterFirst, objects: objectsAfterFirst });
  });

  test("without step 1 a Browser evaluation blocks the user row (why the targets go first)", async () => {
    await seed(A, "alpha");
    expect(() => db.sqlite.query('DELETE FROM "user" WHERE id=?').run(A.userId)).toThrow(/FOREIGN KEY constraint failed/);
  });

  test("an R2 failure after the row is gone names the user id and what is left, and a rerun cannot find the account", async () => {
    await seed(A, "alpha");
    const failing = { ...target, bucket: { list: r2.list.bind(r2), delete: async () => { throw new Error("R2 unavailable"); } } as unknown as R2Bucket };
    const plan = (await planDeletion(failing, "a@example.test"))!;
    await expect(deleteAccount(failing, plan)).rejects.toThrow(new RegExp(`${A.userId}.*deleting the R2 objects failed.*R2 unavailable.*--user-id ${A.userId}`));
    expect(db.sqlite.query('SELECT 1 FROM "user" WHERE id=?').get(A.userId)).toBeNull();
    expect(keysUnder(`users/${A.userId}/`).length).toBeGreaterThan(0);
    expect(await planDeletion(target, "a@example.test")).toBeNull();
  });

  test("--user-id finishes steps 3 and 4 after a stopped run, touches only that id, and refuses a live account", async () => {
    await seed(A, "alpha");
    await seed(B, "beta");
    await expect(planFinish(target, A.userId)).rejects.toThrow(/still exists/);
    const failing = { ...target, bucket: { list: r2.list.bind(r2), delete: async () => { throw new Error("R2 unavailable"); } } as unknown as R2Bucket };
    await deleteAccount(failing, (await planDeletion(failing, "a@example.test"))!).catch(() => {});
    const keptB = { keys: keysUnder(`users/${B.userId}/`), counters: db.sqlite.query("SELECT * FROM app_rate_limits WHERE key LIKE '%' || ? ORDER BY key").all(B.userId) };

    const plan = (await planFinish(target, A.userId))!;
    expect(plan).toMatchObject({ userId: A.userId, rows: {}, counters: [] });
    expect(plan.r2Objects).toBeGreaterThan(0);
    expect(isClean(await finishCleanup(target, plan))).toBe(true);
    expect(keysUnder(`users/${A.userId}/`)).toEqual([]);
    expect({ keys: keysUnder(`users/${B.userId}/`), counters: db.sqlite.query("SELECT * FROM app_rate_limits WHERE key LIKE '%' || ? ORDER BY key").all(B.userId) }).toEqual(keptB);
    expect(await planFinish(target, A.userId)).toBeNull();
    await expect(planFinish(target, "short")).rejects.toThrow(/does not look like an id/);
  });

  test("the cron keeps watching the id, and emailed sign-in and reset links go with the account", async () => {
    const pendingLink = db.sqlite.query("INSERT INTO verification(id,identifier,value,expiresAt,createdAt,updatedAt) VALUES(?,?,?,'2099-01-01','t','t')");
    pendingLink.run("v1", "magic-link:1", JSON.stringify({ type: "magic-link", email: "A@example.test" }));
    pendingLink.run("v2", "reset-password:2", A.userId);
    pendingLink.run("v3", "magic-link:3", JSON.stringify({ type: "magic-link", email: "b@example.test" }));
    await run("a@example.test");
    expect(db.sqlite.query("SELECT user_id FROM account_deletions").all()).toEqual([{ user_id: A.userId }]);
    expect(db.sqlite.query("SELECT id FROM verification").all()).toEqual([{ id: "v3" }]);
  });

  test("against a database without migration 0039 the plan fails, before Slack or anything else is touched", async () => {
    await seed(A, "alpha");
    db.sqlite.exec("DROP TABLE account_deletions");
    const before = dumpAll();
    await expect(run("a@example.test")).rejects.toThrow(/account_deletions/);
    expect(dumpAll()).toEqual(before);
    expect(uninstalled).toEqual([]);
  });

  test("a foreign-key violation that was there before is shown in the plan, not blamed on the deletion", async () => {
    db.sqlite.exec("PRAGMA foreign_keys=OFF");
    db.sqlite.query("INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES('orphan','t','tok','t','t','nobody')").run();
    db.sqlite.exec("PRAGMA foreign_keys=ON");
    const plan = (await planDeletion(target, "a@example.test"))!;
    expect(plan.foreignKeyViolations).toBe(1);
    expect(formatPlan(plan)).toMatch(/WARNING.*1 foreign-key violation/);
  });

  test("a user id that could widen the R2 prefix is refused before anything is deleted", async () => {
    db.sqlite.exec("PRAGMA foreign_keys=OFF");
    db.sqlite.query('UPDATE "user" SET id=? WHERE id=?').run("x/", A.userId);
    r2.objects.set("users/x/anything", "1");
    const before = dumpAll();
    await expect(planDeletion(target, "a@example.test")).rejects.toThrow(/does not look like an id/);
    expect(dumpAll()).toEqual(before);
    expect(r2.objects.has("users/x/anything")).toBe(true);
  });

  test("an account with more objects than one R2 page is emptied", async () => {
    await seed(A, "alpha");
    for (let i = 0; i < 25; i++) r2.objects.set(`users/${A.userId}/many/${i}.md`, "x");
    r2.list = (async ({ prefix = "", cursor }: { prefix?: string; cursor?: string } = {}) => {
      const all = [...r2.objects.keys()].filter((k) => k.startsWith(prefix));
      const start = cursor ? Number(cursor) : 0;
      const page = all.slice(start, start + 10).map((key) => ({ key }));
      return start + 10 < all.length ? { objects: page, truncated: true, cursor: String(start + 10) } : { objects: page, truncated: false };
    }) as typeof r2.list;
    const plan = (await planDeletion(target, "a@example.test"))!;
    expect(plan.r2Objects).toBeGreaterThan(25);
    expect(isClean(await deleteAccount(target, plan))).toBe(true);
  });
});

describe("Slack connections of a deleted account", () => {
  /** A connection with a real sealed bot token, as the Worker's callback stores it. */
  async function link(team: string, slackUser: string, who: User) {
    const sealed = await symmetricEncrypt({ key: env.BETTER_AUTH_SECRET!, data: `xoxb-fake-${team}` });
    db.sqlite
      .query("INSERT INTO slack_connections(team_id,slack_user_id,user_id,team_name,bot_token,bot_user_id,created_at,installed_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(team, slackUser, who.userId, `${team} Inc`, sealed, `UBOT${team}`, new Date().toISOString(), Date.now());
  }
  const teams = () => (db.sqlite.query("SELECT team_id || '/' || slack_user_id k FROM slack_connections ORDER BY k").all() as { k: string }[]).map((r) => r.k);

  test("the plan names the workspaces Linklog will be uninstalled from: those where the account has the last connection", async () => {
    await link("T0SOLO", "U_A1", A);
    await link("T0SHARED", "U_A2", A);
    await link("T0SHARED", "U_B2", B);
    const plan = (await planDeletion(target, "a@example.test"))!;
    expect(plan.rows.slack_connections).toBe(2);
    expect(plan.slackUninstalls).toEqual(["T0SOLO Inc"]);
    expect(formatPlan(plan)).toMatch(/Slack.*T0SOLO Inc/);
  });

  test("uninstalls the app from those workspaces before deleting the account, and leaves shared ones installed", async () => {
    await link("T0SOLO", "U_A1", A);
    await link("T0SHARED", "U_A2", A);
    await link("T0SHARED", "U_B2", B);
    let accountDuringUninstall = false;
    slackOverride = () => void (accountDuringUninstall = !!db.sqlite.query('SELECT 1 FROM "user" WHERE id=?').get(A.userId));
    expect(isClean(await run("a@example.test"))).toBe(true);
    expect(uninstalled).toEqual(["Bearer xoxb-fake-T0SOLO"]);
    expect(accountDuringUninstall).toBe(true);
    expect(teams()).toEqual(["T0SHARED/U_B2"]);
  });

  test("when Slack fails or the token can't be read, it warns and deletes the account anyway", async () => {
    await link("T0LIMITED", "U_A1", A);
    await link("T0ROTATED", "U_A2", A);
    db.sqlite.query("UPDATE slack_connections SET bot_token='sealed-with-another-secret' WHERE team_id='T0ROTATED'").run();
    slackOverride = () => Response.json({ ok: false, error: "ratelimited" }, { status: 429 });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(isClean(await run("a@example.test"))).toBe(true);
      const warned = warn.mock.calls.flat().join("\n");
      expect(warned).toMatch(/T0LIMITED Inc.*ratelimited/);
      expect(warned).toMatch(/T0ROTATED Inc.*BETTER_AUTH_SECRET/);
      expect(warned).not.toContain("xoxb");
    } finally {
      warn.mockRestore();
    }
    expect(teams()).toEqual([]);
  });

  test("without the Slack credentials, an account with Slack connections is refused before anything is deleted", async () => {
    await link("T0SOLO", "U_A1", A);
    const bare = { db: target.db, bucket: target.bucket };
    const plan = (await planDeletion(bare, "a@example.test"))!;
    await expect(deleteAccount(bare, plan)).rejects.toThrow(/SLACK_CLIENT_ID.*SLACK_CLIENT_SECRET.*BETTER_AUTH_SECRET/);
    expect(db.sqlite.query('SELECT 1 FROM "user" WHERE id=?').get(A.userId)).not.toBeNull();
    expect(teams()).toEqual(["T0SOLO/U_A1"]);
    // An account without Slack connections doesn't need them.
    expect(isClean(await deleteAccount(bare, (await planDeletion(bare, "b@example.test"))!))).toBe(true);
  });
});
