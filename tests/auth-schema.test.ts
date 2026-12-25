// The Worker does not compare its tables with what Better Auth expects while it serves a request
// (advanced.database.validateSchema in worker/auth.ts), so this file does it before a merge: the
// committed migrations, applied to an empty database, against the tables Better Auth would create.
import { describe, expect, test } from "bun:test";
import { authSchemaPlan } from "../scripts/auth/print-schema";
import { TestD1 } from "./support/d1";

type Row = Record<string, string | number | null>;

/** Everything a write or a lookup depends on, one line each. Index names and column order do not matter. */
function shape(db: TestD1, table: string) {
  const rows = (sql: string) => db.sqlite.query(sql).all() as Row[];
  return [
    ...rows(`SELECT * FROM pragma_table_info('${table}')`).map((c) =>
      [`${table}.${c.name}`, String(c.type).toLowerCase(), c.pk ? "primary key" : "", c.notnull ? "not null" : "", c.dflt_value === null ? "" : `default ${c.dflt_value}`].filter(Boolean).join(" ")),
    ...rows(`SELECT * FROM pragma_index_list('${table}')`).map((i) => {
      const columns = rows(`SELECT name FROM pragma_index_info('${i.name}') ORDER BY seqno`).map((c) => c.name);
      return `${table} ${i.unique ? "unique" : "index"} (${columns})${i.partial ? " partial" : ""}`;
    }),
    ...rows(`SELECT * FROM pragma_foreign_key_list('${table}')`).map((f) => `${table}.${f.from} references ${f.table}(${f.to}) on delete ${String(f.on_delete).toLowerCase()}`),
  ];
}

// What the migrations add to Better Auth's tables on purpose (see 0026_api_keys.sql).
const OURS = ["apikey.referenceId references user(id) on delete cascade"];

/** How the auth tables in `db` differ from the ones Better Auth creates on an empty database. */
async function drift(db: TestD1, extra?: Parameters<typeof authSchemaPlan>[1]) {
  const fresh = new TestD1();
  const plan = await authSchemaPlan(fresh.d1, extra);
  await plan.runMigrations();
  const tables = plan.toBeCreated.map((t) => t.table);
  const expected = tables.flatMap((t) => shape(fresh, t)), actual = tables.flatMap((t) => shape(db, t));
  return {
    tables: tables.sort(),
    missing: expected.filter((line) => !actual.includes(line)),
    unexpected: actual.filter((line) => !expected.includes(line) && !OURS.includes(line)),
  };
}

/** Recreates an empty auth table from an edited copy of its own definition. */
function redefine(db: TestD1, table: string, from: string, to: string) {
  const { sql } = db.sqlite.query("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as { sql: string };
  const indexes = db.sqlite.query("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(table) as { sql: string }[];
  if (!sql.includes(from)) throw new Error(`${table} has no ${from}`);
  db.sqlite.exec(`PRAGMA foreign_keys=OFF; DROP TABLE "${table}"; ${sql.replace(from, to)}; ${indexes.map((i) => `${i.sql};`).join(" ")} PRAGMA foreign_keys=ON;`);
}

describe("the migrated auth tables hold what Better Auth writes", () => {
  test("every migration applied to an empty database gives Better Auth's own tables", async () => {
    expect(await drift(await TestD1.migrated())).toEqual({
      tables: ["account", "apikey", "rateLimit", "session", "user", "verification"],
      missing: [],
      unexpected: [],
    });
  });

  test("a missing migration is found", async () => {
    const { missing } = await drift(await TestD1.migrated("0025"));
    expect(missing).toContain("apikey.key text not null");
    expect(missing.every((line) => line.startsWith("apikey"))).toBe(true);
  });

  for (const [name, table, from, to, missing, unexpected] of [
    ["a missing column", "session", '"userAgent" text, ', "", ["session.userAgent text"], []],
    ["a required column Better Auth never writes", "account", '"scope" text', '"scope" text, "issuer" text not null', [], ["account.issuer text not null"]],
    ["a changed type", "rateLimit", '"lastRequest" bigint', '"lastRequest" text', ["rateLimit.lastRequest bigint not null"], ["rateLimit.lastRequest text not null"]],
    ["a column that became nullable", "user", '"email" text not null', '"email" text', ["user.email text not null"], ["user.email text"]],
    ["a lost UNIQUE", "session", '"token" text not null unique', '"token" text not null', ["session unique (token)"], []],
    ["a lost cascade", "session", " on delete cascade", "", ["session.userId references user(id) on delete cascade"], ["session.userId references user(id) on delete no action"]],
  ] as const) {
    test(`${name} is found`, async () => {
      const db = await TestD1.migrated();
      redefine(db, table, from, to);
      expect(await drift(db)).toMatchObject({ missing, unexpected });
    });
  }

  test("a lost index is found", async () => {
    const db = await TestD1.migrated();
    db.sqlite.exec('DROP INDEX "apikey_key_idx"');
    expect(await drift(db)).toMatchObject({ missing: ["apikey index (key)"], unexpected: [] });
  });

  test("a column that new Better Auth options need is found", async () => {
    const extra = { user: { additionalFields: { locale: { type: "string", required: true } } } } as const;
    expect(await drift(await TestD1.migrated(), extra)).toMatchObject({ missing: ["user.locale text not null"], unexpected: [] });
  });
});
