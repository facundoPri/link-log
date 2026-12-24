// How many D1 round trips one signed-in request waits for, in sequence. In production each trip leaves the Worker for D1,
// so the trips in sequence, not the query time, set the floor of an endpoint's latency.
//
//   bun --preload ./tests/setup.ts scripts/perf/request-round-trips.ts [--trip-ms 100]
//
// It calls the real Worker handler (router, Better Auth, routes) over the tests' in-memory D1, with a fixed delay added to
// every D1 call. "In sequence" is the request's wall time divided by that delay, so parallel calls count once. The last
// column gives the schema introspection queries no delay: what the request would wait for without Better Auth's schema check.
// Nothing here touches a real database, and no product code changes.
import { TestD1 } from "../../tests/support/d1";
import { client, makeEnv } from "../../tests/support/env";
import { testSession } from "../../tests/support/auth.test-instance";

const TRIP_MS = Number(process.argv[process.argv.indexOf("--trip-ms") + 1]) || 100;
const INTROSPECTION = /sqlite_master|pragma/i;

const db = await TestD1.migrated();
const real = db.d1 as any;
let calls = 0, statements = 0, introspection = 0, freeIntrospection = false;

async function trip<T>(sql: string[], run: () => Promise<T>) {
  const schema = sql.every((s) => INTROSPECTION.test(s));
  calls++;
  statements += sql.length;
  if (schema) introspection += sql.length;
  if (!(schema && freeIntrospection)) await Bun.sleep(TRIP_MS);
  return run();
}
const wrap = (stmt: any, sql: string): any => ({
  stmt, sql,
  bind: (...values: unknown[]) => wrap(stmt.bind(...values), sql),
  ...Object.fromEntries(["all", "first", "run", "raw"].map((m) => [m, (...a: unknown[]) => trip([sql], () => stmt[m](...a))])),
});
const DB = {
  prepare: (sql: string) => wrap(real.prepare(sql), sql),
  batch: (list: any[]) => trip(list.map((s) => s.sql), () => real.batch(list.map((s) => s.stmt))),
  exec: (sql: string) => trip([sql], () => real.exec(sql)),
};

const { env } = makeEnv(db);
const who = await testSession(env, "trips@linklog.test");
const measured = client({ ...env, DB } as unknown as Env);

async function measure(path: string, cookie: string | undefined) {
  calls = statements = introspection = 0;
  const start = performance.now();
  const response = await measured(path, { cookie });
  const trips = (performance.now() - start) / TRIP_MS;
  if (response.status !== (cookie ? 200 : 401)) throw new Error(`${path} → ${response.status}`);
  return { trips, calls, statements, introspection };
}

console.log(`D1 delay ${TRIP_MS} ms per call; median of 3 requests, empty library.\n`);
console.log("| Request | D1 calls | Statements | of them introspection | Trips in sequence | Without the schema check |");
console.log("|---|---:|---:|---:|---:|---:|");
for (const [path, cookie, note] of [
  ["/api/library?links=0", who.cookie], ["/api/links", who.cookie], ["/api/counts", who.cookie], ["/api/domains", who.cookie], ["/api/batches?active", who.cookie],
  // Signed out: the answer is a 401, so a probe of production with no session measures this path.
  ["/api/library", undefined, " (signed out, 401)"],
] as [string, string | undefined, string?][]) {
  await measure(path, cookie);
  const run = async (free: boolean) => {
    freeIntrospection = free;
    const all = [];
    for (let i = 0; i < 3; i++) all.push(await measure(path, cookie));
    return all.sort((a, b) => a.trips - b.trips)[1]!;
  };
  const now = await run(false), without = await run(true);
  console.log(`| \`GET ${path}\`${note ?? ""} | ${now.calls} | ${now.statements} | ${now.introspection} | ${now.trips.toFixed(1)} | ${without.trips.toFixed(1)} |`);
}
process.exit(0);
