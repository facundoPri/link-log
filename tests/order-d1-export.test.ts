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
const COUNTED = "CREATE TABLE counted (id INTEGER PRIMARY KEY AUTOINCREMENT);\n", COUNTER = `DELETE FROM sqlite_sequence;\nINSERT INTO "sqlite_sequence" ("name","seq") VALUES('counted',7);\n`;

test("every table is created first, and nothing else moves or changes", () => {
  const copy = tablesFirst(EXPORT);
  expect(copy).toBe(`${START + CHILD + PARENT + ROW + REST}\n`);
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON; BEGIN;");
  db.exec(copy);
  db.exec("COMMIT");
  expect(db.query("SELECT * FROM child").all()).toEqual([{ id: "It's; a\nCREATE TABLE child (id);", parent: "p" }]);
});

test("the counters of AUTOINCREMENT come back", () => {
  const copy = tablesFirst(START + COUNTED + `INSERT INTO "counted" ("id") VALUES(3);\n` + PARENT + COUNTER);
  expect(copy).toBe(START + COUNTED + PARENT + `INSERT INTO "counted" ("id") VALUES(3);\n` + COUNTER);
  const db = new Database(":memory:");
  db.exec(copy);
  expect(db.query("SELECT seq FROM sqlite_sequence").all()).toEqual([{ seq: 7 }]);
});

test("it stops at an export that isn't laid out as expected", () => {
  const stops = (sql: string, message: string) => expect(() => tablesFirst(sql)).toThrow(message);
  stops(CHILD + PARENT, "Not a D1 export");
  stops(START, "Expected a table");
  // Cut short.
  expect(() => tablesFirst(EXPORT.slice(0, EXPORT.indexOf("char(10)")))).toThrow();
  // More than one statement on a line, or one it doesn't know.
  stops(EXPORT.replace(`;\n${PARENT}`, `; ${PARENT}`), "Expected");
  stops(EXPORT.replace(PARENT, `SELECT 1;\n${PARENT}`), 'creates the table "parent"');
  stops(`${EXPORT}\nSELECT 1;`, "Expected nothing more");
  // A text with its line breaks as they are, even one that has the whole statement of a table.
  stops(EXPORT.replace("VALUES('p')", `VALUES('p\n${PARENT}')`), 'whole row of "parent"');
  stops(EXPORT.replace("VALUES('p')", `VALUES('p);\nINSERT INTO "parent" (')`), 'whole row of "parent"');
  stops(`${START}CREATE TABLE a (v TEXT DEFAULT '\nCREATE TABLE b (id);\n');\n  CREATE TABLE b (id);`, 'creates the table "b"');
  // A row that SQLite refuses, with another after it.
  stops(EXPORT.replace(`VALUES('p');\n`, `VALUES('p');\nINSERT INTO "parent" ("id") VALUES('p');\nINSERT INTO "parent" ("id") VALUES('q');\n`), "has 3 rows in the export and SQLite took 2");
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
