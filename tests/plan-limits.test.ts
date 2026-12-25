// FAC-176: the monthly limits of a plan, through the real Worker, queues and Workflow. A unit is a job marked with its
// month (`jobs.quota_key`): there is no separate counter, so these tests check what each way a job can end leaves used.
import { afterEach, describe, expect, test } from "bun:test";
import { fakes, freezeClock, resetClock, setup, tick } from "./worker-harness";
import { GIVE_UP_MS, recover } from "../worker/jobs";
import { addLinks } from "../worker/links";
import { stock, subscribe, use } from "./support/plan";

const realFetch = globalThis.fetch;
afterEach(() => {
  resetClock();
  globalThis.fetch = realFetch;
});

type S = Awaited<ReturnType<typeof setup>>;
type Used = { links: number; saved: number; autotags: number; lenses: number; tags: number };
async function start({ on = true } = {}) {
  const s = await setup();
  // The harness clock goes on from where the last test file left it, and these tests name dates.
  freezeClock();
  tick(Date.parse("2026-09-29T12:00:00.000Z") - Date.now());
  Object.assign(s.env, { ALLOW_FIXTURE_JEV: "1", ...(on && { PLAN_LIMITS: "1" }) });
  return s;
}
const urls = (n: number, name = "p") => Array.from({ length: n }, (_, i) => `https://${name}.example/${i}`);
const save = (s: S, list: string[], tags?: string[]) => s.api("/import", "POST", { urls: list, ...(tags && { tags }) });
/** Saves and extracts `n` links, then creates a tag: ready for auto-tag. */
async function ready(n: number, options?: { on?: boolean }) {
  const s = await start(options);
  await save(s, urls(n));
  await s.runQueued();
  await s.api("/tags", "POST", { name: "topic" });
  const ids = (s.db.query("SELECT id FROM links ORDER BY original_url").all() as { id: string }[]).map((l) => l.id);
  return { s, ids };
}
const autotag = (s: S, ids: string[], extra = {}) => s.api("/batches", "POST", { kind: "autotag", ids, ...extra });
const used = async (s: S): Promise<Used> => {
  const { plan } = (await s.api("/usage/summary")).data;
  return Object.fromEntries(plan.limits.map((l: { meter: string; used: number }) => [l.meter, l.used])) as Used;
};
const count = (s: S, table: string, where = "1") => (s.db.query(`SELECT count(*) n FROM ${table} WHERE ${where}`).get() as { n: number }).n;
const hourly = (s: S) => (s.db.query("SELECT count FROM app_rate_limits WHERE key LIKE 'links:%'").get() as { count: number } | null)?.count ?? 0;

describe("turned off (the default)", () => {
  test("nothing is refused, marked or shown", async () => {
    const { s, ids } = await ready(3, { on: false });
    use(s.db, s.userId, "links", 200);
    use(s.db, s.userId, "autotags", 200);
    stock(s.db, s.userId, 1000);
    expect((await save(s, urls(2, "more"))).status).toBe(200);
    expect((await autotag(s, ids, { selection: ids })).status).toBe(200);
    for (let i = 0; i < 12; i++) expect((await s.api("/tags", "POST", { name: `t${i}` })).status).toBe(200);
    expect(count(s, "jobs", "quota_key IS NOT NULL AND link_id IS NOT NULL")).toBe(0);
    expect(Object.keys((await s.api("/usage/summary")).data).sort()).toEqual(["month", "quotas"]);
  });

  test("any value other than 1 is off", async () => {
    for (const PLAN_LIMITS of ["", "0", "true", undefined]) {
      const s = await start({ on: false });
      Object.assign(s.env, { PLAN_LIMITS });
      expect((await s.api("/usage/summary")).data.plan).toBeUndefined();
    }
  });
});

describe("new links in a month", () => {
  test("a save that does not fit is refused whole, says how many fit, and starts nothing", async () => {
    const s = await start();
    use(s.db, s.userId, "links", 98);
    const jobs = count(s, "jobs");
    const refused = await save(s, urls(3), ["later"]);
    expect(refused.status).toBe(403);
    expect(refused.data).toMatchObject({ code: "plan-limit", limit: { meter: "links", max: 100, left: 2, needed: 3, resetsAt: "2026-10-01T00:00:00.000Z" } });
    expect(refused.data.error).toContain("2 new links left until October 1 at 00:00 UTC and this needs 3");
    expect([count(s, "links"), count(s, "jobs"), count(s, "tags"), s.sent.length, hourly(s)]).toEqual([0, jobs, 0, 0, 0]);
    expect((await save(s, urls(2))).status).toBe(200);
    expect(await used(s)).toMatchObject({ links: 100, saved: 2 });
    expect((await s.api("/links", "POST", { url: "https://one.example/" })).data.limit).toMatchObject({ left: 0, needed: 1 });
  });

  test("duplicates use nothing and are accepted with the month used up", async () => {
    const s = await start();
    await save(s, urls(2));
    use(s.db, s.userId, "links", 98);
    expect((await save(s, urls(2))).data).toMatchObject({ imported: 0, duplicates: 2 });
    expect((await used(s)).links).toBe(100);
  });

  test("deleting a link gives back room in the library, not in the month", async () => {
    const s = await start();
    await save(s, urls(3));
    const id = (s.db.query("SELECT id FROM links LIMIT 1").get() as { id: string }).id;
    expect((await s.api(`/links/${id}`, "DELETE")).status).toBe(200);
    expect(await used(s)).toMatchObject({ links: 3, saved: 2 });
    await s.runQueued();
    expect((await s.api("/links/delete", "POST", { ids: (s.db.query("SELECT id FROM links").all() as { id: string }[]).map((l) => l.id) })).status).toBe(200);
    expect(await used(s)).toMatchObject({ links: 3, saved: 0 });
  });

  test("a link that can't be extracted counts, and extracting it again does not count twice", async () => {
    const s = await start();
    fakes.meta = { status: "failed" };
    fakes.content = { throws: "The page is gone" };
    await save(s, urls(1));
    await s.runQueued();
    const id = (s.db.query("SELECT id FROM links").get() as { id: string }).id;
    expect((await s.view(id)).content).toBe("failed");
    expect((await used(s)).links).toBe(1);
    await s.api("/batches", "POST", { kind: "extract", ids: [id] });
    await s.runQueued();
    await s.api(`/links/${id}/retry`, "POST", {});
    await s.runQueued();
    expect((await used(s)).links).toBe(1);
  });

  test("a cancelled extraction counts: its link was saved", async () => {
    const s = await start();
    await save(s, urls(2));
    const batch = (s.db.query("SELECT id FROM batches").get() as { id: string }).id;
    expect((await s.api(`/batches/${batch}`, "DELETE")).data.cancelled).toBe(2);
    expect((await used(s)).links).toBe(2);
  });

  test("saves at the same time never pass the limit together", async () => {
    const s = await start();
    use(s.db, s.userId, "links", 95);
    const answers = await Promise.all(Array.from({ length: 6 }, (_, i) => save(s, urls(2, `at-once-${i}`))));
    expect(answers.filter((a) => a.status === 200)).toHaveLength(2);
    expect(answers.filter((a) => a.status === 403)).toHaveLength(4);
    expect([await used(s), hourly(s)]).toMatchObject([{ links: 99, saved: 4 }, 4]);
  });

  test("the same URL saved twice at once is one link and one unit, even with room for one", async () => {
    const s = await start();
    use(s.db, s.userId, "links", 99);
    const answers = await Promise.all([1, 2, 3].map(() => save(s, ["https://same.example/"])));
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect(await used(s)).toMatchObject({ links: 100, saved: 1 });
  });

  test("a failed write leaves nothing used", async () => {
    const s = await start();
    fakes.failSqlOnce = /^INSERT INTO jobs/;
    expect((await save(s, urls(2))).status).toBe(500);
    expect([await used(s), hourly(s)]).toMatchObject([{ links: 0, saved: 0 }, 0]);
  });

  test("the hourly limit still applies on a plan with more room", async () => {
    const s = await start();
    subscribe(s.db, s.userId, "pro");
    s.db.query("INSERT INTO app_rate_limits(key,window_start,count) VALUES(?,?,500)").run(`links:${s.userId}`, Math.floor(Date.now() / 3_600_000) * 3600);
    expect(await save(s, urls(1))).toMatchObject({ status: 429, data: { code: "links" } });
  });
});

describe("links in the library", () => {
  test("a full library refuses new links until some are deleted; reading and deleting go on", async () => {
    const s = await start();
    stock(s.db, s.userId, 999);
    const refused = await save(s, urls(2));
    expect(refused).toMatchObject({ status: 403, data: { code: "plan-limit", limit: { meter: "saved", max: 1000, left: 1, needed: 2, resetsAt: null } } });
    expect((await save(s, urls(1))).status).toBe(200);
    expect((await save(s, urls(1, "next"))).status).toBe(403);
    const id = (s.db.query("SELECT id FROM links LIMIT 1").get() as { id: string }).id;
    expect((await s.api(`/links/${id}`, "DELETE")).status).toBe(200);
    expect((await save(s, urls(1, "next"))).status).toBe(200);
  });

  test("an account over every limit reads, edits, extracts again and deletes", async () => {
    const s = await start();
    await save(s, urls(1));
    await s.runQueued();
    const { id } = s.db.query("SELECT id FROM links").get() as { id: string };
    stock(s.db, s.userId, 1500);
    for (const meter of ["links", "autotags", "lenses"] as const) use(s.db, s.userId, meter, 300);
    expect((await used(s)).saved).toBe(1501);
    expect((await s.api("/library")).data.links).toHaveLength(1501);
    expect((await s.api(`/links/${id}/content`)).data.markdown).toBe("# page");
    expect((await s.api("/batches", "POST", { kind: "extract", ids: [id] })).status).toBe(200);
    await s.runQueued();
    expect((await s.api(`/links/${id}`, "DELETE")).status).toBe(200);
  });
});

describe("auto-tags and lens evaluations in a month", () => {
  test("a batch that does not fit starts no job and calls nothing", async () => {
    const { s, ids } = await ready(3);
    use(s.db, s.userId, "autotags", 98);
    const before = [count(s, "batches"), count(s, "jobs")];
    const refused = await autotag(s, ids);
    expect(refused).toMatchObject({ status: 403, data: { code: "plan-limit", limit: { meter: "autotags", max: 100, left: 2, needed: 3 } } });
    expect([count(s, "batches"), count(s, "jobs")]).toEqual(before);
    expect(s.jevSent).toHaveLength(0);
    expect((await autotag(s, ids.slice(0, 2))).status).toBe(200);
    expect((await used(s)).autotags).toBe(100);
  });

  test("a selection sent in several requests is refused by the first one, before any of it runs", async () => {
    const { s, ids } = await ready(3);
    use(s.db, s.userId, "autotags", 98);
    expect((await autotag(s, ids.slice(0, 1), { selection: ids })).data.limit).toMatchObject({ left: 2, needed: 3 });
    expect(count(s, "jobs", "status='queued'")).toBe(0);
    // Links without content are skipped, so they don't count towards what the selection needs.
    s.db.query("UPDATE links SET content_key=NULL WHERE id=?").run(ids[2]!);
    expect((await autotag(s, ids.slice(0, 1), { selection: ids })).status).toBe(200);
    expect((await autotag(s, ids.slice(0, 1), { selection: "all" })).status).toBe(400);
  });

  test("a queued job holds its unit, so two batches at once can't pass the limit", async () => {
    const { s, ids } = await ready(4);
    use(s.db, s.userId, "autotags", 97);
    const answers = await Promise.all([autotag(s, ids.slice(0, 2)), autotag(s, ids.slice(2)), autotag(s, [ids[0]!, ids[2]!])]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 403, 403]);
    expect((await used(s)).autotags).toBe(99);
    await s.runQueued();
    expect((await used(s)).autotags).toBe(99);
  });

  test("auto-tag and lenses have their own limits; repeating one that worked counts again", async () => {
    const { s, ids } = await ready(1);
    const lens = (await s.api("/lenses", "POST", { name: "Useful", type: "noul", question: "Useful?" })).data.lenses[0].id;
    use(s.db, s.userId, "autotags", 100);
    const run = () => s.api("/batches", "POST", { kind: "lens", ids, lensId: lens });
    expect((await autotag(s, ids)).status).toBe(403);
    expect((await run()).status).toBe(200);
    await s.runQueued();
    expect((await run()).status).toBe(200);
    await s.runQueued();
    expect(await used(s)).toMatchObject({ autotags: 100, lenses: 2 });
    use(s.db, s.userId, "lenses", 198);
    expect((await run()).data.limit).toMatchObject({ meter: "lenses", max: 200, left: 0 });
  });

  test("a job cancelled on its own, with its batch or with its link gives its unit back", async () => {
    const { s, ids } = await ready(4);
    const batch = (await autotag(s, ids)).data.batchId;
    expect((await used(s)).autotags).toBe(4);
    const job = (s.db.query("SELECT id FROM jobs WHERE batch_id=? AND link_id=?").get(batch, ids[0]!) as { id: string }).id;
    expect((await s.api(`/jobs/${job}`, "DELETE")).status).toBe(200);
    expect((await used(s)).autotags).toBe(3);
    await s.api(`/links/${ids[1]}`, "DELETE");
    expect((await used(s)).autotags).toBe(2);
    expect((await s.api(`/batches/${batch}`, "DELETE")).data.cancelled).toBe(2);
    expect((await used(s)).autotags).toBe(0);
    await s.runQueued();
    expect((await used(s)).autotags).toBe(0);
  });

  test("a job waiting for an extraction that is cancelled, or ends without content, gives its unit back", async () => {
    const s = await start();
    await s.api("/tags", "POST", { name: "topic" });
    await save(s, urls(2));
    const ids = (s.db.query("SELECT id FROM links ORDER BY original_url").all() as { id: string }[]).map((l) => l.id);
    await autotag(s, ids);
    expect((await used(s)).autotags).toBe(2);
    const extraction = (s.db.query("SELECT j.id FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE b.kind='extract' AND j.link_id=?").get(ids[0]!) as { id: string }).id;
    await s.api(`/jobs/${extraction}`, "DELETE");
    expect((await used(s)).autotags).toBe(1);
    fakes.meta = { status: "failed" };
    fakes.content = { throws: "Nothing to read" };
    await s.runQueued();
    expect((await used(s)).autotags).toBe(0);
  });

  /** The TypeSafe provider behind a scripted fetch: each call takes the next answer, and the last one stays. */
  function provider(s: S, ...script: (() => Response)[]) {
    const calls = { n: 0 };
    Object.assign(s.env, { JEV_PROVIDER: "typesafe", TYPESAFE_API_KEY: "test-only" });
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const answer = script[Math.min(calls.n++, script.length - 1)]!();
      if (answer.status !== 200) return answer;
      const questions = Object.keys(JSON.parse(String(init?.body)).questions);
      return Response.json({ model: "jev-test", answers: Object.fromEntries(questions.map((q) => [q, { type: "noul", noul: 0.9 }])) });
    }) as typeof fetch;
    return calls;
  }
  const ok = () => new Response("");
  const status = (code: number) => () => new Response("no", { status: code });

  test("a provider failure gives its unit back, and only the retry that works uses one", async () => {
    const { s, ids } = await ready(1);
    use(s.db, s.userId, "autotags", 99);
    const calls = provider(s, status(500), ok);
    const batch = (await autotag(s, ids)).data.batchId;
    await s.runQueued();
    expect((await used(s)).autotags).toBe(99);
    // A double click: the second finds the first one's job and starts nothing.
    const retries = await Promise.all([s.api(`/batches/${batch}/retry`, "POST"), s.api(`/batches/${batch}/retry`, "POST")]);
    expect(retries.map((r) => r.status).sort()).toEqual([200, 400]);
    await s.runQueued();
    expect([calls.n, (await used(s)).autotags]).toEqual([2, 100]);
  });

  test("a retry needs room only for the links it still has to run", async () => {
    const { s, ids } = await ready(3);
    provider(s, status(500), status(500), status(500), ok);
    const batch = (await autotag(s, ids)).data.batchId;
    await s.runQueued();
    await autotag(s, ids.slice(0, 2));
    await s.runQueued();
    use(s.db, s.userId, "autotags", 97);
    expect((await s.api(`/batches/${batch}/retry`, "POST")).status).toBe(200);
    expect((await used(s)).autotags).toBe(100);
  });

  test("an automatic retry before the call uses one unit", async () => {
    const { s, ids } = await ready(1);
    const content = s.env.CONTENT as unknown as { get: (k: string) => Promise<unknown> }, get = content.get;
    let failures = 1;
    content.get = async (k) => (failures-- > 0 ? Promise.reject(new Error("We encountered an internal error. Please try again.")) : get(k));
    await autotag(s, ids);
    await s.runQueued();
    expect(s.deliveries.map((d) => d.outcome)).toEqual(["retry", "ack"]);
    expect((await used(s)).autotags).toBe(1);
  });

  test("an account refusal stops the batch and gives back every unit that did not run", async () => {
    const { s, ids } = await ready(6);
    provider(s, ok, status(401));
    await autotag(s, ids);
    await s.runQueued();
    const done = count(s, "jobs", "quota_key LIKE '%autotags%' AND status='done'");
    expect(done).toBeLessThan(6);
    expect((await used(s)).autotags).toBe(done);
  });

  test("messages delivered twice and a recovery run use nothing more", async () => {
    const { s, ids } = await ready(2);
    await autotag(s, ids);
    s.jevSent.push(...s.jevSent.map((m) => ({ ...m })));
    await recover(s.env);
    await s.runQueued();
    await recover(s.env);
    await s.runQueued();
    expect((await used(s)).autotags).toBe(2);
  });

  test("a job recovery gives up on gives its unit back", async () => {
    const { s, ids } = await ready(1);
    await autotag(s, ids);
    s.jevSent.splice(0);
    // Both days are in September: the unit goes back to the month it came from.
    tick(GIVE_UP_MS + 1);
    await recover(s.env);
    expect(count(s, "jobs", "status='failed'")).toBe(1);
    expect((await used(s)).autotags).toBe(0);
  });
});

describe("months and plans", () => {
  test("a job counts in the month it was asked for, whenever it ends; the next month starts empty", async () => {
    const { s, ids } = await ready(2);
    use(s.db, s.userId, "links", 98);
    await autotag(s, ids);
    const day = Date.UTC(2026, 9, 1) - Date.now();
    tick(day - 1);
    await expect(addLinks(s.env, s.userId, urls(1, "late"))).rejects.toThrow("You have used the 100 new links");
    tick(1);
    await s.runQueued();
    const month = (await s.api("/usage/summary")).data.plan;
    expect(month.resetsAt).toBe("2026-11-01T00:00:00.000Z");
    expect(await used(s)).toMatchObject({ links: 0, autotags: 0, saved: 2 });
    expect((await addLinks(s.env, s.userId, urls(1, "late")))[0]).toMatchObject({ created: true });
    expect((await used(s)).links).toBe(1);
  });

  test("a paid plan has its own month and limits; when it ends the account is Free with everything it had", async () => {
    const s = await start();
    use(s.db, s.userId, "links", 100);
    expect((await save(s, urls(1))).status).toBe(403);
    subscribe(s.db, s.userId, "plus");
    expect((await save(s, urls(5))).status).toBe(200);
    expect((await s.api("/usage/summary")).data.plan).toMatchObject({ id: "plus", name: "Plus" });
    expect(await used(s)).toMatchObject({ links: 5, saved: 5 });
    // Moving to Pro in the same month keeps what was used.
    s.db.query("UPDATE user_plans SET plan='pro'").run();
    expect((await used(s)).links).toBe(5);
    s.db.query("UPDATE user_plans SET ends_at=?").run(Date.now());
    expect((await s.api("/usage/summary")).data.plan).toMatchObject({ id: "free" });
    expect((await save(s, urls(1, "after"))).status).toBe(403);
    expect((await s.api("/library")).data.links).toHaveLength(5);
  });
});

describe("tags", () => {
  test("a tag past the limit is refused before the links it came with are saved; known tags still work", async () => {
    const s = await start();
    for (let i = 0; i < 9; i++) await s.api("/tags", "POST", { name: `t${i}` });
    const refused = await save(s, urls(2), ["t0", "new-a", "new-b"]);
    expect(refused).toMatchObject({ status: 403, data: { code: "plan-limit", limit: { meter: "tags", max: 10, left: 1, needed: 2, resetsAt: null } } });
    expect((await s.api("/links", "POST", { url: "https://one.example/", tags: ["new-a", "new-b"] })).status).toBe(403);
    expect(count(s, "links")).toBe(0);
    expect((await save(s, urls(2), ["t0", "new-a"])).status).toBe(200);
    const id = (s.db.query("SELECT id FROM links LIMIT 1").get() as { id: string }).id;
    expect((await s.api("/tags", "POST", { name: "eleven" })).status).toBe(403);
    expect((await s.api(`/links/${id}`, "PATCH", { tags: ["eleven"] })).status).toBe(400); // still extracting
    await s.runQueued();
    expect((await s.api(`/links/${id}`, "PATCH", { tags: ["eleven"] })).status).toBe(403);
    expect((await s.api(`/links/${id}`, "PATCH", { tags: ["T1", "t2"] })).status).toBe(200);
    expect((await s.api("/tags", "POST", { name: "t3" })).status).toBe(200);
    expect(count(s, "tags")).toBe(10);
  });

  test("tags created at the same time never pass the limit together", async () => {
    const s = await start();
    for (let i = 0; i < 8; i++) await s.api("/tags", "POST", { name: `t${i}` });
    const answers = await Promise.all(["a", "b", "c", "d"].map((name) => s.api("/tags", "POST", { name })));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 200, 403, 403]);
    expect(count(s, "tags")).toBe(10);
  });

  test("when another request takes the last tag while links are saved, the answer says the links were saved", async () => {
    for (const path of ["/import", "/links"]) {
      const s = await start();
      for (let i = 0; i < 9; i++) await s.api("/tags", "POST", { name: `t${i}` });
      fakes.onSql = async (sql, phase) => {
        if (phase !== "write" || !/INTO links\b/.test(sql)) return;
        fakes.onSql = undefined;
        s.db.query("INSERT INTO tags(id,user_id,name) VALUES('x',?,'first')").run(s.userId);
      };
      const refused = await s.api(path, "POST", { url: "https://one.example/", urls: ["https://one.example/"], tags: ["second"] });
      expect(refused).toMatchObject({ status: 403, data: { code: "plan-limit", limit: { meter: "tags", max: 10, left: 0, needed: 1 } } });
      expect(refused.data.error).toBe("The links were saved, but not these tags: your plan keeps up to 10 tags and this would make 11.");
      expect([count(s, "links"), count(s, "tags")]).toEqual([1, 10]);
      // Sent again without the new tag, nothing counts twice.
      await s.api("/links", "POST", { url: "https://one.example/" });
      expect((await used(s)).links).toBe(1);
    }
  });

  test("auto-tag refuses to run with more tags than the plan evaluates", async () => {
    const { s, ids } = await ready(1, { on: false });
    for (let i = 0; i < 10; i++) await s.api("/tags", "POST", { name: `t${i}` });
    Object.assign(s.env, { PLAN_LIMITS: "1" });
    expect((await autotag(s, ids)).data).toMatchObject({ code: "plan-limit", limit: { meter: "tags", max: 10, left: 0 } });
    expect(count(s, "jobs", "status='queued'")).toBe(0);
  });
});

describe("the day the limits are turned on", () => {
  /** An account from before the limits: 1,203 links, three of them read, auto-tagged and with a lens' answer, and 14 tags. */
  async function before() {
    const { s, ids } = await ready(3, { on: false });
    for (let i = 0; i < 13; i++) await s.api("/tags", "POST", { name: `t${i}` });
    await s.api("/lenses", "POST", { name: "Useful", type: "noul", question: "Useful?" });
    const lensId = (s.db.query("SELECT id FROM lenses").get() as { id: string }).id;
    await autotag(s, ids);
    await s.runQueued();
    await s.api("/batches", "POST", { kind: "lens", ids, lensId });
    await s.runQueued();
    stock(s.db, s.userId, 1200);
    return { s, ids, lensId };
  }
  const reads = async (s: S, id: string, lensId: string) => ({
    library: (await s.api("/library")).data,
    content: (await s.api(`/links/${id}/content`)).data,
    verdicts: (await s.api(`/lenses/${lensId}/verdicts`)).data,
    counts: (await s.api("/counts")).data,
    page: (await s.api("/links?limit=50")).data,
  });
  const rows = (s: S) => ["links", "tags", "link_tags", "lenses", "lens_results", "batches", "jobs"].map((t) => [t, count(s, t)]);

  test("an account over the limits is on Free with everything it had: it reads, edits and deletes, and only new work waits", async () => {
    const { s, ids, lensId } = await before();
    const id = ids[0]!, was = await reads(s, id, lensId), had = rows(s), files = s.r2.size;
    s.env.PLAN_LIMITS = "1";
    expect((await s.api("/usage/summary")).data.plan).toMatchObject({ id: "free", name: "Free" });
    expect(await reads(s, id, lensId)).toEqual(was);
    expect(was.library.links).toHaveLength(1203);
    expect(was.verdicts).toHaveLength(3);
    // What was done before does not count in the month; what is kept does.
    expect(await used(s)).toEqual({ links: 0, autotags: 0, lenses: 0, saved: 1203, tags: 14 });
    // A cron run takes nothing away either.
    await recover(s.env);
    expect([rows(s), s.r2.size]).toEqual([had, files]);
    // New links and tags, and an auto-tag with more tags than Free evaluates, are refused with the reason.
    expect((await save(s, urls(1, "new"))).data).toMatchObject({ code: "plan-limit", limit: { meter: "saved", left: 0 } });
    expect((await s.api("/tags", "POST", { name: "new" })).data).toMatchObject({ code: "plan-limit", limit: { meter: "tags" } });
    expect((await autotag(s, ids)).data).toMatchObject({ code: "plan-limit", limit: { meter: "tags" } });
    expect(rows(s)).toEqual(had);
    // The rest goes on: a lens, a Duplicate, extracting again, tagging by hand and deleting.
    expect((await s.api("/batches", "POST", { kind: "lens", ids, lensId })).status).toBe(200);
    expect((await save(s, urls(1))).data).toMatchObject({ imported: 0, duplicates: 1 });
    await s.runQueued();
    expect((await s.api("/batches", "POST", { kind: "extract", ids: [id] })).status).toBe(200);
    await s.runQueued();
    const tag = was.library.tags[0].name;
    expect((await s.api(`/links/${id}`, "PATCH", { tags: [tag] })).status).toBe(200);
    expect((await s.api(`/links/${id}`, "DELETE")).status).toBe(200);
    expect(await used(s)).toMatchObject({ saved: 1202, lenses: 3 });
  });

  test("a paid plan in force keeps its plan, its month and its limits", async () => {
    const { s, ids } = await before();
    const startedAt = Date.now() - 10 * 86_400_000, endsAt = Date.now() + 20 * 86_400_000;
    subscribe(s.db, s.userId, "plus", startedAt, endsAt);
    const row = s.db.query("SELECT * FROM user_plans").all();
    s.env.PLAN_LIMITS = "1";
    expect((await s.api("/usage/summary")).data.plan).toMatchObject({ id: "plus", name: "Plus" });
    expect((await save(s, urls(100, "new"))).status).toBe(200);
    expect((await save(s, urls(1, "more"))).status).toBe(200);
    expect((await autotag(s, ids)).status).toBe(200);
    await recover(s.env);
    expect(s.db.query("SELECT * FROM user_plans").all()).toEqual(row);
  });
});

describe("a first import", () => {
  test("uses the month's links like any other save, with no room of its own", async () => {
    const s = await start();
    expect(await used(s)).toMatchObject({ links: 0, saved: 0 });
    // As the page sends a paste of 240: a hundred at a time, until one is refused.
    expect((await save(s, urls(100, "first"))).status).toBe(200);
    expect(await save(s, urls(100, "second"))).toMatchObject({ status: 403, data: { code: "plan-limit", limit: { meter: "links", max: 100, left: 0, needed: 100 } } });
    expect(await used(s)).toMatchObject({ links: 100, saved: 100 });
    // Nor does it come back by emptying the library.
    await s.runQueued();
    await s.api("/links/delete", "POST", { ids: (s.db.query("SELECT id FROM links").all() as { id: string }[]).map((l) => l.id) });
    expect((await save(s, urls(1, "again"))).status).toBe(403);
  });

  test("one larger than the month is refused whole, and what fits can be sent instead", async () => {
    const s = await start();
    use(s.db, s.userId, "links", 40);
    expect((await save(s, urls(80, "first"))).data.limit).toMatchObject({ left: 60, needed: 80 });
    expect(count(s, "links")).toBe(0);
    expect((await save(s, urls(60, "first"))).status).toBe(200);
  });
});
