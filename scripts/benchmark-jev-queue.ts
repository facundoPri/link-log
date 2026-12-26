// Offline queue benchmark. Run with bun --preload ./tests/setup.ts scripts/benchmark-jev-queue.ts [D1-delay-ms]
// Seed already queued jobs so import time, plan limits and extraction do not affect the comparison.
import assert from "node:assert/strict";
import { setup, resetClock } from "../tests/worker-harness";

const delay = Number(process.argv[2] ?? 0);
async function measure(n: number, long: boolean, faults: boolean) {
  const s = await setup();
  const { db, env, userId, jevSent } = s;
  env.ALLOW_FIXTURE_JEV = "1";
  const tags = Array.from({ length: 6 }, (_, i) => ({ id: "t" + i, name: "Topic " + i, description: "", threshold: 0.8, version: 1 }));
  for (const tag of tags)
    db.query("INSERT INTO tags(id,user_id,name,description,threshold,version) VALUES(?,?,?,'',0.8,1)").run(tag.id, userId, tag.name);
  const now = new Date().toISOString();
  const batchSize = 100; // Match submitInChunks in src/batches.ts.
  const text = "Synthetic document. ".repeat(long ? 1500 : 50);
  for (let i = 0; i < n; i++) {
    const batch = "b" + Math.floor(i / batchSize);
    if (i % batchSize === 0)
      db.query("INSERT INTO batches(id,user_id,kind,config,created_at) VALUES(?,?,'autotag',?,?)").run(batch, userId, JSON.stringify({ tags }), now);
    const url = "https://bench.example/" + i;
    db.query("INSERT INTO links(id,user_id,original_url,url,domain,title,created_at,content_key,content_state,status) VALUES(?,?,?,?,'bench.example','Example',?,?,'ready','ready')")
      .run("l" + i, userId, url, url, now, "k" + i);
    db.query("INSERT INTO jobs(id,batch_id,link_id,created_at) VALUES(?,?,?,?)").run("j" + i, batch, "l" + i, now);
    const marker = faults && i % 100 === 1 ? "fail" : i % 2 ? "yes" : "no";
    s.r2.set("k" + i, `jev:${marker} ${i} ${text}`);
    jevSent.push({ id: "m" + i, body: { id: "j" + i }, attempts: 1 });
  }
  if (faults) {
    assert.equal((await s.api("/jobs/j0", "DELETE")).status, 200);
    jevSent.push(...jevSent.map(m => ({ ...m, attempts: 2 })));
  }
  let trips = 0, calls = 0, first = 0;
  const trip = async (run: () => Promise<unknown>) => {
    trips++;
    if (delay) await Bun.sleep(delay);
    return run();
  };
  const real = env.DB;
  const wrap = (stmt: any): any => ({
    ...stmt,
    bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
    ...Object.fromEntries(["run", "all", "first", "raw"].map(name => [name, () => trip(() => stmt[name]())])),
  });
  Object.assign(env, { DB: { prepare: (sql: string) => wrap(real.prepare(sql)), batch: (list: D1PreparedStatement[]) => trip(() => real.batch(list)) } });
  const log = console.log;
  const start = performance.now();
  console.log = line => {
    const event = JSON.parse(String(line)).event;
    if (event === "jev_call") calls++;
    if (event === "jev_batch_first_result" && !first) first = performance.now() - start;
  };
  try { await s.drainJev(); } finally { console.log = log; }
  const ms = Math.round(performance.now() - start);
  const cancelled = faults ? 1 : 0, failed = faults ? n / 100 : 0;
  const done = n - cancelled - failed;
  assert.ok(first > 0);
  assert.equal(calls, n - cancelled);
  assert.deepEqual(db.query("SELECT count(*) n FROM jobs WHERE status='failed'").get(), { n: failed + cancelled });
  assert.deepEqual(db.query("SELECT count(*) n, count(distinct job_id) jobs FROM usage_events WHERE service='jev'").get(), { n: calls, jobs: calls });
  assert.deepEqual(db.query("SELECT count(*) n FROM jobs WHERE status='done'").get(), { n: done });
  assert.deepEqual(db.query("SELECT count(*) n FROM tag_evaluations WHERE probability=CASE WHEN cast(substr(link_id,2) AS INTEGER)%2 THEN 0.95 ELSE 0.05 END").get(), { n: done * tags.length });
  assert.deepEqual(db.query("SELECT count(*) n FROM link_tags").get(), { n: (n / 2 - failed) * tags.length });
  db.close();
  resetClock();
  console.log([n, long ? "long" : "short", faults, delay, Math.round(first), ms, trips, calls, done].join("\t"));
}

console.log("links\ttext\tfaults\tdelay\tfirstMs\tdrainMs\tD1\tcalls\tdone");
for (const n of [100, 1000, 2000]) for (const long of [false, true]) await measure(n, long, false);
await measure(100, true, true);
