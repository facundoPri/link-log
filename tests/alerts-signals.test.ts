// FAC-177: the signals that are not a failed request or job. A day that costs too much, provider calls without a price
// and sign-in emails near their daily limit each open one alert, which closes by itself and comes back as a new episode.
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import type { Alert, AlertFeed } from "../src/types";
import { INTERRUPTED_USAGE } from "../worker/usage";
import { TestD1 } from "./support/d1";
import { client, makeEnv, runCron } from "./support/env";
import { testSession } from "./support/auth.test-instance";
import { OPERATOR, OPS_VARS, opsClient } from "./support/ops";
import { resetClock, setup, tick } from "./worker-harness";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
let db: TestD1, env: Env;
let person: { userId: string; cookie: string };
let call: ReturnType<typeof client>, ops: ReturnType<typeof opsClient>;
let quiet: ReturnType<typeof spyOn>[] = [];

/** Moves the clock to a UTC time. */
const at = (iso: string) => void setSystemTime(new Date(iso));
beforeEach(async () => {
  quiet = [spyOn(console, "log").mockImplementation(() => {}), spyOn(console, "error").mockImplementation(() => {}), spyOn(console, "warn").mockImplementation(() => {})];
  at("2026-12-20T12:00:00.000Z");
  db = await TestD1.migrated();
  ({ env } = makeEnv(db, { ...OPS_VARS, AUTH_EMAIL_DAILY_LIMIT: "10" }));
  person = await testSession(env, "person@example.test");
  call = client(env);
  ops = opsClient(env);
});
afterEach(() => {
  for (const spy of quiet) spy.mockRestore();
  resetClock();
});

const feed = async () => (await (await ops("/api/ops/alerts")).json()) as AlertFeed;
const states = async () => (await feed()).alerts.map((a) => [a.id, a.status, a.resolution, a.episode, a.count]);
const resolve = async (a: Alert) => expect((await ops("/api/ops/alerts/resolve", { body: { id: a.id, episode: a.episode } })).status).toBe(200);
const cron = async () => expect(await runCron(env)).toBe(0);
const stored = () => JSON.stringify(db.sqlite.query("SELECT * FROM alerts").all());

let n = 0;
type Call = { usd?: number | null; status?: "started" | "done" | "failed"; provider?: string; service?: string; error?: string | null };
/** One provider call of a private Link's job, as the Worker leaves it. */
function meter(iso: string, over: Call = {}) {
  const id = `${++n}`;
  db.sqlite.query("INSERT INTO batches(id,user_id,kind,config,created_at) VALUES(?,?,'extract','{}',?)").run(`batch-${id}`, person.userId, iso);
  db.sqlite
    .query("INSERT INTO usage_events(id,user_id,batch_id,provider,service,operation,status,estimated_usd,created_at,error) VALUES(?,?,?,?,?,'classify',?,?,?,?)")
    .run(`usage-${id}`, person.userId, `batch-${id}`, over.provider ?? "typesafe", over.service ?? "jev", over.status ?? "done", over.usd === undefined ? 0.01 : over.usd, iso, over.error ?? null);
  return `usage-${id}`;
}

describe("the estimated cost of a UTC day", () => {
  const LIMIT = "spend:daily:over_limit", USUAL = "spend:daily:over_usual";
  /** Seven full days before 2026-12-20 at `usd` each, and an older call that proves the history is complete. */
  const history = (usd: number, days = 7) => {
    for (let d = 1; d <= days; d++) meter(new Date(Date.parse("2026-12-20T10:00:00.000Z") - d * 24 * HOUR).toISOString(), { usd });
    if (days === 7) meter("2026-12-01T10:00:00.000Z", { usd });
  };

  test("over $5 opens one alert, however often it is checked; exactly $5 opens none", async () => {
    meter("2026-12-20T00:00:00.000Z", { usd: 4 });
    meter("2026-12-20T09:00:00.000Z", { usd: 1 });
    await cron();
    expect(await states()).toEqual([]);
    meter("2026-12-20T10:00:00.000Z", { usd: 0.5 });
    await cron();
    meter("2026-12-20T11:00:00.000Z", { usd: 20 });
    await cron();
    await cron();
    expect(await states()).toEqual([[LIMIT, "open", null, 1, 1]]);
  });

  test("over $1 and over 3 times the median opens one; either alone does not", async () => {
    history(0.5);
    meter("2026-12-20T09:00:00.000Z", { usd: 1.5 });
    await cron();
    expect(await states()).toEqual([]); // exactly 3 times
    meter("2026-12-20T10:00:00.000Z", { usd: 0.01 });
    await cron();
    expect(await states()).toEqual([[USUAL, "open", null, 1, 1]]);
  });

  test("a cheap day is no alert even far over the median", async () => {
    history(0.01);
    meter("2026-12-20T09:00:00.000Z", { usd: 1 });
    await cron();
    expect(await states()).toEqual([]);
  });

  test("the median ignores one expensive day, and a day without calls counts as $0", async () => {
    meter("2026-12-01T10:00:00.000Z");
    for (const day of ["13", "14", "15"]) meter(`2026-12-${day}T10:00:00.000Z`, { usd: 4 });
    meter("2026-12-20T09:00:00.000Z", { usd: 1.01 });
    await cron(); // 4, 4, 4, 0, 0, 0, 0: the median is 0
    expect(await states()).toEqual([[USUAL, "open", null, 1, 1]]);
  });

  test("with less than 7 full days of history only the $5 limit applies", async () => {
    history(0.01, 6);
    meter("2026-12-20T09:00:00.000Z", { usd: 4.9 });
    await cron();
    expect(await states()).toEqual([]);
    meter("2026-12-20T10:00:00.000Z", { usd: 0.2 });
    await cron();
    expect(await states()).toEqual([[LIMIT, "open", null, 1, 1]]);
  });

  test("days are UTC, and what was spent in a day's last minutes is still seen after midnight", async () => {
    meter("2026-12-19T23:59:59.999Z", { usd: 3 });
    meter("2026-12-20T00:00:00.000Z", { usd: 3 });
    await cron();
    expect(await states()).toEqual([]);
    meter("2026-12-20T23:59:00.000Z", { usd: 3 });
    at("2026-12-21T00:02:00.000Z");
    await cron();
    expect((await feed()).alerts).toMatchObject([{ id: LIMIT, count: 1, lastSeenAt: "2026-12-20T23:59:00.000Z" }]);
  });

  test("a second day adds to the open alert, and a full day without one closes it", async () => {
    meter("2026-12-20T10:00:00.000Z", { usd: 6 });
    await cron();
    at("2026-12-21T10:00:00.000Z");
    await cron();
    expect(await states()).toEqual([[LIMIT, "open", null, 1, 1]]); // today may still go over
    meter("2026-12-21T10:00:00.000Z", { usd: 6 });
    await cron();
    expect(await states()).toEqual([[LIMIT, "open", null, 1, 2]]);
    at("2026-12-22T23:59:00.000Z");
    await cron();
    expect(await states()).toEqual([[LIMIT, "open", null, 1, 2]]);
    at("2026-12-23T00:01:00.000Z");
    await cron();
    expect(await states()).toEqual([[LIMIT, "resolved", "recovered", 1, 2]]);
  });

  test("resolved by an operator, the same day does not reopen it and another day does", async () => {
    meter("2026-12-20T10:00:00.000Z", { usd: 6 });
    await cron();
    await resolve((await feed()).alerts[0]!);
    meter("2026-12-20T11:00:00.000Z", { usd: 6 });
    await cron();
    expect(await states()).toEqual([[LIMIT, "resolved", "admin", 1, 1]]);
    at("2026-12-21T10:00:00.000Z");
    meter("2026-12-21T09:00:00.000Z", { usd: 6 });
    await cron();
    expect(await states()).toEqual([[LIMIT, "open", null, 2, 1]]);
  });

  test("a day resolved as unusual still opens the $5 alert when it goes over", async () => {
    history(0.1);
    meter("2026-12-20T09:00:00.000Z", { usd: 2 });
    await cron();
    await resolve((await feed()).alerts[0]!);
    meter("2026-12-20T10:00:00.000Z", { usd: 4 });
    await cron();
    expect((await states()).sort()).toEqual([[LIMIT, "open", null, 1, 1], [USUAL, "resolved", "admin", 1, 1]]);
  });
});

describe("provider calls without a price", () => {
  const DONE = "unpriced:typesafe/jev:done", FAILED = "unpriced:typesafe/jev:failed", CUT = "unpriced:typesafe/jev:interrupted";

  test("the first one opens an alert, and each call counts once however often it is checked", async () => {
    meter("2026-12-20T11:00:00.000Z", { usd: null });
    await cron();
    expect(await states()).toEqual([[DONE, "open", null, 1, 1]]);
    meter("2026-12-20T11:01:00.000Z", { usd: null });
    meter("2026-12-20T11:02:00.000Z", { usd: null });
    await cron();
    await cron();
    expect(await states()).toEqual([[DONE, "open", null, 1, 3]]);
  });

  test("two checks at the same moment count each call once", async () => {
    meter("2026-12-20T11:00:00.000Z", { usd: null });
    meter("2026-12-20T11:00:01.000Z", { usd: null });
    await Promise.all([cron(), cron()]);
    expect(await states()).toEqual([[DONE, "open", null, 1, 2]]);
  });

  test("each provider, service and reason has its own; free and fixture calls and a call under way have none", async () => {
    meter("2026-12-20T11:00:00.000Z", { usd: null });
    meter("2026-12-20T11:00:00.000Z", { usd: null, status: "failed", error: "HTTP 500 https://private.example/secret Title of someone@example.test" });
    meter("2026-12-20T11:00:00.000Z", { usd: null, provider: "cloudflare", service: "image-ocr" });
    meter("2026-12-20T11:00:00.000Z", { usd: null, provider: "public-cdn", service: "image-fetch" });
    meter("2026-12-20T11:00:00.000Z", { usd: null, provider: "fixture" });
    meter("2026-12-20T11:00:00.000Z", { usd: null, status: "started" });
    meter("2026-12-20T11:00:00.000Z", { usd: 0 });
    await cron();
    const { alerts } = await feed();
    expect(alerts.map((a) => [a.id, a.count]).sort()).toEqual([["unpriced:cloudflare/image-ocr:done", 1], [DONE, 1], [FAILED, 1]]);
    expect(new Set(alerts.map((a) => a.seq)).size).toBe(3);
    expect(stored()).not.toMatch(/HTTP 500|private\.example|Title|@/);
  });

  /** Settles a call the way every path that cuts one short does. */
  const interrupt = (id: string) => db.sqlite.query(`UPDATE usage_events SET ${INTERRUPTED_USAGE} WHERE id=?`).run(id);

  test("a call cut short is one only when no earlier call says what it may have cost", async () => {
    interrupt(meter("2026-12-20T08:00:00.000Z", { usd: null, status: "started" }));
    await cron();
    expect(await states()).toEqual([[CUT, "open", null, 1, 1]]);
    meter("2026-12-20T09:00:00.000Z", { usd: 0.02 });
    interrupt(meter("2026-12-20T10:00:00.000Z", { usd: null, status: "started" }));
    await cron();
    expect(await states()).toEqual([[CUT, "open", null, 1, 1]]);
  });

  test("a call that started before an operator resolved the alert and was cut short after it still counts", async () => {
    interrupt(meter("2026-12-20T10:00:00.000Z", { usd: null, status: "started" }));
    const slow = meter("2026-12-20T09:00:00.000Z", { usd: null, status: "started" });
    await cron();
    await resolve((await feed()).alerts[0]!);
    await cron();
    expect(await states()).toEqual([[CUT, "resolved", "admin", 1, 1]]);
    interrupt(slow);
    await cron();
    expect(await states()).toEqual([[CUT, "open", null, 2, 1]]);
  });

  test("it closes once the service has a priced call since and an hour passed, and a new one brings it back", async () => {
    meter("2026-12-20T11:59:00.000Z", { usd: null });
    await cron();
    at("2026-12-20T13:30:00.000Z");
    meter("2026-12-20T13:00:00.000Z", { usd: 0.01, provider: "cloudflare", service: "image-ocr" });
    await cron();
    expect(await states()).toEqual([[DONE, "open", null, 1, 1]]); // another service says nothing about this one
    meter("2026-12-20T13:10:00.000Z", { usd: 0.01 });
    await cron();
    expect(await states()).toEqual([[DONE, "resolved", "recovered", 1, 1]]);
    meter("2026-12-20T13:20:00.000Z", { usd: null });
    await cron();
    expect(await states()).toEqual([[DONE, "open", null, 2, 1]]);
  });

  test("a service that had worked again before the check found the failure closes after an hour, not before", async () => {
    meter("2026-12-20T11:55:10.000Z", { usd: null, status: "failed" });
    meter("2026-12-20T11:56:00.000Z", { usd: 0.01 });
    await cron(); // 12:00
    at("2026-12-20T12:55:00.000Z");
    await cron();
    expect(await states()).toEqual([[FAILED, "open", null, 1, 1]]);
    at("2026-12-20T13:01:00.000Z");
    await cron();
    expect(await states()).toEqual([[FAILED, "resolved", "recovered", 1, 1]]);
  });

  test("a priced call from before the last one without a price proves nothing", async () => {
    meter("2026-12-20T11:54:00.000Z", { usd: 0.01 });
    meter("2026-12-20T11:55:00.000Z", { usd: null });
    await cron();
    at("2026-12-20T14:00:00.000Z");
    await cron();
    expect(await states()).toEqual([[DONE, "open", null, 1, 1]]);
  });

  test("the mark that counts a call once leaves the rest of its row as it was", async () => {
    const id = meter("2026-12-20T11:00:00.000Z", { usd: null });
    db.sqlite.query(`UPDATE usage_events SET rate_snapshot='{"input_usd_per_million":0.1}' WHERE id=?`).run(id);
    const before = db.sqlite.query("SELECT * FROM usage_events WHERE id=?").get(id) as Record<string, unknown>;
    await cron();
    const after = db.sqlite.query("SELECT * FROM usage_events WHERE id=?").get(id) as Record<string, unknown>;
    expect({ ...after, rate_snapshot: null }).toEqual({ ...before, rate_snapshot: null });
    expect(JSON.parse(String(after.rate_snapshot))).toEqual({ input_usd_per_million: 0.1, unpriced_alerted: 1 });
  });
});

describe("real runs", () => {
  /** A saved Link that was read, with a tag to run Auto-tag on. */
  const ready = async (vars: Record<string, string>) => {
    const s = await setup();
    Object.assign(s.env, { ...OPS_VARS, ...vars });
    const { data } = await s.api("/links", "POST", { url: "https://private.example/secret-path?token=hunter2" });
    await s.runQueued();
    await s.api("/tags", "POST", { name: "private-tag" });
    return { s, autotag: async () => { await s.api("/batches", "POST", { kind: "autotag", ids: [data.id] }); await s.drainJev(); } };
  };
  const seen = async (s: Awaited<ReturnType<typeof setup>>) => ((await (await opsClient(s.env)("/api/ops/alerts")).json()) as AlertFeed).alerts.map((a) => [a.id, a.count]).sort();

  test("the fixture provider raises no alert and logs none", async () => {
    const { s, autotag } = await ready({ JEV_PROVIDER: "fixture", ALLOW_FIXTURE_JEV: "1" });
    await autotag();
    await runCron(s.env);
    expect(s.db.query("SELECT provider,status,estimated_usd usd FROM usage_events").all()).toEqual([{ provider: "fixture", status: "done", usd: null }]);
    expect(await seen(s)).toEqual([]);
    expect(quiet[1]!.mock.calls.filter(([line]: unknown[]) => String(line).includes("usage_unpriced"))).toEqual([]);
  });

  test("a call Jev failed without usage is one, next to the failed job's own, with the job to look up", async () => {
    const { s, autotag } = await ready({ JEV_PROVIDER: "typesafe", TYPESAFE_API_KEY: "test-only" });
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response("secret provider text", { status: 500 })) as unknown as typeof fetch;
    try { await autotag(); } finally { globalThis.fetch = real; }
    tick(MINUTE);
    await runCron(s.env);
    expect(await seen(s)).toEqual([["job:autotag:provider_error", 1], ["unpriced:typesafe/jev:failed", 1]]);
    const rows = s.db.query("SELECT * FROM alerts").all() as { kind: string; job_id: string }[];
    expect(s.db.query("SELECT status FROM jobs WHERE id=?").get(rows.find((r) => r.kind === "unpriced")!.job_id)).toEqual({ status: "failed" });
    for (const secret of ["private.example", "secret", "hunter2", "lifecycle@", s.userId, "private-tag"]) expect(JSON.stringify(rows)).not.toContain(secret);
  });
});

describe("sign-in emails near their daily limit", () => {
  const NEAR = "limit:auth_email:near_daily_limit";
  let sent = 0;
  /** Asks for a sign-in link, each time for another address and from another place so no other limit steps in. */
  const ask = async (times = 1) => {
    for (; times > 0; times--) {
      const email = `person-${++sent}@example.test`;
      db.sqlite.query('INSERT INTO user(id,name,email,"emailVerified","createdAt","updatedAt") VALUES(?,?,?,1,?,?)').run(crypto.randomUUID(), "P", email, new Date().toISOString(), new Date().toISOString());
      expect((await call("/api/auth/sign-in/magic-link", { body: { email }, ip: `198.51.100.${sent % 250}` })).status).toBe(200);
    }
  };

  test("the 8th of 10 opens one alert, which the rest and the refused ones don't repeat", async () => {
    await ask(7);
    expect(await states()).toEqual([]);
    await ask();
    expect(await states()).toEqual([[NEAR, "open", null, 1, 1]]);
    await ask(4);
    expect(await states()).toEqual([[NEAR, "open", null, 1, 1]]);
    expect(stored()).not.toMatch(/@|person|token|http/);
  });

  test("emails one person's own limit refuses don't count", async () => {
    await ask();
    const email = `person-${sent}@example.test`;
    for (let i = 0; i < 9; i++) await call("/api/auth/sign-in/magic-link", { body: { email }, ip: `203.0.113.${i + 1}` });
    expect(db.sqlite.query("SELECT count FROM app_rate_limits WHERE key='email:day'").get()).toEqual({ count: 5 });
    expect(await states()).toEqual([]);
  });

  test("it closes after a full UTC day under the threshold, and another day over it brings it back", async () => {
    await ask(8);
    at("2026-12-21T23:59:00.000Z");
    await ask(2);
    await cron();
    expect(await states()).toEqual([[NEAR, "open", null, 1, 1]]);
    at("2026-12-22T00:01:00.000Z");
    await cron();
    expect(await states()).toEqual([[NEAR, "resolved", "recovered", 1, 1]]);
    await ask(8);
    expect(await states()).toEqual([[NEAR, "open", null, 2, 1]]);
  });

  test("resolved by an operator, the same day does not reopen it", async () => {
    await ask(8);
    await resolve((await feed()).alerts[0]!);
    await ask();
    expect(await states()).toEqual([[NEAR, "resolved", "admin", 1, 1]]);
  });

  test("with notices on, the operators hear of it once, and that email takes nothing from the limit", async () => {
    const notices: { to: string[]; subject: string; text: string }[] = [];
    Object.assign(env, { ALERT_EMAIL: "1", EMAIL: { send: async (m: (typeof notices)[number]) => void (Array.isArray(m.to) && notices.push(m)) } });
    await ask(9);
    await cron();
    expect(notices.map((m) => [m.to, m.subject])).toEqual([[[OPERATOR], "Linklog alert: Sign-in emails are close to their daily limit"]]);
    expect(notices[0]!.text).not.toMatch(/person/);
    expect(db.sqlite.query("SELECT count FROM app_rate_limits WHERE key='email:day'").get()).toEqual({ count: 9 });
  });

  test("a usage that can't be read or recorded does not stop the email", async () => {
    const outbox: unknown[] = [];
    Object.assign(env, { EMAIL: { send: async (m: unknown) => void outbox.push(m) } });
    await ask(7);
    db.sqlite.exec("DROP TABLE alerts");
    await ask();
    expect(outbox).toHaveLength(8);
  });
});

test("two checks that fail for different reasons are both alerts", async () => {
  const prepare = env.DB.prepare.bind(env.DB);
  Object.assign(env.DB, { prepare: (sql: string) => {
    if (sql.includes("j.status IN ('queued','running') AND j.created_at<?")) throw new TypeError("jobs");
    if (sql.startsWith("SELECT substr(created_at,1,10) day")) throw new RangeError("days");
    return prepare(sql);
  } });
  await runCron(env);
  expect((await feed()).alerts.map((a) => a.id).sort()).toEqual(["background:cron/watchAlerts:RangeError", "background:cron/watchAlerts:TypeError"]);
});

test("a check that fails is an alert, and the others still run", async () => {
  meter("2026-12-20T11:00:00.000Z", { usd: null });
  db.sqlite.exec("ALTER TABLE jobs RENAME TO jobs_gone");
  await runCron(env);
  db.sqlite.exec("ALTER TABLE jobs_gone RENAME TO jobs");
  const ids = (await feed()).alerts.map((a) => a.id);
  expect(ids).toContain("unpriced:typesafe/jev:done");
  expect(ids.filter((id) => id.startsWith("background:cron/watchAlerts:"))).toHaveLength(1);
});
