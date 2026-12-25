// The simulated move to Free (FAC-176): a synthetic clock and accounts. Nothing is sent, scheduled or limited.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { FreePlanNotice } from "../src/components/FreePlanNotice";
import { madeUpAccounts, notices, timeline } from "../scripts/free-plan-simulation";
import { freePlanNotice, noticeOpens, simulatedSwitch } from "../worker/free-plan-simulation";
import { PLANS } from "../worker/plans";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";

const DAY = 86_400_000;
const env = (FREE_PLAN_SIMULATION?: string, APP_ENV = "test") => ({ APP_ENV, FREE_PLAN_SIMULATION }) as Env;
const START = Date.parse("2031-03-01T00:00:00Z");
const at = (now: number, start = START) => freePlanNotice(env(`${new Date(start).toISOString()}@${new Date(now).toISOString()}`));

describe("the notice on the sign-up form", () => {
  test("opens exactly 14 days before the first of the month, and stays", () => {
    const opens = Date.parse("2031-02-15T00:00:00Z");
    expect(at(opens - 1)).toBeNull();
    expect(at(opens)).toMatchObject({ startsAt: "2031-03-01T00:00:00.000Z", started: false });
    expect(at(START - 1)).toMatchObject({ started: false });
    expect(at(START)).toMatchObject({ started: true });
    expect(at(START + 90 * DAY)).toMatchObject({ started: true });
  });
  test("counts days, not dates, across a short month, a leap one and a year", () => {
    const opens = (start: string) => new Date(noticeOpens(Date.parse(start))).toISOString();
    expect(opens("2031-03-01T00:00:00Z")).toBe("2031-02-15T00:00:00.000Z");
    expect(opens("2032-03-01T00:00:00Z")).toBe("2032-02-16T00:00:00.000Z");
    expect(opens("2032-01-01T00:00:00Z")).toBe("2031-12-18T00:00:00.000Z");
    expect(opens("2031-05-01T00:00:00Z")).toBe("2031-04-17T00:00:00.000Z");
  });
  test("has the plan's own limits", () => {
    expect(at(START)!.limits).toEqual({ ...PLANS.free.monthly, savedLinks: PLANS.free.savedLinks, tags: PLANS.free.tags });
  });
  test("says the UTC date wherever the reader is", () => {
    const render = `import { createElement } from "react"; import { renderToStaticMarkup } from "react-dom/server"; import { FreePlanNotice } from "./src/components/FreePlanNotice"; console.log(renderToStaticMarkup(createElement(FreePlanNotice, ${JSON.stringify({ id: "n", ...at(START) })})))`;
    for (const TZ of ["America/Los_Angeles", "Asia/Tokyo"]) expect(Bun.spawnSync([process.execPath, "-e", render], { env: { ...process.env, TZ } }).stdout.toString()).toContain("March 1, 2031");
  });
  test("says the date and every limit, before and after it", () => {
    const text = (now: number) => renderToStaticMarkup(<FreePlanNotice id="n" {...at(now)!} />).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(text(START - DAY)).toContain("From March 1, 2031 (UTC), the Free plan has limits");
    expect(text(START)).toContain("Since March 1, 2031 (UTC), the Free plan has limits");
    for (const limit of ["100 new links", "100 auto-tags", "200 lens evaluations", "1,000 links", "10 tags"]) expect(text(START)).toContain(limit);
  });
});

describe("only in a simulation", () => {
  const VALUE = "2031-03-01T00:00:00Z@2031-02-20T00:00:00Z";
  const methods = async (overrides: Record<string, unknown>, path = "/api/sign-in-methods", headers = {}) => {
    const made = makeEnv(await TestD1.migrated(), overrides);
    return (await client(made.env, overrides.BETTER_AUTH_URL as string | undefined)(path, { headers })).json() as Promise<Record<string, unknown>>;
  };
  const DEPLOYED = { BETTER_AUTH_URL: "https://linklog.example", BETTER_AUTH_SECRET: "k9".repeat(24), EMAIL_FROM: "auth@linklog.example", FREE_PLAN_SIMULATION: VALUE };
  test("the local server says it, and nothing else changes", async () => {
    expect(await methods({ FREE_PLAN_SIMULATION: VALUE })).toEqual({ google: false, freePlan: at(Date.parse("2031-02-20T00:00:00Z")) });
    expect(await methods({})).toEqual({ google: false });
  });
  for (const APP_ENV of ["production", "preview"])
    test(`${APP_ENV} never does, even with the value set`, async () => {
      expect(await methods({ ...DEPLOYED, APP_ENV })).toEqual({ google: false });
      expect(freePlanNotice(env(VALUE, APP_ENV))).toBeNull();
    });
  test("nor does a request ask for it", async () => {
    const query = `?FREE_PLAN_SIMULATION=${encodeURIComponent(VALUE)}&freePlan=1&now=2031-02-20`;
    expect(await methods({}, `/api/sign-in-methods${query}`, { "x-free-plan-simulation": VALUE })).toEqual({ google: false });
  });
  test("no deployed configuration has the value", () => {
    for (const file of ["wrangler.jsonc", ".github/workflows/deploy-production.yml", ".github/workflows/pr-preview.yml", "scripts/preview/model.ts"]) expect(readFileSync(file, "utf8")).not.toContain("FREE_PLAN_SIMULATION");
  });
  test("a value that isn't a first of the month and a clock is off", () => {
    for (const value of [undefined, "", "1", "2031-03-01T00:00:00Z", "2031-03-02T00:00:00Z@2031-03-02T00:00:00Z", "2031-03-01T01:00:00Z@2031-03-02T00:00:00Z", "2031-03-01T00:00:00Z@soon", `${VALUE}@1`]) expect(simulatedSwitch(env(value))).toBeNull();
  });
});

describe("which notice each account had", () => {
  const by = (id: string) => notices(madeUpAccounts(START).find((a) => a.id === id)!, START);
  test("the email is due exactly 14 days before, once", () => {
    expect(timeline(START).map((m) => [m.clock, m["limits email"]])).toEqual([
      ["2031-02-14T23:59:59.999Z", "not yet"],
      ["2031-02-15T00:00:00.000Z", "due now"],
      ["2031-02-22T00:00:00.000Z", "was due"],
      ["2031-02-28T23:59:59.999Z", "was due"],
      ["2031-03-01T00:00:00.000Z", "was due"],
      ["2031-04-01T00:00:00.000Z", "was due"],
    ]);
  });
  test("its list is the accounts verified by then", () => {
    expect(by("verified before")).toEqual({ email: true, form: false });
    expect(by("verified at that moment")).toEqual({ email: true, form: false });
  });
  test("verifying later is not a notice", () => {
    for (const id of ["verified in the window", "verified after the 1st", "never verified"]) expect(by(id)).toEqual({ email: false, form: false });
  });
  test("a form opened before the window didn't have it, even if the account came after", () => {
    expect(by("form open across the moment")).toEqual({ email: false, form: false });
  });
  test("a form opened from then on did, whenever the address is verified", () => {
    for (const id of ["new at that moment", "new in the window", "new in the window, verified after the 1st", "new on the 1st"]) expect(by(id)).toEqual({ email: false, form: true });
  });
});
