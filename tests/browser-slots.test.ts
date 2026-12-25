// Browser slots are handed to the next waiting job when one frees, and an event wakes it (FAC-167). The real API, queue
// consumer, LinkWorkflow, extraction handler and cron run over in-memory D1 and a virtual clock; pages are fakes that
// take 8 s, and no provider is called.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { fakes, resetClock, setup } from "./worker-harness";
import { testSession } from "./support/auth.test-instance";
import { client } from "./support/env";
import { virtualWorkflows, type Delivery } from "./support/virtual-workflows";
import { deleteOwnAccount } from "../worker/delete-account";

afterAll(resetClock);
// A test that times out goes on moving the clock it shares with the next one, which then fails too.
setDefaultTimeout(30_000);

const PAGE_MS = 8_000, MINUTE = 60_000;
const running = "status IN ('queued','running','waiting')";

async function start(options: { slots?: number; vars?: Record<string, string>; engine?: Parameters<typeof virtualWorkflows>[1] } = {}) {
  const s = await setup();
  Object.assign(s.env as object, { BROWSER_CONCURRENCY: String(options.slots ?? 2), ...options.vars });
  const flow = virtualWorkflows(s, options.engine);
  // Which page is being read, when each read started and ended, and how many were read at once.
  const reads: { url: string; from: number; to: number }[] = [];
  let peak = 0;
  const pages = { ms: PAGE_MS };
  fakes.onContent = async () => {
    // The fake adapter is not told the URL, but only a job in its content step reads: match it by its label.
    const row = s.db.query<{ url: string }, []>(`SELECT l.url FROM jobs j JOIN links l ON l.id=j.link_id WHERE j.status='running' AND j.step='Extracting content' ORDER BY j.attempt_started_at DESC, j.rowid DESC`).all()
      .find((r) => !reads.some((x) => x.url === r.url && x.to === Infinity));
    const read = { url: row?.url ?? "?", from: flow.now(), to: Infinity };
    reads.push(read);
    // A page whose job was cancelled goes on in this fake, where the platform stops it: only running jobs count.
    const live = (url: string) => !!s.db.query("SELECT 1 FROM jobs j JOIN links l ON l.id=j.link_id WHERE l.url=? AND j.status='running'").get(url);
    peak = Math.max(peak, reads.filter((r) => r.to === Infinity && live(r.url)).length);
    await flow.wait(pages.ms);
    read.to = flow.now();
  };
  const one = <T>(sql: string, ...params: string[]) => s.db.query(sql).get(...params) as T;
  const count = (sql: string, ...params: string[]) => one<{ n: number }>(`SELECT count(*) n FROM ${sql}`, ...params).n;
  const urls = (n: number, prefix = "p") => Array.from({ length: n }, (_, i) => `https://${prefix}${i}.example/a`);
  const save = async (list: string[]) => {
    const { status, data } = await s.api("/import", "POST", { urls: list });
    if (status >= 300) throw new Error(`import ${status} ${JSON.stringify(data)}`);
    return list;
  };
  // The account and the page of each slot given, in the order D1 gave them. Two slots given at once start reading in any order.
  s.db.exec(`CREATE TABLE test_grants(n INTEGER PRIMARY KEY, who TEXT, url TEXT); CREATE TRIGGER test_grant AFTER INSERT ON provider_leases BEGIN
    INSERT INTO test_grants(who,url) SELECT u.email,l.url FROM jobs j JOIN batches b ON b.id=j.batch_id JOIN user u ON u.id=b.user_id JOIN links l ON l.id=j.link_id WHERE j.id=NEW.job_id; END`);
  const grants = () => s.db.query<{ who: string; url: string }, []>("SELECT who,url FROM test_grants ORDER BY n").all().map((r) => ({ who: r.who.split("@")[0]!.replace("lifecycle", "ana"), url: r.url }));
  /** Another account, and how it saves links. */
  const account = async (name: string) => {
    const { cookie } = await testSession(s.env, `${name}@example.test`);
    return async (list: string[]) => {
      const saved = await client(s.env, "http://localhost")("/api/import", { cookie, origin: "http://localhost", body: { urls: list } });
      if (saved.status >= 300) throw new Error(`import ${saved.status}`);
      return list;
    };
  };
  /** How many times each job looked for its slot. */
  const looks = () => [...flow.instances.values()].map((i) => [...i.stored.keys()].filter((k) => k.startsWith("do:take-slot")).length);
  const job = (url: string) => one<{ id: string; status: string; step: string; link_id: string; batch_id: string }>("SELECT j.* FROM jobs j JOIN links l ON l.id=j.link_id WHERE l.url=? ORDER BY j.rowid DESC LIMIT 1", url);
  const holds = (url: string) => count("provider_leases WHERE job_id=?", job(url).id) === 1;
  const waits = (url: string) => job(url).step === "Waiting for Browser slot" && flow.instances.get(job(url).id)?.status === "waiting";
  const idle = () => count(`jobs WHERE ${running}`) === 0 && [...flow.instances.values()].every((i) => !["running", "waiting"].includes(i.status));
  /** Nothing is left behind: no job, workflow, slot or place in line. */
  const finish = async (maxMs?: number) => {
    await flow.until(idle, maxMs);
    expect({ leases: count("provider_leases"), waiters: count("provider_waiters") }).toEqual({ leases: 0, waiters: 0 });
  };
  return { s, flow, reads, pages, peak: () => peak, count, urls, save, account, grants, looks, job, holds, waits, finish };
}

const readOf = (reads: { url: string; from: number; to: number }[], url: string) => reads.filter((r) => r.url === url);

test("a freed slot goes to the next job in line at once, without anyone asking for it on a timer", async () => {
  const t = await start({ slots: 1 });
  const list = await t.save(t.urls(6));
  await t.finish();
  expect(t.count("jobs WHERE status='done'")).toBe(6);
  expect(t.peak()).toBe(1);
  expect(t.flow.counts.sleep).toBe(0);
  // One look when it arrives and one when it is woken, however long the wait was.
  expect(Math.max(...t.looks())).toBe(2);
  // Between two pages there are only the steps that save one and prepare the next, never a poll cycle on top.
  const gaps = t.reads.slice(1).map((r, i) => r.from - t.reads[i]!.to);
  expect(Math.max(...gaps)).toBeLessThan(2_000);
  expect(t.reads.map((r) => r.url)).toEqual(list);
});

test("jobs get their slot in the order they started waiting, across batches", async () => {
  const t = await start({ slots: 2 });
  const first = await t.save(t.urls(6, "first"));
  await t.flow.until(() => first.slice(2).every(t.waits));
  const second = await t.save(t.urls(4, "second"));
  await t.finish();
  const order = t.reads.map((r) => r.url);
  expect(order.slice(0, 6).sort()).toEqual([...first].sort());
  expect(order.slice(6).sort()).toEqual([...second].sort());
  expect(t.peak()).toBe(2);
  expect(t.reads).toHaveLength(10);
});

/** Whose page it was, from the URLs these tests use: https://<account><n>.example/a. */
const owners = (reads: { url: string }[]) => reads.map((r) => /\/\/([a-z]+)/.exec(r.url)![1]!);

/**
 * These links in the order they were saved, without the two that found both slots free. The queue delivers batches of
 * 10 side by side, so those two are the first of each batch.
 */
const inLine = (given: { url: string }[], list: string[]) => list.filter((u) => !given.slice(0, 2).some((r) => r.url === u));

test("accounts take turns, and each one's links go in the order they arrived", async () => {
  const t = await start({ slots: 1 });
  const ana = await t.save(t.urls(6, "ana"));
  await t.flow.until(() => ana.slice(1).every(t.waits));
  const bob = await (await t.account("bob"))(t.urls(3, "bob"));
  await t.finish();
  // Ana had the slot when Bob arrived and was already next, so Bob's first link waits for that one page.
  expect(owners(t.reads)).toEqual(["ana", "ana", "bob", "ana", "bob", "ana", "bob", "ana", "ana"]);
  expect(t.reads.map((r) => r.url).filter((u) => u.includes("ana"))).toEqual(ana);
  expect(t.reads.map((r) => r.url).filter((u) => u.includes("bob"))).toEqual(bob);
});

test("one link saved during another account's import does not wait for the import", async () => {
  const t = await start({ slots: 2 });
  const ana = await t.save(t.urls(40, "ana"));
  await t.flow.advance(30_000);
  const at = t.flow.now();
  const [bob] = await (await t.account("bob"))(["https://bob.example/a"]) as [string];
  await t.flow.until(() => t.job(bob).status === "done", MINUTE);
  expect(readOf(t.reads, bob)[0]!.from - at).toBeLessThan(2 * PAGE_MS + 2_000);
  expect(t.job(ana[39]!).status).toBe("running");
  await t.finish();
  expect(t.grants().map((g) => g.url).filter((u) => u.includes("ana")).slice(2)).toEqual(inLine(t.grants(), ana));
});

test("while several accounts wait, none gets more than one turn ahead of another, batch after batch", async () => {
  const t = await start({ slots: 2 });
  const names = ["ana", "bob", "cruz"], save: Record<string, (list: string[]) => Promise<string[]>> = { ana: t.save, bob: await t.account("bob"), cruz: await t.account("cruz") };
  const saved: Record<string, string[]> = { ana: [], bob: [], cruz: [] };
  const more = async (name: string, n: number) => { saved[name]!.push(...await save[name]!(t.urls(n, `${name}b${saved[name]!.length}x`))); };
  for (const name of names) await more(name, name === "ana" ? 12 : 4);
  await t.flow.until(() => names.every((n) => saved[n]!.filter((u) => t.waits(u) || t.job(u).status === "done").length >= saved[n]!.length - 2));
  await t.flow.advance(20_000);
  for (const name of ["cruz", "ana", "bob"]) await more(name, 3);
  await t.finish();
  const order = t.grants().map((g) => g.who);
  // From when all three wait (the first pages are read while the rest arrive) until one runs out.
  for (let from = 2; from < 20; from++) for (let to = from + 1; to <= 20; to++) {
    const turns = names.map((n) => order.slice(from, to).filter((o) => o === n).length);
    expect(Math.max(...turns) - Math.min(...turns)).toBeLessThanOrEqual(1);
  }
  for (const n of names) {
    const early = t.grants().slice(0, 2).map((g) => g.url), given = t.grants().filter((g) => g.who === n && !early.includes(g.url));
    expect(given.map((g) => g.url)).toEqual(inLine(t.grants(), saved[n]!));
  }
});

test("an account that leaves and comes back gets no extra turns", async () => {
  const t = await start({ slots: 1 });
  const ana = await t.save(t.urls(10, "ana"));
  await t.flow.until(() => ana.slice(1).every(t.waits));
  const save = await t.account("bob");
  // Bob saves the next link as soon as the last one is done, so he is out of the line in between.
  for (let i = 0; i < 4; i++) {
    const [url] = await save([`https://bob${i}.example/a`]) as [string];
    await t.flow.until(() => t.job(url).status === "done", MINUTE);
  }
  await t.finish();
  expect(owners(t.reads).join(" ")).not.toContain("bob bob");
  expect(t.reads.map((r) => r.url).filter((u) => u.includes("ana"))).toEqual(ana);
});

test("a stream of new accounts does not starve the one that was waiting", async () => {
  const t = await start({ slots: 1 });
  const ana = await t.save(t.urls(4, "ana"));
  await t.flow.until(() => ana.slice(1).every(t.waits));
  // Two accounts nobody saw before arrive for every page read.
  for (let i = 0; i < 8; i++) {
    for (const name of [`new${i}a`, `new${i}b`]) await (await t.account(name))([`https://${name}.example/a`]);
    const read = t.reads.length;
    await t.flow.until(() => t.reads.length > read, MINUTE);
  }
  const order = owners(t.reads);
  expect(order.filter((o) => o === "ana").length).toBeGreaterThanOrEqual(3);
  await t.finish();
  expect(t.count("jobs WHERE status='done'")).toBe(20);
});

test("cancelling its next link does not cost an account its turn", async () => {
  const t = await start({ slots: 1 });
  const ana = await t.save(t.urls(4, "ana"));
  await t.flow.until(() => ana.slice(1).every(t.waits));
  const bob = await (await t.account("bob"))(t.urls(3, "bob"));
  await t.flow.until(() => t.reads.length === 3 && bob.slice(1).every(t.waits));
  expect(owners(t.reads)).toEqual(["ana", "ana", "bob"]);
  expect((await t.s.api(`/jobs/${t.job(ana[2]!).id}`, "DELETE")).status).toBe(200);
  await t.finish();
  expect(t.reads.slice(3).map((r) => r.url)).toEqual([ana[3]!, bob[1]!, bob[2]!]);
});

test("an account whose sites are all full lets the others pass and keeps its turn", async () => {
  const t = await start({ slots: 2, vars: { BROWSER_SITE_CONCURRENCY: "1" } });
  const same = Array.from({ length: 4 }, (_, i) => `https://ana.example/${i}`);
  await t.save(same);
  await t.flow.until(() => same.slice(1).every(t.waits));
  const bob = await (await t.account("bob"))(t.urls(4, "bob"));
  await t.finish();
  const pages = t.reads.filter((r) => r.url.includes("ana"));
  expect(pages.map((r) => r.url)).toEqual(same);
  // One page of the site at a time, one right after the other: its turn did not go to the back while it was blocked.
  for (let i = 1; i < pages.length; i++) expect(pages[i]!.from - pages[i - 1]!.to).toBeLessThan(PAGE_MS + 2_000);
  expect(t.reads.map((r) => r.url).filter((u) => u.includes("bob"))).toEqual(bob);
});

test("a link that failed and is retried goes behind the links its account already had in line", async () => {
  const t = await start({ slots: 1 });
  fakes.content = [{ throws: "fetch failed" }, { throws: "fetch failed" }, { markdown: "# page" }];
  const ana = await t.save(t.urls(4, "ana"));
  await t.flow.until(() => t.job(ana[0]!).status === "failed" && ana.slice(2).every(t.waits), 2 * MINUTE);
  const retry = await t.s.api(`/links/${t.job(ana[0]!).link_id}/retry`, "POST", { step: "content" });
  expect(retry.status).toBeLessThan(300);
  await t.finish();
  expect(t.reads.map((r) => r.url)).toEqual([ana[0]!, ana[0]!, ana[1]!, ana[2]!, ana[3]!, ana[0]!]);
});

test("nothing is kept about the turns of accounts that are not waiting", async () => {
  const t = await start({ slots: 1 });
  await t.save(t.urls(3, "ana"));
  await (await t.account("bob"))(t.urls(2, "bob"));
  await t.flow.until(() => t.count("provider_turns") === 2);
  await t.finish();
  await t.flow.advance(6 * MINUTE);
  expect(t.count("provider_turns")).toBe(0);
});

test("a slot the previous Worker frees without telling anyone is found by the next job in seconds", async () => {
  const t = await start({ slots: 1, engine: { cronMs: null } });
  const [a, b] = await t.save(t.urls(3)) as [string, string, string];
  await t.flow.until(() => t.reads.length === 1 && t.waits(b));
  // While a deploy finishes, a Workflow still on the previous version deletes its slot and that is all it does.
  t.flow.kill(t.job(a).id);
  t.s.db.query("DELETE FROM provider_leases WHERE job_id=?").run(t.job(a).id);
  t.s.db.query("UPDATE jobs SET status='done',step='Done' WHERE id=?").run(t.job(a).id);
  const at = t.flow.now();
  await t.flow.until(() => readOf(t.reads, b).length === 1, MINUTE);
  expect(readOf(t.reads, b)[0]!.from - at).toBeLessThan(20_000);
  await t.finish();
});

test("a slot freed between a job's look and its wait still wakes it", async () => {
  // Storing a step takes 5 s, so the only slot frees after the second job found it taken and before it listens.
  const t = await start({ slots: 1, engine: { stepMs: 5_000, cronMs: null } });
  const [a, b] = await t.save(t.urls(2)) as [string, string];
  let early = false;
  t.flow.hooks.onEvent = (id) => { early ||= id === t.job(b).id && t.flow.instances.get(id)!.status === "running"; return "once"; };
  // The first job is cancelled in that gap.
  await t.flow.until(() => t.job(b).step === "Waiting for Browser slot");
  expect(t.flow.instances.get(t.job(b).id)!.status).toBe("running");
  expect((await t.s.api(`/jobs/${t.job(a).id}`, "DELETE")).status).toBe(200);
  await t.flow.until(() => t.job(b).status === "done", 2 * MINUTE);
  expect(early).toBe(true);
  expect(readOf(t.reads, b)).toHaveLength(1);
});

for (const fate of ["lost", "refused"] as const) {
  test(`an event that is ${fate} is sent again by the next job that frees a slot`, async () => {
    const t = await start({ slots: 2, engine: { cronMs: null } });
    const list = await t.save(t.urls(12));
    let victim: string | undefined, since = 0;
    t.flow.hooks.onEvent = (id) => {
      if (victim) return "once";
      victim = id;
      since = t.flow.now();
      return fate;
    };
    await t.finish();
    const [read] = readOf(t.reads, list.find((u) => t.job(u).id === victim)!);
    expect(read!.from - since).toBeLessThan(PAGE_MS + 3_000);
    expect(t.count("jobs WHERE status='done'")).toBe(12);
    expect(t.reads).toHaveLength(12);
    expect(t.peak()).toBe(2);
  });

  test(`with nothing else running, a job whose event is ${fate} finds its slot on its own`, async () => {
    const t = await start({ slots: 1, engine: { cronMs: null } });
    const [, b] = await t.save(t.urls(3)) as [string, string, string];
    let first = true;
    t.flow.hooks.onEvent = () => (first ? (first = false, fate) : "once");
    await t.flow.until(() => !first);
    const since = t.flow.now();
    // The slot is the job's own meanwhile: nobody else takes it.
    expect(t.holds(b)).toBe(true);
    await t.finish(2 * MINUTE);
    expect(readOf(t.reads, b)[0]!.from - since).toBeLessThan(20_000);
    expect(t.reads.map((r) => r.url)).toEqual(t.urls(3));
  });
}

for (const fate of ["lost", "refused", "late"] as const) for (const cronMs of [null, 5 * MINUTE]) {
  test(`with every event ${fate} and the cron ${cronMs ? "running" : "stopped"}, the line keeps moving in order`, async () => {
    const t = await start({ slots: 2, engine: { cronMs } });
    const list = await t.save(t.urls(12));
    t.flow.hooks.onEvent = () => fate;
    // The same 12 pages take about a minute with events. Without this recovery they took 75.
    await t.finish(3 * MINUTE);
    expect(t.count("jobs WHERE status='done'")).toBe(12);
    expect(t.grants().map((g) => g.url).slice(2)).toEqual(inLine(t.grants(), list));
    expect(t.peak()).toBe(2);
    expect(Math.max(...t.looks())).toBeLessThanOrEqual(5);
  });
}

test("with every event lost, a long line takes a few looks per job and at most three times as long", async () => {
  const run = async (fate: Delivery) => {
    const t = await start({ slots: 2 });
    t.flow.hooks.onEvent = () => fate;
    await t.save(t.urls(40));
    await t.finish(60 * MINUTE);
    expect(t.count("jobs WHERE status='done'")).toBe(40);
    expect(t.reads).toHaveLength(40);
    expect(t.peak()).toBe(2);
    return { ms: Math.max(...t.reads.map((r) => r.to)), looks: t.looks().reduce((a, b) => a + b, 0) / 40 };
  };
  const healthy = await run("once"), lost = await run("lost");
  expect(healthy.looks).toBeLessThan(3);
  expect(lost.looks).toBeLessThan(6);
  expect(lost.ms).toBeLessThan(3 * healthy.ms);
});

test("when the line ahead is cancelled and no event arrives, the last job still uses the slot it was given", async () => {
  const t = await start({ slots: 1, engine: { cronMs: null } });
  const list = await t.save(t.urls(80));
  const [last] = await t.save(["https://last.example/a"]) as [string];
  await t.flow.until(() => [...list.slice(3), last].every(t.waits));
  t.flow.hooks.onEvent = () => "lost";
  // It is about to sleep for as long as a job ever does, and everything ahead of it goes away.
  expect((await t.s.api(`/batches/${t.job(list[0]!).batch_id}`, "DELETE")).status).toBe(200);
  await t.flow.until(() => t.holds(last), MINUTE);
  const given = t.flow.now();
  await t.finish(10 * MINUTE);
  expect(readOf(t.reads, last)[0]!.from - given).toBeLessThan(4 * MINUTE + 3_000);
  expect(t.job(last).status).toBe("done");
});

test("a page that takes minutes does not make the jobs behind it poll", async () => {
  const t = await start({ slots: 1 });
  t.pages.ms = 4 * MINUTE;
  await t.save(t.urls(12));
  await t.flow.until(() => t.reads.length === 1);
  await t.flow.advance(3 * MINUTE);
  // 11 jobs waited 3 minutes. Polling every 2 s made 90 looks each.
  expect(t.looks().reduce((a, b) => a + b, 0)).toBeLessThan(60);
});

test("repeated and stale events neither run a page twice nor go over the limit", async () => {
  const t = await start({ slots: 2 });
  const list = await t.save(t.urls(8));
  t.flow.hooks.onEvent = () => "twice";
  await t.flow.until(() => list.slice(2).every(t.waits));
  // An event nobody's slot is behind: the job looks, finds none, and waits again in its place.
  const last = t.job(list[7]!).id;
  await (await t.s.env.PROCESS_LINK.get(last)).sendEvent({ type: "slot-ready", payload: {} });
  await t.finish();
  expect(t.count("jobs WHERE status='done'")).toBe(8);
  expect(t.reads.map((r) => r.url).sort()).toEqual([...list].sort());
  // It did not jump the line: the last two pages are the last two saved.
  expect(t.reads.slice(-2).map((r) => r.url).sort()).toEqual(list.slice(-2));
  expect(t.peak()).toBe(2);
});

test("cancelling a waiting job takes it out of the line", async () => {
  const t = await start({ slots: 1 });
  const [a, b, c] = await t.save(t.urls(3)) as [string, string, string];
  await t.flow.until(() => t.waits(b) && t.waits(c));
  expect((await t.s.api(`/jobs/${t.job(b).id}`, "DELETE")).status).toBe(200);
  await t.finish();
  expect(t.job(b)).toMatchObject({ status: "failed", step: "Cancelled" });
  expect(t.reads.map((r) => r.url)).toEqual([a, c]);
  expect(t.reads[1]!.from - t.reads[0]!.to).toBeLessThan(2_000);
});

test("cancelling the job in a slot gives the slot to the next one at once", async () => {
  const t = await start({ slots: 1, engine: { cronMs: null } });
  const [a, b] = await t.save(t.urls(2)) as [string, string];
  await t.flow.until(() => t.reads.length === 1 && t.waits(b));
  expect((await t.s.api(`/jobs/${t.job(a).id}`, "DELETE")).status).toBe(200);
  const at = t.flow.now();
  await t.flow.until(() => readOf(t.reads, b).length === 1, MINUTE);
  expect(readOf(t.reads, b)[0]!.from - at).toBeLessThan(2_000);
  await t.finish();
  expect(t.job(a)).toMatchObject({ status: "failed", step: "Cancelled" });
  expect(t.job(b).status).toBe("done");
});

test("cancelling a job that was just handed the slot passes it on", async () => {
  const t = await start({ slots: 1, engine: { cronMs: null } });
  const [, b, c] = await t.save(t.urls(3)) as [string, string, string];
  t.flow.hooks.onEvent = (id) => (id === t.job(b).id ? "lost" : "once");
  await t.flow.until(() => t.holds(b));
  expect((await t.s.api(`/jobs/${t.job(b).id}`, "DELETE")).status).toBe(200);
  await t.flow.until(() => t.job(c).status === "done", MINUTE);
  await t.finish();
  expect(readOf(t.reads, b)).toHaveLength(0);
});

test("cancelling a batch ends its waiting workflows now, not when their wait runs out", async () => {
  const t = await start({ slots: 1, engine: { cronMs: null } });
  const list = await t.save(t.urls(5));
  const other = await t.save(["https://other.example/a"]);
  await t.flow.until(() => [...list.slice(1), ...other].every(t.waits));
  const { data } = await t.s.api(`/batches/${t.job(list[0]!).batch_id}`, "DELETE");
  expect(data.cancelled).toBe(4);
  const at = t.flow.now();
  await t.flow.until(() => list.slice(1).every((u) => t.flow.instances.get(t.job(u).id)!.status !== "waiting"), MINUTE);
  expect(t.flow.now() - at).toBeLessThan(5_000);
  await t.finish();
  // The page already being read finishes, and the other batch goes next.
  expect(t.reads.map((r) => r.url)).toEqual([list[0]!, other[0]!]);
});

for (const fate of ["once", "lost"] as const) {
  test(`cancelling a batch includes the job that was handed a slot and has not started (its event ${fate === "once" ? "on its way" : "lost"})`, async () => {
    const t = await start({ slots: 1, engine: { cronMs: null } });
    const list = await t.save(t.urls(4));
    await t.flow.until(() => list.slice(1).every(t.waits));
    const [other] = await t.save(["https://other.example/a"]) as [string];
    t.flow.hooks.onEvent = (id) => (list.some((url) => t.job(url).id === id) ? fate : "once");
    await t.flow.until(() => t.holds(list[1]!));
    expect(t.flow.instances.get(t.job(list[1]!).id)!.status).toBe("waiting");
    expect(t.waits(other)).toBe(true);
    const { data } = await t.s.api(`/batches/${t.job(list[1]!).batch_id}`, "DELETE");
    expect(data.cancelled).toBe(3);
    // The slot it had goes to the other batch at once.
    await t.flow.until(() => t.job(other).status === "done", MINUTE);
    await t.finish();
    expect(t.reads.map((r) => r.url)).toEqual([list[0]!, other]);
  });
}

test("a limit that is not a whole number still lets jobs run", async () => {
  const t = await start({ vars: { BROWSER_CONCURRENCY: "0.5" } });
  await t.save(t.urls(2));
  await t.finish();
  expect(t.peak()).toBe(1);
});

test("deleting links frees the slots they held and their places in line", async () => {
  const t = await start({ slots: 2, engine: { cronMs: null } });
  const list = await t.save(t.urls(5));
  await t.flow.until(() => t.reads.length === 2 && list.slice(2).every(t.waits));
  const ids = [list[0]!, list[1]!, list[2]!].map((u) => t.job(u).link_id);
  expect((await t.s.api("/links/delete", "POST", { ids })).status).toBeLessThan(300);
  const at = t.flow.now();
  await t.flow.until(() => t.job(list[3]!).status === "done" && t.job(list[4]!).status === "done", MINUTE);
  expect(Math.max(...[list[3]!, list[4]!].map((u) => readOf(t.reads, u)[0]!.from)) - at).toBeLessThan(2_000);
  await t.finish();
});

test("deleting an account gives the slots it held to the other accounts", async () => {
  const t = await start({ slots: 1, engine: { cronMs: null } });
  const [a] = await t.save(t.urls(1)) as [string];
  await t.flow.until(() => t.reads.length === 1);
  const [b] = await (await t.account("other"))(["https://other.example/a"]) as [string];
  const held = t.job(a).id;
  await t.flow.until(() => t.waits(b));
  await (await deleteOwnAccount(t.s.env, "secret", { id: t.s.userId, email: "lifecycle@example.test" })).cleanup;
  const at = t.flow.now();
  await t.flow.until(() => t.job(b).status === "done", MINUTE);
  expect(t.reads[1]!.from - at).toBeLessThan(2_000);
  expect(t.flow.instances.get(held)!.status).toBe("terminated");
  await t.finish();
});

test("a slot whose job settled without freeing it goes to the next one when its lease ends", async () => {
  const t = await start({ slots: 1 });
  const [a, b] = await t.save(t.urls(2)) as [string, string];
  await t.flow.until(() => t.reads.length === 1 && t.waits(b));
  // The engine drops the first job's instance mid-page: nothing of its code runs again, not even the release.
  t.flow.kill(t.job(a).id);
  await t.flow.until(() => t.job(a).status === "failed", 11 * MINUTE);
  const at = t.flow.now();
  await t.flow.until(() => t.job(b).status === "done", MINUTE);
  expect(readOf(t.reads, b)[0]!.from - at).toBeLessThan(1_000);
  await t.finish();
  expect(t.job(a)).toMatchObject({ status: "failed", step: "Interrupted" });
  expect(readOf(t.reads, a)).toHaveLength(1);
});

test("a job that arrives and finds a slot that ran out wakes the one it goes to", async () => {
  const t = await start({ slots: 1, engine: { cronMs: null } });
  const [a, b] = await t.save(t.urls(2)) as [string, string];
  await t.flow.until(() => t.reads.length === 1 && t.waits(b));
  t.flow.kill(t.job(a).id);
  await t.flow.advance(6 * MINUTE);
  const at = t.flow.now();
  const [c] = await t.save(["https://late.example/a"]) as [string];
  await t.flow.until(() => t.job(c).status === "done", MINUTE);
  expect(readOf(t.reads, b)[0]!.from - at).toBeLessThan(2_000);
  expect(t.reads.map((r) => r.url)).toEqual([a, b, c]);
});

test("a dead job at the head of the line does not keep the slot from the others", async () => {
  const t = await start({ slots: 1 });
  const list = await t.save(t.urls(4));
  await t.flow.until(() => list.slice(1).every(t.waits));
  // Its instance is gone and the platform can't say how it ended, so dispatch does not settle the job.
  const dead = t.job(list[1]!).id;
  t.flow.instances.get(dead)!.run++;
  t.flow.hooks.onEvent = (id) => (id === dead ? "lost" : "once");
  await t.flow.until(() => t.job(list[2]!).status === "done" && t.job(list[3]!).status === "done", 12 * MINUTE);
  expect(t.job(list[1]!).status).toBe("running");
  expect(readOf(t.reads, list[1]!)).toHaveLength(0);
});

test("a dead job that waits costs one slot once, not one every time its turn comes", async () => {
  const t = await start({ slots: 1 });
  const list = await t.save(t.urls(3));
  await t.flow.until(() => list.slice(1).every(t.waits));
  // Its instance is gone and the platform never says so.
  const dead = list[1]!;
  t.flow.instances.get(t.job(dead).id)!.run++;
  for (let i = 0; i < 6; i++) {
    await t.flow.advance(5 * MINUTE);
    await t.save([`https://later${i}.example/a`]);
  }
  await t.flow.until(() => t.count("jobs WHERE status='done'") === 8, 10 * MINUTE);
  expect(t.grants().filter((g) => g.url === dead)).toHaveLength(1);
});

test("a job that looks after its slot ran out, and nobody took it, uses it", async () => {
  const t = await start({ slots: 1, engine: { cronMs: null } });
  const [a, b] = await t.save(t.urls(2)) as [string, string];
  await t.flow.until(() => t.reads.length === 1 && t.waits(b));
  // The engine is down for this instance while it is given the slot and until after the slot ran out.
  t.flow.instances.get(t.job(b).id)!.run++;
  await t.flow.until(() => t.job(a).status === "done");
  await t.flow.advance(6 * MINUTE);
  const at = t.flow.now();
  t.flow.restart(t.job(b).id);
  await t.flow.until(() => t.job(b).status === "done", MINUTE);
  expect(readOf(t.reads, b)[0]!.from - at).toBeLessThan(5_000);
  expect(t.grants().filter((g) => g.url === b)).toHaveLength(1);
  await t.finish();
});

test("the cron drops the place of a job the previous Worker cancelled and terminated", async () => {
  const t = await start({ slots: 1 });
  t.pages.ms = 10 * MINUTE;
  const [, b] = await t.save(t.urls(2)) as [string, string];
  await t.flow.until(() => t.waits(b));
  t.s.db.query("UPDATE jobs SET status='failed',step='Cancelled' WHERE id=?").run(t.job(b).id);
  await (await t.s.env.PROCESS_LINK.get(t.job(b).id)).terminate();
  await t.flow.advance(6 * MINUTE);
  expect(t.count("provider_waiters")).toBe(0);
});

test("a page that is retried keeps its slot until it ends, and a failure passes it on", async () => {
  const t = await start({ slots: 1 });
  fakes.content = [{ throws: "fetch failed" }, { throws: "fetch failed" }, { markdown: "# page" }];
  const [a, b] = await t.save(t.urls(2)) as [string, string];
  await t.finish();
  expect(t.reads.map((r) => r.url)).toEqual([a, a, b]);
  expect(t.peak()).toBe(1);
  expect(t.job(a).status).toBe("failed");
  expect(t.job(b).status).toBe("done");
  expect(t.reads[2]!.from - t.reads[1]!.to).toBeLessThan(3_000);
});

test("restarting every workflow while it waits loses no place, slot or event", async () => {
  const t = await start({ slots: 2 });
  const list = await t.save(t.urls(8));
  await t.flow.until(() => list.slice(2).every(t.waits));
  for (const id of t.flow.instances.keys()) t.flow.restart(id);
  await t.finish();
  expect(t.count("jobs WHERE status='done'")).toBe(8);
  expect(t.peak()).toBe(2);
  // A page that was being read when its engine restarted is read again, as any interrupted step is. No other is.
  for (const url of list.slice(2)) expect(readOf(t.reads, url)).toHaveLength(1);
});

for (const step of ["take-slot-0", "take-slot-1", "release-provider-slot"]) {
  test(`a restart after ${step} wrote to D1 and before the engine stored it repeats it safely`, async () => {
    const t = await start({ slots: 1, engine: { cronMs: null } });
    const list = await t.save(t.urls(4));
    const crashed = new Set<string>();
    t.flow.hooks.onCommit = (id, name) => {
      if (name !== step || crashed.has(id)) return;
      crashed.add(id);
      t.flow.restart(id);
    };
    await t.finish(5 * MINUTE);
    expect(crashed.size).toBeGreaterThanOrEqual(3);
    expect(t.reads.map((r) => r.url)).toEqual(list);
    expect(t.count("jobs WHERE status='done'")).toBe(4);
  });
}

for (const [what, sql] of [["taking", /^INSERT OR IGNORE INTO provider_waiters/], ["releasing", /^DELETE FROM provider_leases WHERE job_id=/]] as const) {
  test(`D1 failing while ${what} a slot delays the job and loses nothing`, async () => {
    const t = await start({ slots: 1 });
    const list = await t.save(t.urls(3));
    fakes.failSqlOnce = sql;
    await t.finish();
    expect(fakes.failSqlOnce).toBeUndefined();
    expect(t.count("jobs WHERE status='done'")).toBe(3);
    expect(t.reads.map((r) => r.url).sort()).toEqual([...list].sort());
  });
}

test("a job the previous Worker cancelled, which knows nothing of the line, is passed over", async () => {
  const t = await start({ slots: 1 });
  const [a, b, c] = await t.save(t.urls(3)) as [string, string, string];
  await t.flow.until(() => t.waits(b) && t.waits(c));
  // While a deploy finishes, the previous version still answers requests: it settles the job and leaves its place.
  t.s.db.query("UPDATE jobs SET status='failed',step='Cancelled' WHERE id=?").run(t.job(b).id);
  await t.finish();
  expect(t.reads.map((r) => r.url)).toEqual([a, c]);
  expect(t.reads[1]!.from - t.reads[0]!.to).toBeLessThan(2_000);
});

test("a job that was polling when the new code arrived joins the line", async () => {
  const t = await start({ slots: 1 });
  const [a, b, c] = await t.save(t.urls(3)) as [string, string, string];
  // What a Workflow from before the change stored: it looked once, found no slot and was in its 2 s sleep.
  t.flow.hooks.onCommit = (id, name) => {
    if (name !== "load-job" || id !== t.job(b).id) return;
    const { stored } = t.flow.instances.get(id)!;
    stored.set("do:provider-slot-0", { value: false }).set("do:waiting-label-0", { value: undefined }).set("sleep:waiting-for-slot-0", { value: undefined });
  };
  await t.finish();
  expect(t.reads.map((r) => r.url).sort()).toEqual([a, b, c]);
  expect(t.peak()).toBe(1);
});

test("a site at its limit lets other sites pass, and gets its turn when its slot frees", async () => {
  const google = Array.from({ length: 5 }, (_, i) => `https://www.google.com/search?q=${i}`);
  const others = ["https://one.example/a", "https://two.example/a", "https://three.example/a"];
  const both = async (vars: Record<string, string>) => {
    const t = await start({ slots: 2, vars });
    let slots = 0;
    t.flow.hooks.onCommit = () => { slots = Math.max(slots, t.count("provider_leases p JOIN jobs j ON j.id=p.job_id JOIN links l ON l.id=j.link_id WHERE l.domain='www.google.com'")); };
    await t.save([...google, ...others]);
    await t.finish();
    expect(t.count("jobs WHERE status='done'")).toBe(8);
    expect(t.peak()).toBe(2);
    const site = t.reads.filter((r) => r.url.includes("google"));
    expect(slots).toBe(vars.BROWSER_SITE_CONCURRENCY ? 1 : 2);
    return { at_once: Math.max(...site.map((r) => site.filter((x) => x.from <= r.from && x.to > r.from).length)), start: t.reads.slice(0, 4).map((r) => (r.url.includes("google") ? "google" : "other")).join(" ") };
  };
  // Unset, the default: first come, first served, as many of a site as there are slots.
  expect(await both({})).toEqual({ at_once: 2, start: "google google google google" });
  const limited = await both({ BROWSER_SITE_CONCURRENCY: "1" });
  expect(limited.at_once).toBe(1);
  expect(limited.start).toContain("other");
});

test("each page is billed once, whatever happens to the events and the workflows that wait", async () => {
  const t = await start({ slots: 2 });
  const opened: string[] = [];
  let refused = false;
  // The real adapter and its metering, against this answer from Browser Rendering.
  fakes.browser = async (_action, { url }) => {
    opened.push(url);
    await t.flow.wait(PAGE_MS);
    const limited = !refused && url.includes("p3");
    refused ||= limited;
    const body = limited ? { success: true, result: "", meta: { status: 429, headers: { "retry-after": "8" } } } : { success: true, result: "# Page" };
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json", "x-browser-ms-used": "8000" } });
  };
  const fates: Delivery[] = ["twice", "lost", "late", "refused"];
  let n = 0;
  t.flow.hooks.onEvent = () => fates[n++ % fates.length]!;
  // A public address needs no DNS, so nothing leaves the machine.
  const list = await t.save(Array.from({ length: 10 }, (_, i) => `https://93.184.216.34/p${i}`));
  await t.flow.until(() => opened.length === 4);
  // Every workflow that waits, or that was handed a slot and has not opened its page, loses its memory.
  for (const url of list) if (!opened.includes(url)) t.flow.restart(t.job(url).id);
  await t.finish(10 * MINUTE);
  expect(t.count("jobs WHERE status='done'")).toBe(10);
  // The rate-limited page is read again, inside its own retries. Nothing else is.
  const calls = (url: string) => (url.includes("p3") ? 2 : 1);
  for (const url of list) {
    expect(opened.filter((u) => u === url)).toHaveLength(calls(url));
    expect(t.count("usage_events WHERE job_id=? AND service='browser-markdown'", t.job(url).id)).toBe(calls(url));
  }
});

// Everything at once, repeatable from its seed.
for (let seed = 1; seed <= 12; seed++) {
  test(`lost, repeated and refused events, restarts and cancels in any order (seed ${seed})`, async () => {
    let x = seed * 2654435761 >>> 0;
    const random = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 2 ** 32; };
    const t = await start({ slots: 2 });
    const list = await t.save(t.urls(15, "ana"));
    const fates: Delivery[] = ["once", "once", "twice", "late", "lost", "refused"];
    t.flow.hooks.onEvent = () => fates[Math.floor(random() * fates.length)]!;
    const restarted = new Set<string>(), cancelled = new Set<string>();
    t.flow.hooks.onCommit = (id, step) => {
      // Two steps this change does not touch are left out: a page is read again when its own step is interrupted, and
      // load-job can't be repeated once it wrote that the job is running (the cron then settles it as interrupted).
      if (step !== "extract-content" && step !== "load-job" && random() < 0.03 && !restarted.has(`${id}${step}`)) { restarted.add(`${id}${step}`); t.flow.restart(id); }
    };
    for (let i = 0; i < 5; i++) {
      await t.flow.advance(Math.floor(random() * 20_000));
      if (i < 3) list.push(...await (await t.account(`other${i}`))(t.urls(1 + Math.floor(random() * 6), `other${i}x`)));
      const url = list[Math.floor(random() * list.length)]!;
      if ((await t.s.api(`/jobs/${t.job(url).id}`, "DELETE")).status === 200) cancelled.add(url);
    }
    await t.finish(30 * MINUTE);
    expect(t.peak()).toBeLessThanOrEqual(2);
    for (const url of list) {
      expect(t.job(url)).toMatchObject(cancelled.has(url) ? { status: "failed", step: "Cancelled" } : { status: "done" });
      expect(readOf(t.reads, url).length).toBeLessThanOrEqual(1);
      if (!cancelled.has(url)) expect(readOf(t.reads, url)).toHaveLength(1);
    }
  });
}
