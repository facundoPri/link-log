// Proves on this machine that the D1 database can be exported, restored and searched again, with made-up data only:
// a new local D1 gets every migration, two accounts and their links; `wrangler d1 export` writes it to a file; a second
// local D1 is made from that file; every row must be the same, and the search index, dropped there, is made again from
// the links. It only uses `--local` databases in a temporary folder: it can't reach a deployed one.
//
//   bun test ./scripts/check-d1-export.ts        (about half a minute; bun test, because it runs the Worker's own code)
//
// What it can't prove: the export and import of a deployed D1 are another program. See docs/mcp.md, "Export and restore".
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { indexContents } from "../worker/search-index";
import { searchLibrary } from "../worker/library-search";
import { statements, TestD1 } from "../tests/support/d1";
import { makeEnv } from "../tests/support/env";
import { testApiKey, testSession } from "../tests/support/auth.test-instance";

const LINKS = 60;
const dir = mkdtempSync(join(tmpdir(), "linklog-d1-export-"));

/** Runs `wrangler d1 …` on the local database kept in `state`. It has no credentials and `--local` always. */
async function d1(state: string, command: string, ...args: string[]) {
  const p = Bun.spawn(["bunx", "wrangler", "d1", ...command.split(" "), "linklog", "--local", ...(command === "export" ? [] : ["--persist-to", state]), ...args], {
    env: { PATH: process.env.PATH, HOME: dir, CI: "1", WRANGLER_SEND_METRICS: "false" }, stdout: "pipe", stderr: "pipe",
  });
  const out = (await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])).join("\n");
  if (await p.exited) throw new Error(`wrangler d1 ${command}: ${out.slice(-1500)}`);
}
/** The SQLite file of the database in `state`. */
function open(state: string) {
  const files = [...new Bun.Glob("**/miniflare-D1DatabaseObject/*.sqlite").scanSync({ cwd: state, absolute: true })].filter((f) => !f.endsWith("/metadata.sqlite"));
  expect(files).toHaveLength(1);
  return new TestD1(new Database(files[0]!));
}
const tables = (db: TestD1) => (db.sqlite.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
const rows = (db: TestD1, skip: string[] = []) => Object.fromEntries(tables(db).filter((t) => !skip.includes(t)).map((t) => [t, db.sqlite.query(`SELECT * FROM "${t}"`).all().map((r) => JSON.stringify(r)).sort()]));
const schema = (db: TestD1) => (db.sqlite.query("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type,name").all() as unknown[]);

test("a D1 with the search index can be exported, restored and indexed again", async () => {
  try {
    const [first, second, file] = [join(dir, "first"), join(dir, "second"), join(dir, "export.sql")];
    mkdirSync(first), mkdirSync(second);
    await d1(first, "migrations apply");
    let db = open(first);
    const { env, r2 } = makeEnv(db);
    const users = [await testSession(env, "a@example.test"), await testSession(env, "b@example.test")];
    for (const u of users) await testApiKey(env, u.userId, "Reader", ["read"]);
    for (let i = 0; i < LINKS; i++) {
      const id = crypto.randomUUID(), owner = users[i % 2]!.userId, key = `users/${owner}/links/${id}/content/1.md`;
      // One is as large as the index takes, of three bytes a character, and there are quotes and line breaks to escape.
      r2.objects.set(key, i ? `It's "number" ${i};\nevergreen -- text` : Array.from({ length: 20_000 }, (_, w) => String.fromCodePoint(...[...`${w}`].map((d) => 0x0905 + Number(d)))).join(" "));
      db.sqlite.query("INSERT INTO links(id,user_id,original_url,url,domain,title,created_at,content_key) VALUES(?1,?2,?3,?3,'e.example',?4,?5,?6)").run(id, owner, `https://e.example/${i}`, `Título 'raro' ${i}`, new Date(1.7e12 + i).toISOString(), key);
    }
    await indexContents(env);
    const before = rows(db), shape = schema(db);
    expect(before.link_words!.length).toBeGreaterThan(LINKS);
    const search = async (d: TestD1) => {
      const e = { ...env, DB: d.d1 } as Env;
      return Promise.all(users.map(async (u) => (await searchLibrary(e, u.userId, { query: "titulo evergreen", limit: 50 })).links.map((l) => l.id)));
    };
    const found = await search(db);
    expect(found.map((f) => f.length)).toEqual([LINKS / 2 - 1, LINKS / 2]);
    db.sqlite.close();

    // `d1 export --local` reads the state folder next to the configuration, so it gets one of its own.
    await exportFrom(first, file);
    const sizes = statements(readFileSync(file, "utf8")).map((s) => Buffer.byteLength(s));
    console.log(`export: ${sizes.length} statements, the longest of ${Math.max(...sizes)} bytes`);
    expect(Math.max(...sizes)).toBeLessThan(100_000);

    await d1(second, "execute", "--yes", "--file", file);
    db = open(second);
    expect(schema(db)).toEqual(shape);
    expect(rows(db)).toEqual(before);
    expect(db.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(await search(db)).toEqual(found);

    const rebuild = /```sql\n([\s\S]*?)```/.exec(readFileSync("docs/mcp.md", "utf8"))![1]!;
    // The index lost: the statements docs/mcp.md gives mark everything as pending, and it comes back the same.
    db.sqlite.exec("DELETE FROM link_words; DELETE FROM link_texts;");
    // One link got its row back meanwhile, as when it is saved between two of the statements.
    db.sqlite.exec("INSERT INTO link_texts(link_id,pending) SELECT id,1 FROM links LIMIT 1");
    db.sqlite.exec(rebuild.split("\n").filter((line) => !line.startsWith("DELETE")).join("\n"));
    await indexContents({ ...env, DB: db.d1 } as Env);
    expect(rows(db)).toEqual(before);
    db.sqlite.exec(rebuild);
    await indexContents({ ...env, DB: db.d1 } as Env);
    expect(rows(db)).toEqual(before);
    expect(await search(db)).toEqual(found);
    db.sqlite.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

async function exportFrom(state: string, file: string) {
  const home = join(dir, "config");
  mkdirSync(join(home, ".wrangler"), { recursive: true });
  await Bun.$`cp -R ${state} ${join(home, ".wrangler/state")}`.quiet();
  await Bun.write(join(home, "wrangler.json"), JSON.stringify({ name: "export", d1_databases: [{ binding: "DB", database_name: "linklog", database_id: "00000000-0000-0000-0000-000000000001" }] }));
  await d1(state, "export", "--config", join(home, "wrangler.json"), "--output", file);
}
