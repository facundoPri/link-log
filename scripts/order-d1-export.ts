// Makes a copy of a `wrangler d1 export` that an empty D1 accepts. The export writes the rows of a table before it creates
// the tables they refer to (`batches` before "user"), so restoring it as it is fails: "no such table: main.user". The copy
// has the same statements with every CREATE TABLE first. The original isn't changed.
//
//   bun scripts/order-d1-export.ts local/linklog.sql local/linklog.restore.sql
//
// It doesn't parse SQL. SQLite reads the export in memory and says which tables it creates, and the text of each has to be in
// the file exactly once, at the start of a line. If not, or if SQLite can't read the file, it stops and writes nothing.
import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";

const START = "PRAGMA defer_foreign_keys=TRUE;\n";

/** The export with its tables first. Throws if it isn't written as expected. */
export function tablesFirst(sql: string) {
  if (!sql.startsWith(START)) throw new Error(`Not a D1 export: it doesn't start with ${START.trim()}`);
  const db = new Database(":memory:");
  let tables: { name: string; sql: string }[];
  try {
    db.exec("PRAGMA foreign_keys=OFF");
    db.exec(sql);
    tables = db.query("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all() as typeof tables;
  } finally {
    db.close();
  }
  if (!tables.length) throw new Error("The export creates no table.");
  const found = tables.map((table) => {
    // SQLite drops the IF NOT EXISTS that the export adds to some.
    const texts = [table.sql, table.sql.replace(/^CREATE TABLE /, "CREATE TABLE IF NOT EXISTS ")].map((text) => `\n${text};\n`);
    const places = [...new Set(texts)].flatMap((text) => {
      const at: { start: number; end: number }[] = [];
      for (let i = sql.indexOf(text); i >= 0; i = sql.indexOf(text, i + 1)) at.push({ start: i + 1, end: i + text.length });
      return at;
    });
    if (places.length !== 1) throw new Error(`The statement that creates "${table.name}" is in the export ${places.length} times, not once.`);
    return places[0]!;
  }).sort((a, b) => a.start - b.start);
  let rest = "", from = START.length;
  for (const { start, end } of found) (rest += sql.slice(from, start)), (from = end);
  return START + found.map(({ start, end }) => sql.slice(start, end)).join("") + rest + sql.slice(from);
}

if (import.meta.main) {
  const [input, output, ...more] = process.argv.slice(2);
  try {
    if (!input || !output || more.length) throw new Error("Usage: bun scripts/order-d1-export.ts <export.sql> <copy.sql>");
    const bytes = readFileSync(input), sql = bytes.toString("utf8");
    if (!Buffer.from(sql).equals(bytes)) throw new Error("The export isn't UTF-8.");
    // `wx`: never over a file that is there, the original included. Only its owner can read it: it has everything in the database.
    writeFileSync(output, tablesFirst(sql), { flag: "wx", mode: 0o600 });
    console.log(`Wrote ${output}. Restore that one, into an empty database.`);
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : error}\nNothing was written.`);
    process.exit(1);
  }
}
