// Makes a copy of a `wrangler d1 export` that an empty D1 accepts. The export writes the rows of a table before it creates
// the tables they refer to (`batches` before "user"), so restoring it as it is fails: "no such table: main.user". The copy
// has the same statements with every CREATE TABLE first. The original isn't changed.
//
// It also keeps `BEGIN TRANSACTION` out of the texts, with a replace() that puts it back: in a file that has it anywhere,
// `wrangler d1 execute --local` deletes the first `BEGIN TRANSACTION;` and the first `COMMIT;`, and refuses it if one is left.
//
//   bun scripts/order-d1-export.ts local/linklog.sql local/linklog.restore.sql
//
// It isn't a SQL parser. It knows the layout that wrangler 4 writes from a local D1 (`dumpSql` in miniflare): tables, each
// with its rows, one per line and only of plain values; then the indexes, triggers and views. SQLite, in memory, runs each
// statement by itself and says where each CREATE ends. At anything else it stops: it doesn't run it, and writes nothing.
import { Database } from "bun:sqlite";
import { linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const START = "PRAGMA defer_foreign_keys=TRUE;", COUNTERS = "DELETE FROM sqlite_sequence;";
// A text has no line break: each is written as \n or \r, with a replace() around the text that puts it back.
const TEXT = String.raw`'[^'\n\r]*(?:''[^'\n\r]*)*'`, CR = String.raw`replace\(${TEXT},'\\r',char\(13\)\)`;
const VALUE = String.raw`(?:NULL|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|X'[0-9a-f]*'|${TEXT}|${CR}|replace\((?:${TEXT}|${CR}),'\\n',char\(10\)\))`;
const NAME = `"(?:[^"\\n]|"")+"`;
const ROW = new RegExp(`^INSERT INTO ${NAME} \\(${NAME}(?:,${NAME})*\\) VALUES\\(${VALUE}(?:,${VALUE})*\\);$`);

const PHRASE = "BEGIN TRANSACTION";
/** The same row, without the phrase in it. */
function withoutPhrase(row: string) {
  if (!row.includes(PHRASE)) return row;
  // Short, and in none of the row's own texts.
  let n = 0;
  while (row.includes(`BEGIN~${n}~`)) n++;
  const mark = `BEGIN~${n}~`;
  return row.replace(new RegExp(TEXT, "g"), (text) => (text.includes(PHRASE) ? `replace(${text.replaceAll(PHRASE, mark)},'${mark}','BEGIN'||' TRANSACTION')` : text));
}

/** The export with its tables first. Throws if it isn't laid out as expected. */
export function tablesFirst(sql: string) {
  const tables: string[] = [], rows: string[] = [], rest: string[] = [];
  const db = new Database(":memory:");
  const run = (statement: string) => {
    const prepared = db.prepare(statement);
    try {
      prepared.run();
    } finally {
      prepared.finalize();
    }
  };
  // Before the indexes, as when the copy is restored.
  const checkReferences = () => {
    if (db.query("PRAGMA foreign_key_check").get()) throw new Error("Some rows refer to others that aren't in the export. It may be cut short.");
  };
  /** The CREATE statement at the start of a line, `from`: up to the first `;` that ends a line and leaves a whole statement. */
  const create = (from: number) => {
    let error: unknown;
    for (let end = sql.indexOf(";", from); end >= 0; end = sql.indexOf(";", end + 1)) {
      if (end + 1 < sql.length && sql[end + 1] !== "\n") continue;
      const text = sql.slice(from, end + 1);
      try {
        run(text);
      } catch (e) {
        error = e;
        continue;
      }
      // What SQLite kept has to be all of it. It drops the IF NOT EXISTS that the export adds to some tables.
      const kept = db.query("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid DESC LIMIT 1").get() as { sql: string } | null;
      if (`${kept?.sql};` !== text.replace(/^CREATE TABLE IF NOT EXISTS /, "CREATE TABLE ")) break;
      return text;
    }
    throw new Error(`Expected one whole CREATE statement at character ${from}. ${error ?? ""}`);
  };
  try {
    db.exec("PRAGMA foreign_keys=OFF; BEGIN;");
    if (!sql.startsWith(`${START}\n`)) throw new Error(`Not a D1 export: it doesn't start with ${START}`);
    for (let at = START.length + 1; at < sql.length; ) {
      const end = sql.indexOf("\n", at), line = sql.slice(at, end < 0 ? sql.length : end);
      let statement = line;
      if (!rest.length && line.startsWith("CREATE TABLE ")) tables.push((statement = create(at)));
      else if (/^CREATE (UNIQUE )?(INDEX|TRIGGER|VIEW) /.test(line)) {
        if (!rest.length) checkReferences();
        rest.push((statement = create(at)));
      } else if (!rest.length && (line === COUNTERS || ROW.test(line))) {
        const row = withoutPhrase(line);
        run(row);
        rows.push(row);
      } else throw new Error(`The line at character ${at} isn't one that an export has there.`);
      at += statement.length + 1;
    }
    if (!tables.length) throw new Error("The export creates no table.");
    if (!rest.length) checkReferences();
  } finally {
    db.close();
  }
  return [START, ...tables, ...rows, ...rest].join("\n") + (sql.endsWith("\n") ? "\n" : "");
}

if (import.meta.main) {
  const [input, output, ...more] = process.argv.slice(2);
  try {
    if (!input || !output || more.length) throw new Error("Usage: bun scripts/order-d1-export.ts <export.sql> <copy.sql>");
    const bytes = readFileSync(input), sql = bytes.toString("utf8");
    if (!Buffer.from(sql).equals(bytes)) throw new Error("The export isn't UTF-8.");
    const copy = tablesFirst(sql), part = `${output}.part`;
    // Neither goes over a file that is there, the original included, and `output` only exists once it is whole. Only its owner
    // can read it: it has everything in the database.
    writeFileSync(part, "", { flag: "wx", mode: 0o600 });
    try {
      writeFileSync(part, copy);
      linkSync(part, output);
    } finally {
      rmSync(part);
    }
    console.log(`Wrote ${output}. Restore that one, into an empty database.`);
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : error}\nNo copy was written.`);
    process.exit(1);
  }
}
