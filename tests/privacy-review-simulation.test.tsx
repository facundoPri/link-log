// The simulated notice in the app for accounts the first privacy email didn't settle (FAC-176): a synthetic clock and
// accounts. It sends nothing, writes nothing and takes no account out of review.
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { DataUseNotice } from "../src/components/DataUseNotice";
import type { DataUseChange } from "../src/types";
import { dataUseChange, UNSETTLED } from "../worker/privacy-review-simulation";
import { createTestAuth, testSession } from "./support/auth.test-instance";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";

const START = "2031-03-01T00:00:00Z", ANA = "ana@linklog.test", BRUNO = "bruno@linklog.test";
const simulation = (now: string, accounts = `${ANA}=bounced`, start = START) => `${start}@${now},${accounts}`;
const env = (PRIVACY_REVIEW_SIMULATION?: string, APP_ENV = "test") => ({ APP_ENV, PRIVACY_REVIEW_SIMULATION }) as Env;
const at = (now: string, start = START) => dataUseChange(env(simulation(now, undefined, start)), ANA);
const FIRST = "2031-02-01T00:00:00.000Z", IN_FORCE = "2031-02-15T00:00:00.000Z";

describe("when it shows, and what is past by then", () => {
  test("14 days from the first notice to the new uses, and 14 more to the limits", () => {
    expect(at("2031-01-31T23:59:59.999Z")).toBeNull();
    expect(at(FIRST)).toEqual({ uses: { at: IN_FORCE, past: false }, limits: { at: "2031-03-01T00:00:00.000Z", past: false } });
    const past = (now: string) => [at(now)!.uses.past, at(now)!.limits.past];
    expect(past("2031-02-14T23:59:59.999Z")).toEqual([false, false]);
    expect(past(IN_FORCE)).toEqual([true, false]);
    expect(past("2031-02-28T23:59:59.999Z")).toEqual([true, false]);
    expect(past(START)).toEqual([true, true]);
    expect(past("2032-01-01T00:00:00Z")).toEqual([true, true]);
  });
  test("counts days across a leap month and a year", () => {
    expect(at("2031-12-04T00:00:00Z", "2032-01-01T00:00:00Z")!.uses.at).toBe("2031-12-18T00:00:00.000Z");
    expect(at("2031-12-03T23:59:59.999Z", "2032-01-01T00:00:00Z")).toBeNull();
    expect(at("2032-02-02T00:00:00Z", "2032-03-01T00:00:00Z")!.uses.at).toBe("2032-02-16T00:00:00.000Z");
  });
});

describe("what it says", () => {
  const text = (change: DataUseChange) => renderToStaticMarkup(<DataUseNotice change={change} covered={false} />).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  test("the two new uses, and each date as future or past", () => {
    const before = text(at(FIRST)!), between = text(at("2031-02-20T00:00:00Z")!), after = text(at("2031-03-05T00:00:00Z")!);
    expect(before).toContain("Linklog starts using account data in two new ways on February 15, 2031 (UTC)");
    expect(before).toContain("Plan limits start on March 1, 2031 (UTC)");
    expect(between).toContain("Linklog started using account data in two new ways on February 15, 2031 (UTC)");
    expect(between).toContain("Plan limits start on March 1, 2031 (UTC)");
    expect(after).toContain("Linklog started using");
    expect(after).toContain("Plan limits started on March 1, 2031 (UTC)");
    for (const said of [before, between, after]) {
      expect(said).toContain("Email addresses: to send notices about the service");
      expect(said).toContain("Activity and libraries: to count what each account uses of its plan");
    }
  });
  test("the region that announces it is polite and starts empty: a reader only says what is put in one it already knows", () => {
    for (const covered of [false, true]) expect(renderToStaticMarkup(<DataUseNotice change={at(FIRST)!} covered={covered} />)).toMatch(/^<p role="status" aria-live="polite" class="sr-only"><\/p><section /);
  });
  test("not why this account has it, nor whose it is", () => {
    expect(text(at(FIRST)!)).not.toMatch(/review|bounce|verif|deliver|couldn|fail|@|policy|published/i);
  });
});

describe("which accounts have it", () => {
  let db: TestD1, ana: string, bruno: string;
  beforeAll(async () => {
    db = await TestD1.migrated();
    const made = makeEnv(db);
    [ana, bruno] = [(await testSession(made.env, ANA)).cookie, (await testSession(made.env, BRUNO)).cookie];
  });
  const VALUE = simulation("2031-02-20T00:00:00Z");
  const library = async (cookie: string, overrides: Record<string, unknown> = { PRIVACY_REVIEW_SIMULATION: VALUE }, path = "/api/library?links=0", headers = {}) => {
    const made = makeEnv(db, overrides);
    const response = await client(made.env, overrides.BETTER_AUTH_URL as string | undefined)(path, { cookie, headers });
    return { made, status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  /** Every row of the database but the sessions, which any request may renew. */
  const rows = async () => {
    const { results } = await db.d1.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'session'").all<{ name: string }>();
    return JSON.stringify(await Promise.all(results.map(async ({ name }) => [name, (await db.d1.prepare(`SELECT * FROM "${name}"`).all()).results])));
  };

  test("the one in review, never another", async () => {
    expect((await library(ana)).body.dataUse).toEqual(at("2031-02-20T00:00:00Z"));
    expect((await library(bruno)).body).not.toHaveProperty("dataUse");
  });
  test("the same answer whatever the reason, which it doesn't give", async () => {
    expect(UNSETTLED).toEqual(["bounced", "unknown", "unresolved"]);
    const answers = await Promise.all([...UNSETTLED, "2031-02-18T00:00:00Z"].map(async (why) => JSON.stringify((await library(ana, { PRIVACY_REVIEW_SIMULATION: simulation("2031-02-20T00:00:00Z", `${ANA}=${why}`) })).body)));
    expect(new Set(answers).size).toBe(1);
    expect(answers[0]).toContain("dataUse");
    expect(answers[0]).not.toMatch(/bounced|unknown|unresolved|02-18|review|linklog\.test/);
  });
  test("an earlier account verified late stays in review, before and after the new uses start", () => {
    const verified = (moment: string, now = moment) => dataUseChange(env(simulation(now, `${BRUNO}=${moment}`)), BRUNO);
    for (const moment of ["2031-02-01T00:00:00.001Z", "2031-02-14T23:59:59.999Z", IN_FORCE, "2031-02-20T00:00:00Z", START, "2032-06-01T00:00:00Z"]) {
      expect(verified(moment)).toEqual(at(moment));
      expect(verified(moment)!.uses.past).toBe(Date.parse(moment) >= Date.parse(IN_FORCE));
      expect(verified(moment, "2033-01-01T00:00:00Z")).not.toBeNull();
    }
    for (const moment of ["2030-06-01T00:00:00Z", FIRST]) expect(verified(moment, START)).toBeNull();
  });
  test("not one whose email arrived, or with no known reason", () => {
    for (const accounts of [`${ANA}=delivered`, `${ANA}=`, ANA, "", `${BRUNO}=bounced`]) expect(dataUseChange(env(simulation(START, accounts)), ANA)).toBeNull();
  });
  test("only made-up addresses: .test is reserved", () => {
    expect(dataUseChange(env(simulation(START, "ana@example.com=bounced")), "ana@example.com")).toBeNull();
  });
  test("reading it or signing in again changes nothing and sends nothing: it is still there", async () => {
    const before = await rows();
    const first = await library(ana);
    await library(ana);
    const { userId } = (await db.d1.prepare('SELECT id AS userId FROM "user" WHERE email=?').bind(ANA).first<{ userId: string }>())!;
    const { test: utils } = await createTestAuth(first.made.env).$context;
    const again = (await utils.login({ userId })).cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    expect(again).not.toBe(ana);
    expect((await library(again)).body.dataUse).toEqual(first.body.dataUse);
    expect(first.made.outbox).toEqual([]);
    expect(await rows()).toBe(before);
  });

  const DEPLOYED = { BETTER_AUTH_URL: "https://linklog.example", BETTER_AUTH_SECRET: "k9".repeat(24), EMAIL_FROM: "auth@linklog.example", PRIVACY_REVIEW_SIMULATION: VALUE };
  for (const APP_ENV of ["production", "preview"])
    test(`${APP_ENV} never says it, even with the value set`, async () => {
      const deployed = makeEnv(db, { ...DEPLOYED, APP_ENV });
      const { cookie } = await testSession(deployed.env, `${APP_ENV}@linklog.test`);
      const { status, body } = await library(cookie, { ...DEPLOYED, APP_ENV, PRIVACY_REVIEW_SIMULATION: simulation("2031-02-20T00:00:00Z", `${APP_ENV}@linklog.test=bounced`) });
      expect(status).toBe(200);
      expect(body).not.toHaveProperty("dataUse");
      expect(dataUseChange(env(VALUE, APP_ENV), ANA)).toBeNull();
    });
  test("nor does a request ask for it", async () => {
    const { status, body } = await library(ana, {}, `/api/library?links=0&PRIVACY_REVIEW_SIMULATION=${encodeURIComponent(VALUE)}&dataUse=1`, { "x-privacy-review-simulation": VALUE });
    expect(status).toBe(200);
    expect(body).not.toHaveProperty("dataUse");
  });
  test("no deployed configuration has the value", () => {
    for (const file of ["wrangler.jsonc", ".github/workflows/deploy-production.yml", ".github/workflows/pr-preview.yml", "scripts/preview/model.ts"]) expect(readFileSync(file, "utf8")).not.toContain("PRIVACY_REVIEW_SIMULATION");
  });
  test("it and the sign-up form's notice don't turn each other on", async () => {
    expect(dataUseChange({ APP_ENV: "test", FREE_PLAN_SIMULATION: `${START}@${START}` } as Env, ANA)).toBeNull();
    expect((await library(ana, { PRIVACY_REVIEW_SIMULATION: VALUE }, "/api/sign-in-methods")).body).toEqual({ google: false });
  });
  test("a value that isn't a first of the month and a clock is off", () => {
    for (const value of [undefined, "", `,${ANA}=bounced`, `${START},${ANA}=bounced`, simulation("soon"), simulation(START, undefined, "2031-03-02T00:00:00Z")]) expect(dataUseChange(env(value), ANA)).toBeNull();
  });
});
