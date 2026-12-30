// Makes a copy of a `wrangler d1 export` that an empty D1 accepts. The export writes the rows of a table before it creates
// the tables they refer to (`batches` before "user"), so restoring it as it is fails: "no such table: main.user". The copy
// has the same statements with every CREATE TABLE first. The original isn't changed.
//
//   bun scripts/order-d1-export.ts local/linklog.sql local/linklog.restore.sql
//
// It doesn't parse SQL. It only takes the layout that wrangler 4 writes, which it checks from the first character to the last:
// each table followed by its rows, one INSERT per line with the line breaks of the texts escaped, then the counters of
// AUTOINCREMENT, the indexes and the triggers. SQLite reads the export in memory to say what each of those is and how many
// rows there are. At anything else it stops and writes nothing.
import { Database } from "bun:sqlite";
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const START = "PRAGMA defer_foreign_keys=TRUE;\n";

type Item = { type: string; name: string; sql: string };

/** The export with its tables first. Throws if it isn't laid out as expected. */
export function tablesFirst(sql: string) {
  if (!sql.startsWith(START)) throw new Error(`Not a D1 export: it doesn't start with ${START.trim()}`);
  const db = new Database(":memory:");
  let at = START.length, tables = "", rows = "", rest = "";
  /** Takes `item`'s own statement, which has to be the next thing in the export. */
  const create = (item: Item) => {
    // SQLite drops the IF NOT EXISTS that the export adds to some tables.
    const text = [item.sql, item.sql.replace(/^CREATE TABLE /, "CREATE TABLE IF NOT EXISTS ")].map((t) => `${t};`).find((t) => sql.startsWith(t, at));
    const end = at + (text?.length ?? 0);
    if (!text || (end < sql.length && sql[end] !== "\n")) throw new Error(`Expected the statement that creates the ${item.type} "${item.name}" at character ${at}.`);
    at = end + 1;
    return `${text}\n`;
  };
  try {
    db.exec("PRAGMA foreign_keys=OFF");
    db.exec(sql);
    const items = db.query("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type<>'table',name='sqlite_sequence',type,rowid").all() as Item[];
    for (const item of items) {
      if (item.type !== "table") {
        rest += create(item);
        continue;
      }
      // SQLite makes this one by itself, so the export empties it instead of creating it.
      if (item.name === "sqlite_sequence") rows += create({ ...item, sql: "DELETE FROM sqlite_sequence" });
      else tables += create(item);
      let written = 0;
      for (const start = `INSERT INTO "${item.name}" (`; sql.startsWith(start, at); written++) {
        const end = sql.indexOf("\n", at), line = sql.slice(at, end < 0 ? sql.length : end);
        // An odd number of quotes: the line ends inside a text, so the export doesn't escape line breaks.
        if (!line.endsWith(");") || line.split("'").length % 2 === 0) throw new Error(`Expected a whole row of "${item.name}" in the line at character ${at}.`);
        rows += `${line}\n`;
        at += line.length + 1;
      }
      // Bun's exec() says nothing of a row that a constraint refused, unless it is the last one.
      const { loaded } = db.query(`SELECT count(*) loaded FROM "${item.name}"`).get() as { loaded: number };
      if (loaded !== written) throw new Error(`"${item.name}" has ${written} rows in the export and SQLite took ${loaded}.`);
    }
    if (!items.length || at < sql.length) throw new Error(`Expected ${items.length ? "nothing more" : "a table"} at character ${at}.`);
  } finally {
    db.close();
  }
  return START + tables + rows + rest;
}

if (import.meta.main) {
  const [input, output, ...more] = process.argv.slice(2);
  try {
    if (!input || !output || more.length) throw new Error("Usage: bun scripts/order-d1-export.ts <export.sql> <copy.sql>");
    const bytes = readFileSync(input), sql = bytes.toString("utf8");
    if (!Buffer.from(sql).equals(bytes)) throw new Error("The export isn't UTF-8.");
    const copy = tablesFirst(sql);
    // `wx`: never over a file that is there, the original included. Only its owner can read it: it has everything in the database.
    const file = openSync(output, "wx", 0o600);
    try {
      writeFileSync(file, copy);
    } catch (error) {
      rmSync(output);
      throw error;
    } finally {
      closeSync(file);
    }
    console.log(`Wrote ${output}. Restore that one, into an empty database.`);
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : error}\nNothing was written.`);
    process.exit(1);
  }
}
