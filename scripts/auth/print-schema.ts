// Prints the SQL Better Auth needs for the Worker's exact options, using the documented
// getMigrations API against an empty in-memory SQLite. Review the output before committing a
// migration; never run auth migrations per request or from a public route.
//   bun scripts/auth/print-schema.ts > /tmp/auth.sql
// tests/auth-schema.test.ts compares the same plan with the committed migrations.
import { Database } from "bun:sqlite";
import type { BetterAuthOptions } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { authOptions } from "../../worker/auth";

const config = {
  appEnv: "test" as const,
  baseURL: "http://localhost:3000",
  secret: "schema-generation-only-secret-0000000000",
  emailFrom: "Linklog <no-reply@linklog.localhost>",
  emailDailyLimit: 1,
  google: null,
};

/** What Better Auth would run on `database` to hold everything the Worker's options write. */
export const authSchemaPlan = (database: NonNullable<BetterAuthOptions["database"]>, extra: Pick<BetterAuthOptions, "user"> = {}) =>
  getMigrations({ ...authOptions(config, database, { send() {} }, () => {}, null), ...extra });

if (import.meta.main) console.log(await (await authSchemaPlan(new Database(":memory:"))).compileMigrations());
