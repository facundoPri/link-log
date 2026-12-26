// What production ships: the Worker bundle and the built SPA contain no Test Utils, fixtures or
// local-only credentials, and the SPA build refuses the demo fixture variable.
import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FORBIDDEN = ["testUtils", "test-utils", "demo-a@linklog.test", "linklog-demo-a-password", "BUN_PUBLIC_LINKLOG_DEV_FIXTURES"];
/** The payment simulator and the rest of the QA Worker (qa/video), and Creem's live API. */
const SIMULATOR = ["__qa", "qa-fake", "creem.qa.example", "Simulated payment", "https://api.creem.io"];
let workerCode = "";

beforeAll(() => {
  const out = mkdtempSync(join(tmpdir(), "linklog-bundle-"));
  // Only the Worker is inspected here: an empty assets directory replaces dist/, so no prior build is needed.
  const assets = mkdtempSync(join(tmpdir(), "linklog-bundle-assets-"));
  const build = Bun.spawnSync(["bunx", "wrangler", "deploy", "--dry-run", "--outdir", out, "--assets", assets], { stdout: "pipe", stderr: "pipe" });
  rmSync(assets, { recursive: true, force: true });
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
  workerCode = readdirSync(out).filter((f) => f.endsWith(".js")).map((f) => readFileSync(join(out, f), "utf8")).join("\n");
  rmSync(out, { recursive: true, force: true });
}, 120000);

test("the Worker bundle has auth but no test helpers or fixtures", () => {
  expect(workerCode).toContain("/sign-in/magic-link");
  for (const needle of FORBIDDEN) expect([needle, workerCode.includes(needle)]).toEqual([needle, false]);
});

test("the payment simulator is not deployed, and no deployed environment has a payment setting", () => {
  expect(workerCode).toContain("https://test-api.creem.io/v1");
  for (const needle of SIMULATOR) expect([needle, workerCode.includes(needle)]).toEqual([needle, false]);
  expect(readFileSync("wrangler.jsonc", "utf8")).not.toMatch(/creem/i);
  // Nor an amount, written out or in cents: the test prices are the simulator's configuration, not the product's.
  const AMOUNT = /(USD|US\$)\s?\d|\b(price|month|year)"?:\s*\{?\s*\d[\d_]{2}/;
  for (const example of ["USD 5", "price: 500", "price: { month: 500, year: 5000 }", '"year": 5000', "year: 10_000"]) expect(example).toMatch(AMOUNT);
  for (const dir of ["src", "worker", "apps/landing/src"]) {
    const files = [...new Bun.Glob("**/*.{ts,tsx,html,astro,json}").scanSync(dir)];
    expect([dir, files.length > 5]).toEqual([dir, true]);
    for (const file of files) expect([dir, file, AMOUNT.exec(readFileSync(join(dir, file), "utf8"))?.[0]]).toEqual([dir, file, undefined]);
  }
  for (const workflow of readdirSync(".github/workflows")) expect([workflow, /creem/i.test(readFileSync(join(".github/workflows", workflow), "utf8"))]).toEqual([workflow, false]);
});

test("the SPA build refuses demo fixtures and ships none", () => {
  const refused = Bun.spawnSync(["bun", "scripts/build.ts"], { env: { ...process.env, BUN_PUBLIC_LINKLOG_DEV_FIXTURES: "[]" }, stderr: "pipe" });
  expect(refused.exitCode).toBe(1);
  const built = Bun.spawnSync(["bun", "scripts/build.ts"], { env: { ...process.env, BUN_PUBLIC_LINKLOG_DEV_FIXTURES: "" } });
  expect(built.exitCode).toBe(0);
  const assets = readdirSync("dist").filter((f) => f.endsWith(".js")).map((f) => readFileSync(join("dist", f), "utf8")).join("\n");
  for (const needle of ["demo-a@linklog.test", "linklog-demo-a-password", "testUtils", ...SIMULATOR, "creem.io"]) expect([needle, assets.includes(needle)]).toEqual([needle, false]);
}, 120000);

test("neither web ships the other: the app has nothing of the operations web, which has nothing of the library", () => {
  const files = (dir: string, end: RegExp) => readdirSync(dir).filter((f) => end.test(f)).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  // The source maps too: they are published next to the scripts.
  const [app, ops] = ["dist", "dist-ops"].map((dir) => files(dir, /\.(js|map)$/)) as [string, string];
  for (const needle of ["Users who spent the most", "Private note", "Create public issue", "Resolved by an operator", "/api/ops", "/api/admin"]) expect([needle, app.includes(needle)]).toEqual([needle, false]);
  for (const needle of ["Users who spent the most", "Private note", "/api/ops"]) expect([needle, ops.includes(needle)]).toEqual([needle, true]);
  for (const needle of ["better-auth", "/sign-in", "x-linklog-rows", "@linklog/browser-protocol", "demo-a@linklog.test"]) expect([needle, ops.includes(needle)]).toEqual([needle, false]);
  const sources = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".map")).flatMap((f) => (JSON.parse(readFileSync(join(dir, f), "utf8")) as { sources: string[] }).sources);
  expect(sources("dist").filter((s) => s.includes("src/ops/"))).toEqual([]);
  expect(sources("dist-ops").filter((s) => /src\/(App|Root|api|auth-client|entities|library|session)\.tsx?$|src\/(browser|components\/settings)\//.test(s))).toEqual([]);
  expect(files("dist-ops", /\.html$/)).not.toMatch(/<script(?![^>]*\bsrc=)/i);
});

test("the operations web's Worker can reach one entrypoint of the app and nothing else, and has no address until it is given one", async () => {
  const { default: config } = await import("../wrangler.ops.jsonc");
  const { $schema: _, name, main, compatibility_date, observability, upload_source_maps, ...rest } = config as Record<string, unknown>;
  expect(rest).toEqual({
    workers_dev: false,
    preview_urls: false,
    assets: { directory: "./dist-ops", binding: "ASSETS", not_found_handling: "single-page-application", run_worker_first: true },
    services: [{ binding: "LINKLOG", service: "linklog", entrypoint: "Operations" }],
  });
  // No workflow deploys it, and no deployed environment is configured for it.
  for (const workflow of readdirSync(".github/workflows")) expect([workflow, /wrangler\.ops|OPS_|OPERATOR_EMAILS|FEEDBACK_INBOX/.test(readFileSync(join(".github/workflows", workflow), "utf8"))]).toEqual([workflow, false]);
  expect(readFileSync("wrangler.jsonc", "utf8")).not.toMatch(/OPS_|OPERATOR_EMAILS|FEEDBACK_INBOX/);
});

test("the app's page finds its script and styles from any address it opens at", () => {
  // The Worker answers index.html at every address without a file, so its links resolve against that address.
  const links = [...readFileSync("dist/index.html", "utf8").matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
  expect(links.map((link) => link.split(".").pop()).sort()).toEqual(["css", "js"]);
  const files = readdirSync("dist").map((f) => `/${f}`);
  for (const address of ["/", "/settings", "/settings/", "/settings/slack?slack=connected", "/reset-password?token=t"])
    for (const link of links) {
      const { pathname } = new URL(link, new URL(address, "https://linklog.test"));
      expect([address, pathname, files.includes(pathname)]).toEqual([address, pathname, true]);
    }
});

test("the build ships the static privacy policy: titled, script-free and without third-party requests", () => {
  const html = readFileSync("dist/privacy.html", "utf8");
  expect(html).toContain("<title>Linklog Privacy Policy</title>");
  expect(html).not.toMatch(/<script/i);
  expect(html).not.toMatch(/https?:\/\//);
  expect(html).not.toContain("TODO");
});

test("the build ships the response headers next to the pages, and no page needs an inline script", () => {
  expect(readFileSync("dist/_headers", "utf8")).toBe(readFileSync("src/_headers", "utf8"));
  // `script-src 'self'` would block one.
  for (const page of readdirSync("dist").filter((f) => f.endsWith(".html")))
    expect([page, /<script(?![^>]*\bsrc=)/i.test(readFileSync(join("dist", page), "utf8"))]).toEqual([page, false]);
});
