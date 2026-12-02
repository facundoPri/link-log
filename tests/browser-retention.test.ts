import { Database } from "bun:sqlite";
import { readdirSync } from "node:fs";
import { expect, test } from "bun:test";
import { cleanupBrowser, evaluationStatus } from "../worker/browser";

// Minimal D1 surface over bun:sqlite for the retention paths.
function d1(db: Database) {
  const stmt = (sql: string, params: unknown[] = []) => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    all: async () => ({ results: db.query(sql).all(...(params as never[])) }),
    first: async () => db.query(sql).get(...(params as never[])) ?? null,
    run: async () => ({ meta: { changes: db.query(sql).run(...(params as never[])).changes } }),
    _exec: () => db.query(sql).run(...(params as never[])),
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: { _exec: () => unknown }[]) => db.transaction(() => list.map((s) => s._exec()))(),
  };
}

async function setup() {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  for (const f of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort())
    db.exec(await Bun.file(`migrations/${f}`).text());
  const deleted: string[] = [];
  const env = {
    DB: d1(db),
    CONTENT: { delete: async (keys: string[]) => void deleted.push(...keys) },
  } as unknown as Env;
  const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
  const now = new Date().toISOString();
  db.exec(`
    INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES('u','U','u@example.test',1,'${old}','${old}');
    INSERT INTO batches(id,user_id,kind,config,created_at) VALUES('b','u','browser-lens','{}','${old}');
    INSERT INTO browser_requests(request_id,user_id,payload_hash,kind,batch_id,library_id,session_id,created_at) VALUES('r','u','h','lens','b','lib','s','${old}');
    INSERT INTO browser_targets(id,request_id,target_key,url,title,capture_key,capture_meta,answer,model,evaluated_at,created_at) VALUES
      ('t1','r','k1','https://a.dev','A','users/u/browser/r/1.md','{}','{"type":"noul","noul":0.9}','m','${old}','${old}'),
      ('t2','r','k2','https://b.dev','B','users/u/browser/r/2.md','{}',NULL,NULL,NULL,'${now}'),
      ('t3','r','k3','https://c.dev','C',NULL,'{}','{"type":"noul","noul":0.1}','m','${now}','${now}');
    INSERT INTO jobs(id,batch_id,target_id,status,created_at) VALUES('j1','b','t1','done','${old}'),('j2','b','t2','done','${now}'),('j3','b','t3','done','${now}');
  `);
  return { db, env, deleted };
}

test("snapshots are dropped when no longer needed and unconfirmed results expire after 7 days", async () => {
  const { env, deleted, db } = await setup();
  const result = await cleanupBrowser(env);
  expect(result).toEqual({ snapshots: 2, expired: 1, forgotten: 1 });
  expect(deleted.sort()).toEqual(["users/u/browser/r/1.md", "users/u/browser/r/2.md", "users/u/browser/r/1.md"].sort());
  const status = await evaluationStatus(env, "u", "r");
  const byKey = Object.fromEntries(status!.targets.map((t) => [t.targetKey, t]));
  // Expired is reported as such (explicit re-evaluation), never as an answer or a "No".
  expect(byKey.k1!.state).toBe("expired");
  expect(byKey.k1!.answer).toBeUndefined();
  expect(byKey.k3).toMatchObject({ state: "done", answer: { type: "noul", noul: 0.1 } });
  // Idempotent: a second sweep changes nothing and keeps the receipt and jobs.
  expect(await cleanupBrowser(env)).toEqual({ snapshots: 0, expired: 0, forgotten: 0 });
  expect(db.query("SELECT count(*) n FROM browser_requests").get()).toEqual({ n: 1 });
  expect(db.query("SELECT count(*) n FROM jobs").get()).toEqual({ n: 3 });
});

test("unknown and foreign request ids are reported as unknown", async () => {
  const { env } = await setup();
  expect(await evaluationStatus(env, "u", "never-sent")).toBeNull();
  expect(await evaluationStatus(env, "someone-else", "r")).toBeNull();
});

// FAC-359: 7 days after a tab was evaluated, its url, title, page facts and verdict are blanked. The rows stay:
// deleting a target would cascade to its job and null usage_events.job_id.
const ids = (db: Database, sql: string) => (db.query(sql).all() as { id: string }[]).map((r) => r.id);

test("an evaluated tab's receipt is blanked after 7 days and nothing newer or unfinished is touched", async () => {
  const { env, db } = await setup();
  const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
  const now = new Date().toISOString();
  db.exec(`
    UPDATE browser_targets SET capture_meta='{"description":"secret","facts":["a fact"]}' WHERE id IN ('t1','t3');
    UPDATE jobs SET result='{"answer":"yes"}', jev_outcome='{"ok":1}' WHERE id IN ('j1','j2','j3');
    INSERT INTO browser_targets(id,request_id,target_key,url,title,capture_meta,answer,model,acked_at,created_at) VALUES
      ('t4','r','k4','https://d.dev','D','{"description":"running"}',NULL,NULL,'${old}','${old}');
    INSERT INTO jobs(id,batch_id,target_id,status,result,created_at) VALUES('j4','b','t4','running','{"partial":1}','${old}');
    INSERT INTO usage_events(id,user_id,batch_id,job_id,provider,service,model,operation,status,input_tokens,output_tokens,created_at)
      VALUES('u1','u','b','j1','jev','jev','m','lens','done',10,5,'${old}');
  `);
  const snapshot = (id: string) => db.query("SELECT * FROM browser_targets WHERE id=?").get(id);
  const job = (id: string) => db.query("SELECT * FROM jobs WHERE id=?").get(id);
  const untouched = ["t2", "t3", "t4"].map(snapshot), untouchedJobs = ["j2", "j3", "j4"].map(job);
  const usage = db.query("SELECT * FROM usage_events").all();

  expect(await cleanupBrowser(env)).toMatchObject({ forgotten: 1 });

  expect(snapshot("t1")).toMatchObject({ url: "", title: "", capture_meta: "{}", answer: null, model: null, capture_key: null });
  expect(job("j1")).toMatchObject({ result: null, jev_outcome: null, status: "done", target_id: "t1" });
  // Newer targets and the unfinished one stay byte-identical; the unfinished one is picked up once its job ends.
  expect(["t2", "t3", "t4"].map(snapshot).map((r: any) => ({ ...r, capture_key: undefined }))).toEqual(untouched.map((r: any) => ({ ...r, capture_key: undefined })));
  expect(["j2", "j3", "j4"].map(job)).toEqual(untouchedJobs);
  // Usage and the receipt's rows survive.
  expect(db.query("SELECT * FROM usage_events").all()).toEqual(usage);
  expect(db.query("SELECT count(*) n FROM jobs").get()).toEqual({ n: 4 });
  expect(db.query("SELECT count(*) n FROM browser_requests").get()).toEqual({ n: 1 });

  // Idempotent.
  expect(await cleanupBrowser(env)).toMatchObject({ forgotten: 0 });

  db.exec("UPDATE jobs SET status='done' WHERE id='j4'");
  expect(await cleanupBrowser(env)).toMatchObject({ forgotten: 1 });
  expect(snapshot("t4")).toMatchObject({ url: "", title: "", capture_meta: "{}" });
  expect(job("j4")).toMatchObject({ result: null });
  expect(ids(db, "SELECT id FROM browser_targets WHERE url<>'' ORDER BY id")).toEqual(["t2", "t3"]);
});

test("the sweep honours BROWSER_RESULT_TTL_DAYS and a bad value falls back to 7", async () => {
  const { env, db } = await setup();
  db.exec("UPDATE browser_targets SET created_at=datetime('now','-2 days')||'Z' WHERE id='t3'");
  (env as any).BROWSER_RESULT_TTL_DAYS = "nope";
  expect(await cleanupBrowser(env)).toMatchObject({ forgotten: 1 });
  (env as any).BROWSER_RESULT_TTL_DAYS = "1";
  expect(await cleanupBrowser(env)).toMatchObject({ forgotten: 1 });
  expect(db.query("SELECT url FROM browser_targets WHERE id='t3'").get()).toEqual({ url: "" });
});

test("a catch-up run blanks at most 500 targets per run, however many are due", async () => {
  const { env, db } = await setup();
  const old = new Date(Date.now() - 9 * 86_400_000).toISOString();
  db.transaction(() => {
    for (let i = 0; i < 520; i++) {
      db.query("INSERT INTO browser_targets(id,request_id,target_key,url,title,capture_meta,created_at) VALUES(?,'r',?,'https://x.dev','X','{\"a\":1}',?)").run(`m${i}`, `mk${i}`, old);
      db.query("INSERT INTO jobs(id,batch_id,target_id,status,created_at) VALUES(?,'b',?,'done',?)").run(`mj${i}`, `m${i}`, old);
    }
  })();
  expect(await cleanupBrowser(env)).toMatchObject({ forgotten: 500 });
  expect(await cleanupBrowser(env)).toMatchObject({ forgotten: 21 });
  expect(await cleanupBrowser(env)).toMatchObject({ forgotten: 0 });
});
