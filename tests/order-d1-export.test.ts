// The copy of a D1 export that can be restored (scripts/order-d1-export.ts). With wrangler's own export: scripts/check-d1-export.ts.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tablesFirst } from "../scripts/order-d1-export";
import { statements } from "./support/d1";

const START = "PRAGMA defer_foreign_keys=TRUE;";
const CHILD = `CREATE TABLE child (\n  id TEXT, -- it isn't "parent";\n  parent TEXT REFERENCES "parent"(id), n REAL, b BLOB\n);`;
const ROWS = [
  `INSERT INTO "child" ("id","parent","n","b") VALUES(replace(replace('It''s; a\\r\\nCREATE TABLE child (id);\\n'');','\\r',char(13)),'\\n',char(10)),'p',-1.5e-7,X'00ff');`,
  `INSERT INTO "child" ("id","parent","n","b") VALUES('VALUES(''\\n'');',NULL,9e999,NULL);`,
];
const PARENT = `CREATE TABLE IF NOT EXISTS "parent" (id TEXT PRIMARY KEY);`, P = `INSERT INTO "parent" ("id") VALUES('p');`;
const COUNTED = "CREATE TABLE counted (id INTEGER PRIMARY KEY AUTOINCREMENT);", COUNTERS = ["DELETE FROM sqlite_sequence;", `INSERT INTO "sqlite_sequence" ("name","seq") VALUES('counted',7);`];
const REST = ["CREATE INDEX child_parent ON child(parent);", `CREATE TRIGGER t AFTER INSERT ON child BEGIN\n  DELETE FROM parent;\n  UPDATE child SET n=CASE WHEN n THEN 1 END;\nEND;`];
const lines = (...all: (string | string[])[]) => all.flat().join("\n");
const EXPORT = lines(START, CHILD, ROWS, PARENT, P, COUNTED, COUNTERS, REST);

test("every table is created first, and nothing else moves or changes", () => {
  const copy = tablesFirst(EXPORT);
  expect(copy).toBe(lines(START, CHILD, PARENT, COUNTED, ROWS, P, COUNTERS, REST));
  expect(tablesFirst(`${EXPORT}\n`)).toBe(`${copy}\n`);
  expect(tablesFirst(copy)).toBe(copy);
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys=ON; BEGIN; PRAGMA defer_foreign_keys=TRUE;");
  for (const statement of statements(copy)) db.query(statement).run();
  db.exec("COMMIT");
  expect(db.query("SELECT id,parent,n FROM child").all()).toEqual([{ id: "It's; a\r\nCREATE TABLE child (id);\n');", parent: "p", n: -1.5e-7 }, { id: "VALUES('\\n');", parent: null, n: Infinity }]);
  expect(db.query("SELECT seq FROM sqlite_sequence").all()).toEqual([{ seq: 7 }]);
});

test("no text has BEGIN TRANSACTION for wrangler to delete, and each is still the same", () => {
  const text = "BEGIN TRANSACTION; it''s; COMMIT;\\nBEGIN~0~ BEGIN TRANSACTION~1~;", many = "BEGIN TRANSACTION;".repeat(3000), table = "CREATE TABLE a (v TEXT);";
  const copy = tablesFirst(lines(START, table, `INSERT INTO "a" ("v") VALUES(replace('${text}','\\n',char(10)));`, `INSERT INTO "a" ("v") VALUES('${many}');`));
  expect(copy).not.toContain("BEGIN TRANSACTION");
  // A row stays about as long as it was: D1 refuses one over 100,000 bytes.
  expect(copy.length).toBeLessThan(lines(START, table).length + many.length + 400);
  const db = new Database(":memory:");
  for (const statement of statements(copy)) db.query(statement).run();
  expect(db.query("SELECT v FROM a").all()).toEqual([{ v: "BEGIN TRANSACTION; it's; COMMIT;\nBEGIN~0~ BEGIN TRANSACTION~1~;" }, { v: many }]);
});

test("it stops at an export that isn't laid out as expected", () => {
  const stops = (sql: string, message: string) => expect(() => tablesFirst(sql)).toThrow(message);
  const instead = (of: string, text: string) => {
    expect(EXPORT.split(of)).toHaveLength(2);
    return EXPORT.replace(of, () => text);
  };
  stops(lines(CHILD, PARENT), "Not a D1 export");
  stops(`${START}\n`, "creates no table");
  // Cut short: in a value, in a CREATE, and between two tables.
  stops(EXPORT.slice(0, EXPORT.indexOf("char(10)")), "isn't one that an export has");
  stops(EXPORT.slice(0, -5), "one whole CREATE");
  stops(lines(START, CHILD, ROWS), "cut short");
  // A reference that needs an index, which the copy would have too late.
  stops(lines(START, "CREATE TABLE a (id TEXT);", "CREATE TABLE b (a TEXT REFERENCES a(id));", `INSERT INTO "b" ("a") VALUES('x');`, "CREATE UNIQUE INDEX i ON a(id);"), "foreign key mismatch");
  // Statements it doesn't know, on their own line or after another.
  stops(instead(P, lines(P, "SELECT 1;")), "isn't one that an export has");
  stops(instead(P, `${P} ${P}`), "isn't one that an export has");
  stops(instead(PARENT, `${PARENT} SELECT 1;`), "one whole CREATE");
  stops(instead(P, `INSERT INTO "parent" ("id") VALUES((SELECT count(*) FROM sqlite_schema));`), "isn't one that an export has");
  // Texts with their line breaks as they are, even with the whole statement of a table and quotes that add up.
  stops(instead(P, `INSERT INTO "parent" ("id") VALUES('p'';\n${COUNTED}\n''');`), "isn't one that an export has");
  // Rows after a trigger, which would run for them.
  stops(lines(EXPORT, P.replace("'p'", "'q'")), "isn't one that an export has");
  // A row that SQLite refuses, with another after it.
  stops(instead(P, lines(P, P, P.replace("'p'", "'q'"))), "UNIQUE constraint failed");
});

test("the command writes a private copy, never over a file, and nothing when it stops", () => {
  const dir = mkdtempSync(join(tmpdir(), "linklog-order-"));
  try {
    const [input, output, other] = [join(dir, "export.sql"), join(dir, "copy.sql"), join(dir, "other.sql")];
    const run = (...args: string[]) => Bun.spawnSync(["bun", "scripts/order-d1-export.ts", ...args]).exitCode;
    writeFileSync(input, EXPORT);
    expect(run(input, output)).toBe(0);
    expect(readFileSync(output, "utf8")).toBe(tablesFirst(EXPORT));
    expect(statSync(output).mode & 0o777).toBe(0o600);
    expect([run(input, output), run(input, input), run(input)]).toEqual([1, 1, 1]);
    expect(readFileSync(input, "utf8")).toBe(EXPORT);
    // What it doesn't know never runs: this one would create the file.
    writeFileSync(input, lines(EXPORT, `ATTACH DATABASE '${other}' AS x;`, "CREATE TABLE x.t (id);"));
    expect([run(input, other), existsSync(other)]).toEqual([1, false]);
    writeFileSync(input, Buffer.concat([Buffer.from(EXPORT), Buffer.from([0xff])]));
    expect(run(input, other)).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(["copy.sql", "export.sql"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
