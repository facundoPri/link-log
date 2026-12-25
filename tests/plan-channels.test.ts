// FAC-176: the same plan limits on every way in (web, API key, Slack live and import, Browser), one account's use
// never touching another's, and the account's deletion.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { WorkflowStep } from "cloudflare:workers";
import { lensFingerprint } from "@linklog/browser-protocol";
import { FAKE_HISTORY, FAKE_SLACK_ENV, fakeSlack } from "../qa/video/fake-slack";
import { messageEvent, slackSignature } from "../qa/video/slack-events";
import { sealToken } from "../worker/slack";
import { importChannel } from "../worker/slack-import";
import { TestD1 } from "./support/d1";
import { client, makeEnv, type FakeR2 } from "./support/env";
import { testApiKey, testSession } from "./support/auth.test-instance";
import { stock, subscribe, use } from "./support/plan";
import { stayInsideWindows } from "./support/quota";

type User = { userId: string; cookie: string };
let db: TestD1, env: Env, r2: FakeR2, queued: { id: string }[], call: ReturnType<typeof client>;
let A: User, B: User;
const realFetch = globalThis.fetch;

stayInsideWindows(60, 3600, "month");
beforeEach(async () => {
  db = await TestD1.migrated();
  ({ env, r2, queued } = makeEnv(db, { ...FAKE_SLACK_ENV, JEV_PROVIDER: "fixture", ALLOW_FIXTURE_JEV: "1", PLAN_LIMITS: "1" }));
  call = client(env);
  A = await testSession(env, "a@example.test");
  B = await testSession(env, "b@example.test");
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    fakeSlack(new Request(input as RequestInfo, init), { clientId: FAKE_SLACK_ENV.SLACK_CLIENT_ID, clientSecret: FAKE_SLACK_ENV.SLACK_CLIENT_SECRET, firstUse: async () => true })) as typeof fetch;
});
afterEach(() => void (globalThis.fetch = realFetch));

const send = async (who: User, path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
  const res = await call(`/api${path}`, { cookie: who.cookie, method, body });
  return { status: res.status, data: (await res.json()) as any };
};
const used = async (who: User) => Object.fromEntries((await send(who, "/usage/summary")).data.plan.limits.map((l: { meter: string; used: number }) => [l.meter, l.used]));
const count = (table: string, where = "1") => (db.sqlite.query(`SELECT count(*) n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
async function connectSlack(who: User, slackUser = "U_A1") {
  const sealed = await sealToken({ secret: String(env.BETTER_AUTH_SECRET) }, "xoxb-fake-T0ACME");
  db.sqlite
    .query("INSERT INTO slack_connections(team_id,slack_user_id,user_id,team_name,bot_token,bot_user_id,channels,created_at,installed_at) VALUES('T0ACME',?,?,'Acme',?,'UBOTT0ACME','[\"C0READ1\"]',?,?)")
    .run(slackUser, who.userId, sealed, new Date().toISOString(), Date.now());
}

describe("saving links", () => {
  test("an API key gets the refusal with its code and its numbers, and saves nothing", async () => {
    const key = await testApiKey(env, A.userId, "Shortcuts");
    use(db.sqlite, A.userId, "links", 99);
    const post = (urls: string[]) => call("/api/v1/links", { body: { urls }, origin: null, headers: { authorization: `Bearer ${key.key}` } });
    const refused = await post(["https://api.example/a", "https://api.example/b"]);
    expect(refused.status).toBe(403);
    expect((await refused.json()) as unknown).toMatchObject({ code: "plan-limit", limit: { meter: "links", left: 1, needed: 2 } });
    expect(refused.headers.get("retry-after")).toBeNull();
    expect([count("links"), queued.length]).toEqual([0, 0]);
    expect((await post(["https://api.example/a"])).status).toBe(202);
    expect((await post(["https://api.example/a"])).status).toBe(202);
    expect((await used(A)).links).toBe(100);
  });

  test("saving from Browser counts as any other save", async () => {
    use(db.sqlite, A.userId, "links", 99);
    expect((await send(A, "/browser/save", { urls: ["https://tab.example/a", "https://tab.example/b"] })).data).toMatchObject({ code: "plan-limit", limit: { left: 1 } });
    expect((await send(A, "/browser/save", { urls: ["https://tab.example/a"] })).status).toBe(200);
    expect(await used(A)).toMatchObject({ links: 100, saved: 1 });
  });

  test("a Slack message past the limit is dropped and Slack is not asked to send it again", async () => {
    await connectSlack(A);
    use(db.sqlite, A.userId, "links", 99);
    const post = async (text: string) => {
      const raw = JSON.stringify(messageEvent({ team: "T0ACME", user: "U_A1", channel: "C0READ1", text }));
      return call("/api/slack/events", { rawBody: raw, origin: null, headers: await slackSignature(raw) });
    };
    expect((await post("<https://slack.example/a> <https://slack.example/b>")).status).toBe(200);
    expect(count("links")).toBe(0);
    expect((await post("<https://slack.example/a>")).status).toBe(200);
    expect((await used(A)).links).toBe(100);
  });

  test("a Slack import stops at the limit, says why, opens no alert, and goes on from there with more room", async () => {
    await connectSlack(A);
    const steps = () => {
      const done = new Map<string, unknown>();
      return {
        do: async (name: string, a: unknown, b?: unknown) => {
          if (!done.has(name)) done.set(name, await ((b ?? a) as () => Promise<unknown>)());
          return done.get(name);
        },
        sleep: async () => {},
      } as unknown as WorkflowStep;
    };
    const begin = (run: string) => {
      const now = new Date().toISOString();
      db.sqlite
        .query("INSERT INTO slack_imports(team_id,slack_user_id,channel_id,user_id,status,instance_id,started_at,updated_at) VALUES('T0ACME','U_A1','C0READ1',?,'running',?,?,?) ON CONFLICT DO UPDATE SET status='running',reason=NULL,instance_id=excluded.instance_id")
        .run(A.userId, `${run}-0`, now, now);
      return importChannel(env, { teamId: "T0ACME", slackUserId: "U_A1", channelId: "C0READ1", run, generation: 0 }, steps());
    };
    const row = () => db.sqlite.query("SELECT status,reason,links_found FROM slack_imports").get() as { status: string; reason: string | null; links_found: number };
    use(db.sqlite, A.userId, "links", 90);
    await begin("run1");
    const saved = count("links");
    expect(saved).toBeGreaterThan(0);
    expect(saved).toBeLessThanOrEqual(10);
    expect(row()).toMatchObject({ status: "failed", links_found: saved });
    expect(row().reason).toMatch(/plan/i);
    expect(count("alerts")).toBe(0);
    subscribe(db.sqlite, A.userId, "plus");
    await begin("run2");
    const own = new Set(FAKE_HISTORY.C0READ1!.flatMap((m) => (m.user === "U_A1" && !m.subtype ? (m.text.match(/https:\/\/article\.qa\.example\/slack\/history\/[\w-]+/g) ?? []) : [])));
    expect([row().status, count("links")]).toEqual(["done", own.size]);
  });
});

describe("open tabs", () => {
  const definition = { type: "noul", question: "Relevant?", options: [], levels: [], criteria: { yes: "", no: "" } } as never;
  const evaluate = async (who: User, requestId: string, keys: string[], autogroup = false) =>
    send(who, "/browser/evaluations", {
      requestId,
      libraryId: (await send(who, "/browser/catalog")).data.libraryId,
      sessionId: "s",
      ...(autogroup
        ? { kind: "autogroup", catalogVersion: "v", destinations: [{ key: "g1", name: "Work", description: "" }] }
        : { kind: "lens", lens: { id: "lens", fingerprint: lensFingerprint(definition) } }),
      targets: keys.map((k) => ({
        targetKey: k, url: `https://x.dev/${k}`, title: k,
        capture: { source: "dom", capturedAt: "2026-12-01T00:00:00.000Z", completeness: "complete", reasons: [], facts: [], markdown: `page ${k}` },
      })),
    });
  beforeEach(() => {
    db.sqlite.query("INSERT INTO lenses(id,user_id,name,type,question,options,created_at,scope) VALUES('lens',?,'lens','noul','Relevant?','{}','t','browser')").run(A.userId);
  });

  test("a lens on open tabs uses lens evaluations; the same request sent again uses nothing more", async () => {
    use(db.sqlite, A.userId, "lenses", 198);
    expect((await evaluate(A, "big", ["a", "b", "c"])).data).toMatchObject({ code: "plan-limit", limit: { meter: "lenses", left: 2, needed: 3 } });
    expect([count("browser_requests"), count("browser_targets"), r2.objects.size, queued.length]).toEqual([0, 0, 0, 0]);
    const answers = await Promise.all([1, 2, 3].map(() => evaluate(A, "fits", ["a", "b"])));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 200, 201]);
    // Used up, and the request already accepted still answers.
    expect((await evaluate(A, "fits", ["a", "b"])).status).toBe(200);
    expect((await used(A)).lenses).toBe(200);
  });

  test("a tab cancelled, or whose snapshot can't be stored, gives its evaluation back", async () => {
    await evaluate(A, "req", ["a", "b", "c"]);
    await send(A, "/browser/evaluations/req", { targetKeys: ["b"] }, "DELETE");
    expect((await used(A)).lenses).toBe(2);
    r2.put = async () => { throw new Error("R2 is down"); };
    await evaluate(A, "lost", ["d"]);
    expect((await used(A)).lenses).toBe(2);
  });

  test("Autogroup uses one lens evaluation per tab, of the same ones lenses use", async () => {
    use(db.sqlite, A.userId, "lenses", 196);
    expect((await evaluate(A, "lens", ["a", "b"])).status).toBe(201);
    const refused = await evaluate(A, "big", ["a", "b", "c"], true);
    expect(refused).toMatchObject({ status: 403, data: { code: "plan-limit", limit: { meter: "lenses", max: 200, left: 2, needed: 3 } } });
    expect(refused.data.error).toContain("2 lens evaluations left");
    // The whole request was undone: no tab of it runs.
    expect([count("browser_requests"), count("browser_targets"), r2.objects.size, queued.length]).toEqual([1, 2, 2, 2]);
    // The same request sent again, at once or later, is the same work.
    const answers = await Promise.all([1, 2, 3].map(() => evaluate(A, "group", ["a", "b"], true)));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 200, 201]);
    expect((await evaluate(A, "group", ["a", "b"], true)).status).toBe(200);
    expect(await used(A)).toMatchObject({ lenses: 200, links: 0, autotags: 0 });
    expect((await evaluate(A, "none", ["a"])).status).toBe(403);
    expect((await used(B)).lenses).toBe(0);
  });

  test("two Autogroups at once never pass the limit together", async () => {
    use(db.sqlite, A.userId, "lenses", 197);
    const answers = await Promise.all(["one", "two", "three"].map((id) => evaluate(A, id, ["a", "b"], true)));
    expect(answers.map((a) => a.status).sort()).toEqual([201, 403, 403]);
    expect((await used(A)).lenses).toBe(199);
  });

  test("a tab Autogroup did not process gives its evaluation back: cancelled, or its snapshot lost", async () => {
    const { data } = await evaluate(A, "req", ["a", "b", "c"], true);
    await send(A, "/browser/evaluations/req", { targetKeys: ["b"] }, "DELETE");
    expect((await used(A)).lenses).toBe(2);
    await send(A, `/batches/${data.batchId}`, {}, "DELETE");
    expect((await used(A)).lenses).toBe(0);
    r2.put = async () => { throw new Error("R2 is down"); };
    await evaluate(A, "lost", ["d"], true);
    expect((await used(A)).lenses).toBe(0);
  });

  test("with plan limits off Autogroup counts and refuses nothing", async () => {
    use(db.sqlite, A.userId, "lenses", 200);
    env.PLAN_LIMITS = undefined as never;
    expect((await evaluate(A, "group", ["a"], true)).status).toBe(201);
    expect(count("jobs", "quota_key IS NOT NULL AND target_id IS NOT NULL")).toBe(0);
  });
});

describe("accounts", () => {
  test("what one account uses, saves or pays never changes another's limits", async () => {
    for (const meter of ["links", "autotags", "lenses"] as const) use(db.sqlite, A.userId, meter, 300);
    stock(db.sqlite, A.userId, 1200);
    subscribe(db.sqlite, A.userId, "pro");
    expect((await send(B, "/usage/summary")).data.plan).toMatchObject({ id: "free" });
    expect(await used(B)).toEqual({ links: 0, saved: 0, autotags: 0, lenses: 0, tags: 0 });
    expect((await send(B, "/import", { urls: ["https://b.example/"] })).status).toBe(200);
    expect(await used(B)).toMatchObject({ links: 1, saved: 1 });
  });

  test("a client can't choose its plan, its month or what a job counts as", async () => {
    use(db.sqlite, A.userId, "links", 100);
    const extra = { plan: "pro", quota_key: null, quotaKey: "x", userId: B.userId, user_id: B.userId };
    expect((await send(A, "/import", { urls: ["https://a.example/"], ...extra })).status).toBe(403);
    expect((await used(B)).links).toBe(0);
  });

  test("deleting the account removes its plan and its use; signing up again starts from zero", async () => {
    subscribe(db.sqlite, A.userId, "plus");
    use(db.sqlite, A.userId, "links", 40);
    use(db.sqlite, B.userId, "links", 7);
    expect((await send(A, "/account", { email: "a@example.test" }, "DELETE")).status).toBe(200);
    expect([count("user_plans"), count("jobs", `quota_key LIKE '${A.userId}%'`)]).toEqual([0, 0]);
    expect((await used(B)).links).toBe(7);
    const again = await testSession(env, "a@example.test");
    expect((await send(again, "/usage/summary")).data.plan).toMatchObject({ id: "free" });
    expect((await used(again)).links).toBe(0);
  });
});
