// How many D1 calls one API request makes, and how many of them wait for each other. In production each call leaves the
// Worker for D1, so the calls in sequence, not the query time, set the floor of an endpoint's latency.
//
//   bun --preload ./tests/setup.ts scripts/perf/request-round-trips.ts
//
// It calls the real Worker handler (router, Better Auth, routes) over the tests' in-memory D1, for an account with one tagged
// link and one lens. A call's depth is one more than the deepest call that had finished when it started, so calls made in
// parallel count once. The last column repeats the request with Better Auth's schema introspection left out of the depth.
// Nothing here touches a real database, and no product code changes.
import { TestD1 } from "../../tests/support/d1";
import { client, makeEnv } from "../../tests/support/env";
import { testSession } from "../../tests/support/auth.test-instance";

const CALL_MS = 30; // long enough for the calls made together to overlap
const INTROSPECTION = /sqlite_master|pragma/i;

const db = await TestD1.migrated();
const real = db.d1 as any;
let calls = 0, statements = 0, introspection = 0, finished = 0, skipIntrospection = false;

async function call<T>(sql: string[], run: () => Promise<T>) {
  const schema = sql.every((s) => INTROSPECTION.test(s));
  calls++;
  statements += sql.length;
  if (schema) introspection += sql.length;
  if (schema && skipIntrospection) return run();
  const depth = finished + 1;
  await Bun.sleep(CALL_MS);
  const result = await run();
  finished = Math.max(finished, depth);
  return result;
}
const wrap = (stmt: any, sql: string): any => ({
  stmt, sql,
  bind: (...values: unknown[]) => wrap(stmt.bind(...values), sql),
  ...Object.fromEntries(["all", "first", "run", "raw"].map((m) => [m, (...a: unknown[]) => call([sql], () => stmt[m](...a))])),
});
const DB = {
  prepare: (sql: string) => wrap(real.prepare(sql), sql),
  batch: (list: any[]) => call(list.map((s) => s.sql), () => real.batch(list.map((s) => s.stmt))),
  exec: (sql: string) => call([sql], () => real.exec(sql)),
};

const { env } = makeEnv(db);
const who = await testSession(env, "trips@linklog.test");
const { id: user } = (await real.prepare("SELECT id FROM user WHERE email='trips@linklog.test'").first()) as { id: string };
for (const sql of [
  "INSERT INTO links(id,user_id,original_url,url,domain,title,created_at) VALUES('l',?,'https://a.example/','https://a.example/','a.example','A','2026-12-01T00:00:00Z')",
  "INSERT INTO tags(id,user_id,name,description,threshold,version) VALUES('t',?,'t','',0.8,1)",
  "INSERT INTO lenses(id,user_id,name,type,question,options,created_at,scope) VALUES('n',?,'Relevant','noul','Relevant?','{}','2026-12-01T00:00:00Z','library')",
]) await real.prepare(sql).bind(user).run();
await real.prepare("INSERT INTO link_tags(link_id,tag_id,origin) VALUES('l','t','manual')").run();
const measured = client({ ...env, DB } as unknown as Env);

async function measure(path: string, cookie: string | undefined, skip: boolean) {
  calls = statements = introspection = finished = 0;
  skipIntrospection = skip;
  const response = await measured(path, { cookie });
  if (response.status !== (cookie ? 200 : 401)) throw new Error(`${path} → ${response.status}`);
  return { calls, statements, introspection, inSequence: finished };
}

console.log("| Request | D1 calls | Statements | of them introspection | Calls in sequence | Without the schema check |");
console.log("|---|---:|---:|---:|---:|---:|");
for (const [path, cookie, note] of [
  ["/api/library?links=0", who.cookie], ["/api/links", who.cookie], ["/api/counts", who.cookie], ["/api/domains", who.cookie], ["/api/batches?active", who.cookie],
  // Signed out: the answer is a 401, so a probe of production with no session measures this path.
  ["/api/library", undefined, ", signed out (401)"],
] as [string, string | undefined, string?][]) {
  const now = await measure(path, cookie, false), without = await measure(path, cookie, true);
  console.log(`| \`GET ${path}\`${note ?? ""} | ${now.calls} | ${now.statements} | ${now.introspection} | ${now.inSequence} | ${without.inSequence} |`);
}
process.exit(0);
