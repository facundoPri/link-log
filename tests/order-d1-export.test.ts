// The copy of a D1 export that can be restored (scripts/order-d1-export.ts). With wrangler's own export: scripts/check-d1-export.ts.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tablesFirst } from "../scripts/order-d1-export";

const START = "PRAGMA defer_foreign_keys=TRUE;\n";
const CHILD = `CREATE TABLE child (\n  id TEXT, -- it isn't "parent"; it refers to it\n  parent TEXT REFERENCES "parent"(id)\n);\n`;
const ROW = `INSERT INTO "child" ("id","parent") VALUES(replace('It''s; a\\nCREATE TABLE child (id);','\\n',char(10)),'p');\n`;
const PARENT = `CREATE TABLE IF NOT EXISTS "parent" (id TEXT PRIMARY KEY);\n`;
const REST = `INSERT INTO "parent" ("id") VALUES('p');\nCREATE INDEX child_parent ON child(parent);\nCREATE TRIGGER t AFTER INSERT ON child BEGIN\n  DELETE FROM child;\nEND;`;
const EXPORT = START + CHILD + ROW + PARENT + REST;

test("every table is created first, and nothing else moves or changes", () => {
  const copy = tablesFirst(EXPORT);
  expect(copy).toBe(START + CHILD + PARENT + ROW + REST);
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON; BEGIN;");
  db.exec(copy);
  db.exec("COMMIT");
  expect(db.query("SELECT * FROM child").all()).toEqual([{ id: "It's; a\nCREATE TABLE child (id);", parent: "p" }]);
  expect(tablesFirst(copy)).toBe(copy);
});

test("it stops at an export that isn't written as expected", () => {
  expect(() => tablesFirst(CHILD + PARENT)).toThrow("Not a D1 export");
  expect(() => tablesFirst(START)).toThrow("creates no table");
  // Cut short.
  expect(() => tablesFirst(EXPORT.slice(0, EXPORT.indexOf("char(10)")))).toThrow();
  // Two statements on one line.
  expect(() => tablesFirst(EXPORT.replace(`;\n${PARENT}`, `; ${PARENT}`))).toThrow('creates "parent" is in the export 0 times');
  // A text with its line breaks as they are, which has the whole statement of a table.
  expect(() => tablesFirst(EXPORT.replace("VALUES('p')", `VALUES('p'),('\n${PARENT}')`))).toThrow('creates "parent" is in the export 2 times');
});

test("the command writes a private copy, never over a file, and nothing when it stops", () => {
  const dir = mkdtempSync(join(tmpdir(), "linklog-order-"));
  try {
    const [input, output] = [join(dir, "export.sql"), join(dir, "copy.sql")];
    const run = (...args: string[]) => Bun.spawnSync(["bun", "scripts/order-d1-export.ts", ...args]).exitCode;
    writeFileSync(input, EXPORT);
    expect(run(input, output)).toBe(0);
    expect(readFileSync(output, "utf8")).toBe(tablesFirst(EXPORT));
    expect(statSync(output).mode & 0o777).toBe(0o600);
    expect([run(input, output), run(input, input), run(input)]).toEqual([1, 1, 1]);
    expect(readFileSync(input, "utf8")).toBe(EXPORT);
    writeFileSync(input, Buffer.concat([Buffer.from(EXPORT), Buffer.from([0xff])]));
    expect(run(input, join(dir, "other.sql"))).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(["copy.sql", "export.sql"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
