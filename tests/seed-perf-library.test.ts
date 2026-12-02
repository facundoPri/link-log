// FAC-598: the perf seed writes rows the Worker accepts, refuses a library it already seeded, and refuses a non-fixture account.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestD1 } from "./support/d1";
import { makeEnv } from "./support/env";
import { library } from "../worker/store";

let dir: string, state: string, db: TestD1;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "perf-seed-"));
  const folder = join(dir, "state/v3/d1/miniflare-D1DatabaseObject");
  state = join(dir, "state");
  mkdirSync(folder, { recursive: true });
  db = new TestD1(new Database(join(folder, "db.sqlite")));
  await db.migrate();
  const now = new Date().toISOString();
  for (const [id, email] of [["u-demo", "demo-a@linklog.test"], ["u-real", "someone@example.com"]] as const)
    db.sqlite.run('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,1,?,?)', [id, email, email, now, now]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const seed = (...args: string[]) => Bun.spawn(["bun", "scripts/seed-perf-library.ts", "--persist-to", state, "--content", "0", ...args], { stdout: "pipe", stderr: "pipe" });
const result = async (p: ReturnType<typeof seed>) => ({ code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() });

test("seeds links, tags, lenses, groups and results that the library endpoint reads", async () => {
  const { code, err } = await result(seed("--links", "120"));
  expect(err).toBe("");
  expect(code).toBe(0);
  const lib = await library(makeEnv(db).env, "u-demo");
  expect(lib.links).toHaveLength(120);
  expect(lib.tags.length).toBeGreaterThanOrEqual(20);
  expect(lib.lenses.map((l) => l.type).sort()).toEqual(expect.arrayContaining(["noul", "choice", "multi", "score"]));
  expect(lib.links.some((l) => l.tags.length > 2)).toBe(true);
  expect(lib.links.some((l) => l.lens_results.length > 2)).toBe(true);
  expect(lib.links.some((l) => l.attention_kind)).toBe(true);
  expect(db.sqlite.query("SELECT count(*) n FROM browser_groups WHERE user_id='u-demo'").get()).toEqual({ n: 12 });
  expect(db.sqlite.query("SELECT count(*) n FROM links WHERE user_id='u-real'").get()).toEqual({ n: 0 });
});

test("is deterministic, refuses a second seed, and replaces it with --reset", async () => {
  expect((await result(seed("--links", "40"))).code).toBe(0);
  const first = db.sqlite.query("SELECT group_concat(title) t FROM (SELECT title FROM links ORDER BY id)").get();
  const again = await result(seed("--links", "40"));
  expect(again.code).not.toBe(0);
  expect(again.err).toContain("--reset");
  expect((await result(seed("--links", "40", "--reset"))).code).toBe(0);
  expect(db.sqlite.query("SELECT group_concat(title) t FROM (SELECT title FROM links ORDER BY id)").get()).toEqual(first);
  expect(db.sqlite.query("SELECT count(*) n FROM links").get()).toEqual({ n: 40 });
});

test("only seeds @linklog.test fixture accounts", async () => {
  const { code, err } = await result(seed("--links", "10", "--account", "someone@example.com"));
  expect(code).not.toBe(0);
  expect(err).toContain("fixture");
  expect(db.sqlite.query("SELECT count(*) n FROM links").get()).toEqual({ n: 0 });
});

test("refuses the default .wrangler/state directory", async () => {
  const p = Bun.spawn(["bun", "scripts/seed-perf-library.ts", "--persist-to", ".wrangler/state"], { stdout: "pipe", stderr: "pipe" });
  const { code, err } = await result(p);
  expect(code).not.toBe(0);
  expect(err).toContain(".wrangler/state");
});
