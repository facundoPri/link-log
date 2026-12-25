// How long requests that read the session take on the local runtime (workerd with local D1): the first request to a Worker that is ready
// ("cold", without the time workerd takes to start) apart from the following ones ("warm"). Give it two checkouts, each with its node_modules, to compare them:
//
//   bun --preload ./tests/setup.ts scripts/perf/session-latency.ts [checkout ...] [--cold 20] [--warm 300]
//
// Each checkout's Worker is bundled by Wrangler and runs in its own workerd, on its own copy of one database: every migration
// applied and one signed-in account. Requests only read, and alternate between the checkouts, so a change in the machine's
// load reaches both. Nothing leaves this machine. D1 is a file here, so a call to it costs almost nothing, while in production
// each one leaves the Worker: these times say nothing about that. scripts/perf/request-round-trips.ts counts the calls.
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { convertV4MiniflareOptions, Miniflare } from "miniflare"; // installed by Wrangler, at the version it runs
import { makeEnv } from "../../tests/support/env";
import { testSession } from "../../tests/support/auth.test-instance";
import { statements, TestD1 } from "../../tests/support/d1";

const args = process.argv.slice(2);
const option = (name: string, fallback: number) => {
  const i = args.indexOf(name);
  return i < 0 ? fallback : Number(args.splice(i, 2)[1]);
};
const COLD = option("--cold", 20), WARM = option("--warm", 300);
const { env } = makeEnv(new TestD1());
const vars = { APP_ENV: "test", BETTER_AUTH_URL: env.BETTER_AUTH_URL!, BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET! };

const miniflare = (state: string, contents: string) =>
  new Miniflare(convertV4MiniflareOptions({
    // By contents: workerd does not start a module that has an absolute path as its name.
    modules: [{ type: "ESModule", path: "index.js", contents }], compatibilityDate: "2026-09-21", compatibilityFlags: ["nodejs_compat"], // as in wrangler.jsonc
    bindings: vars, email: { send_email: [{ name: "EMAIL" }] }, d1Databases: { DB: "linklog" }, r2Buckets: ["CONTENT"],
    queueProducers: { JOBS: "jobs", JEV_JOBS: "jev" }, resourcePersistencePath: state,
  }));

// Each measured Worker has a process of its own, this file with --serve: under Bun, a third Miniflare in one process never starts.
if (args[0] === "--serve") {
  const mf = miniflare(args[1]!, await Bun.file(args[2]!).text());
  console.log((await mf.ready).origin);
  await Bun.stdin.text(); // until the parent closes it
  await mf.dispose();
  process.exit(0);
}
const children = new Set<ReturnType<typeof Bun.spawn>>();
async function start(state: string, script: string) {
  const child = Bun.spawn(["bun", "--preload", "./tests/setup.ts", import.meta.path, "--serve", state, script], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  children.add(child);
  const { value } = await child.stdout.getReader().read();
  if (!value) throw new Error(`The Worker did not start: ${script}`);
  return { url: new TextDecoder().decode(value).trim(), stop: async () => (child.stdin.end(), await child.exited, children.delete(child)) };
}

const root = mkdtempSync(join(tmpdir(), "linklog-latency-"));
const SIGNED_OUT = "/api/library";
const routes = ["/api/library?links=0", "/api/links", "/api/counts", "/api/domains", "/api/batches?active", SIGNED_OUT];
const coldRoutes = ["/api/counts", SIGNED_OUT];
let cookie = "";
async function time(url: string, route: string) {
  const from = performance.now();
  const response = await fetch(url + route, { headers: route === SIGNED_OUT ? {} : { cookie } });
  await response.arrayBuffer();
  const ms = performance.now() - from;
  if (response.status !== (route === SIGNED_OUT ? 401 : 200)) throw new Error(`${route} → ${response.status}`);
  return ms;
}
/** Nearest rank. */
const percentile = (samples: number[], p: number) => samples.toSorted((a, b) => a - b)[Math.ceil((p / 100) * samples.length) - 1]!.toFixed(1);

try {
  const seed = miniflare(join(root, "seed"), "export default { fetch: () => new Response() }");
  const DB = (await seed.getD1Database("DB")) as unknown as D1Database;
  for (const file of [...new Bun.Glob("migrations/*.sql").scanSync()].sort())
    await DB.batch(statements(await Bun.file(file).text()).map((sql) => DB.prepare(sql)));
  cookie = (await testSession({ ...env, DB }, "latency@linklog.test")).cookie;
  await seed.dispose();

  const builds = await Promise.all((args.length ? args : ["."]).map(async (dir, i) => {
    const cwd = resolve(dir), name = String.fromCharCode(65 + i), out = join(root, name), state = join(root, `${name}-state`);
    // A dry run only bundles. The UI's assets play no part here, so any directory does.
    const bundle = Bun.spawn(["bunx", "wrangler", "deploy", "--dry-run", "--env=", "--assets", join(root, "seed"), "--outdir", out], { cwd, stdout: "ignore", stderr: "pipe" });
    if (await bundle.exited) throw new Error(await new Response(bundle.stderr).text());
    cpSync(join(root, "seed"), state, { recursive: true });
    return { cwd, name, script: join(out, "index.js"), state, warm: new Map<string, number[]>(), cold: new Map<string, number[]>() };
  }));
  const turns = (i: number) => (i % 2 ? builds.toReversed() : builds);
  const add = (samples: Map<string, number[]>, route: string, ms: number) => samples.set(route, [...(samples.get(route) ?? []), ms]);
  const load = [loadavg()[0]!];

  // Both Workers start together and are then timed one at a time.
  const startAll = async (i: number) => new Map(await Promise.all(turns(i).map(async (b) => [b, await start(b.state, b.script)] as const)));
  const stopAll = (running: Awaited<ReturnType<typeof startAll>>) => Promise.all([...running.values()].map((r) => r.stop()));
  for (let i = 0; i < COLD; i++)
    for (const route of coldRoutes) {
      const running = await startAll(i);
      for (const [build, { url }] of running) add(build.cold, route, await time(url, route));
      await stopAll(running);
    }
  const running = await startAll(0);
  for (let i = -20; i < WARM; i++)
    for (const route of routes)
      for (const build of turns(i & 1)) {
        const ms = await time(running.get(build)!.url, route);
        if (i >= 0) add(build.warm, route, ms);
      }
  await stopAll(running);
  load.push(loadavg()[0]!);

  for (const b of builds) console.log(`${b.name}: ${b.cwd}`);
  console.log(`Load average ${load.map((l) => l.toFixed(0)).join(" to ")}. Times in ms.`);
  for (const [kind, title, list, n] of [["cold", "First request after a start", coldRoutes, COLD], ["warm", "Warm request", routes, WARM]] as const) {
    if (!n) continue;
    console.log(`\n| ${title}, n = ${n} | ${builds.map((b) => `${b.name} p50 | ${b.name} p95`).join(" | ")} |\n|---|${"---:|".repeat(builds.length * 2)}`);
    for (const route of list)
      console.log(`| \`GET ${route}\`${route === SIGNED_OUT ? ", signed out (401)" : ""} | ${builds.flatMap((b) => [50, 95].map((p) => percentile(b[kind].get(route)!, p))).join(" | ")} |`);
  }
} finally {
  // Only after an error are there any left.
  for (const child of children) child.kill();
  await Promise.all([...children].map((child) => child.exited));
  rmSync(root, { recursive: true, force: true });
}
process.exit(0);
