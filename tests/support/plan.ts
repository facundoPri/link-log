// Setup shared by the plan limit tests: seeds what an account already used, without going through the app.
import type { Database } from "bun:sqlite";
import { planAt, type Meter, type PlanRow } from "../../worker/plans";
import { meterKey } from "../../worker/quotas";

const planOf = (db: Database, userId: string) => db.query("SELECT plan,started_at,ends_at FROM user_plans WHERE user_id=?").get(userId) as PlanRow | null;

/** Adds `n` finished units to this month's `meter`, as jobs of links that no longer exist. */
export function use(db: Database, userId: string, meter: Meter, n: number) {
  const batch = crypto.randomUUID(), now = new Date().toISOString();
  const kind = { links: "extract", autotags: "autotag", lenses: "lens" }[meter];
  db.query("INSERT INTO batches(id,user_id,kind,config,created_at) VALUES(?,?,?,'{}',?)").run(batch, userId, kind, now);
  const key = meterKey(userId, meter, planAt(planOf(db, userId), Date.now()).period);
  const insert = db.prepare("INSERT INTO jobs(id,batch_id,status,created_at,quota_key) VALUES(?,?,'done',?,?)");
  db.transaction(() => {
    for (let i = 0; i < n; i++) insert.run(crypto.randomUUID(), batch, now, key);
  })();
}

/** Puts `n` links in the library that this month's limit did not count. */
export function stock(db: Database, userId: string, n: number) {
  const insert = db.prepare("INSERT INTO links(id,user_id,original_url,url,domain,title,created_at) VALUES(?,?,?,?,'old.example','Old','2026-01-01T00:00:00.000Z')");
  db.transaction(() => {
    for (let i = 0; i < n; i++) {
      const url = `https://old.example/${crypto.randomUUID()}`;
      insert.run(crypto.randomUUID(), userId, url, url);
    }
  })();
}

export const subscribe = (db: Database, userId: string, plan: string, startedAt = Date.now() - 86_400_000, endsAt: number | null = null) =>
  void db.query("INSERT OR REPLACE INTO user_plans(user_id,plan,started_at,ends_at) VALUES(?,?,?,?)").run(userId, plan, startedAt, endsAt);
