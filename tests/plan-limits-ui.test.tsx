// FAC-176: what a plan limit says where it is reached and in Settings > Usage, and that neither shows without one.
import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { batchBody, submitInChunks } from "../src/batches";
import { UsageSection } from "../src/components/settings/UsageSection";
import { usageSummaryKey } from "../src/entities";
import { linkLimitText, planLimitText, planRefusal } from "../src/lib/link-limit";
import type { PlanLimit, PlanUsage, Usage } from "../src/types";

const resetsAt = "2027-01-01T00:00:00.000Z";
const local = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(resetsAt));
const refused = (limit: Partial<PlanLimit>, status = 403) =>
  Object.assign(new Error("The server's words."), { status, data: { code: "plan-limit", limit: { meter: "links", max: 100, left: 0, needed: 1, resetsAt, ...limit } } });

describe("reaching a limit", () => {
  test("a paste says what was saved, how many still fit and until when", () => {
    expect(planLimitText(refused({ left: 50, needed: 100 }), { saved: 100, existing: 0, left: 140 })).toEqual({
      title: "Not enough room on your plan",
      description: `100 links were saved and 140 were not. Your plan has room for 50 more until ${local}.`,
    });
    expect(planLimitText(refused({}), { saved: 0, existing: 0, left: 1 })).toEqual({
      title: "Monthly link limit reached",
      description: `This link was not saved. Your plan has room again after ${local}.`,
    });
  });
  test("a full library says how to make room instead of when", () => {
    expect(planLimitText(refused({ meter: "saved", max: 1000, resetsAt: null }), { saved: 0, existing: 0, left: 3 })).toEqual({
      title: "Your library is full",
      description: "These links were not saved. Your plan keeps up to 1,000 links. Delete some to make room.",
    });
  });
  test("a run says how many it needed, how many are left, and that nothing started", () => {
    expect(planLimitText(refused({ meter: "autotags", left: 20, needed: 50 }))).toEqual({
      title: "Not enough room on your plan",
      description: `This needs 50 auto-tags and your plan has 20 left until ${local}. Nothing was started.`,
    });
    expect(planLimitText(refused({ meter: "lenses", max: 200, needed: 1 }))).toEqual({
      title: "Monthly lens limit reached",
      description: `You have used this month's 200 lens evaluations. Your plan has room again after ${local}. Nothing was started.`,
    });
  });
  test("a run that would not fit is known before it is asked for, in the same words as the server's refusal", () => {
    const plan: PlanUsage = { id: "free", name: "Free", resetsAt, limits: [{ meter: "lenses", used: 187, max: 200 }] };
    expect(planLimitText(planRefusal(plan, "lenses", 27))!.description).toBe(`This needs 27 lens evaluations and your plan has 13 left until ${local}. Nothing was started.`);
    expect(planRefusal(plan, "lenses", 13)).toBeNull();
    expect(planRefusal({ ...plan, limits: [{ meter: "lenses", used: 230, max: 200 }] }, "lenses", 0)).toBeNull();
    expect(planLimitText(planRefusal({ ...plan, limits: [{ meter: "lenses", used: 230, max: 200 }] }, "lenses", 1))!.title).toBe("Monthly lens limit reached");
    // Plan limits are off, or Usage could not be read: the server decides.
    expect(planRefusal(undefined, "lenses", 5000)).toBeNull();
  });
  test("a run refused after part of it started does not say that nothing did", () => {
    expect(planLimitText({ ...refused({ meter: "lenses", left: 10, needed: 20 }), started: true })!.description)
      .toBe(`This needs 20 lens evaluations and your plan has 10 left until ${local}. Nothing else was started.`);
  });
  test("a tag limit keeps the server's words, which say which case it is", () => {
    expect(planLimitText(refused({ meter: "tags", max: 10, resetsAt: null }), { saved: 0, existing: 0, left: 2 })).toEqual({ title: "Tag limit reached", description: "The server's words." });
  });
  test("any other error is not a plan limit, and a plan limit is not the hourly one", () => {
    for (const e of [refused({}, 500), Object.assign(new Error("x"), { status: 403, data: { code: "lens-scope" } }), new Error("Failed to fetch"), null]) expect(planLimitText(e)).toBeNull();
    expect(linkLimitText(refused({}), { saved: 0, existing: 0, left: 1 })).toBeNull();
  });
});

describe("a selection of more than 100 links", () => {
  const ids = Array.from({ length: 240 }, (_, i) => `l${i}`);
  test("names the whole selection in its first request only, and a refusal there stops the rest", async () => {
    const sent: [number, number | undefined][] = [];
    await submitInChunks(ids, async (chunk, selection) => (sent.push([chunk.length, selection?.length]), { batchId: "b" }));
    expect(sent).toEqual([[100, 240], [100, undefined], [40, undefined]]);
    let calls = 0;
    await expect(submitInChunks(ids, async () => { calls++; throw refused({ meter: "autotags" }); })).rejects.toThrow("The server's words.");
    expect(calls).toBe(1);
  });
  test("a later request refused is marked as coming after others that started", async () => {
    let calls = 0;
    const run = submitInChunks(ids, async () => { if (calls++) throw refused({ meter: "autotags" }); return { batchId: "b" }; });
    await expect(run).rejects.toMatchObject({ started: true });
  });
  test("a selection too long for one request is cut: no plan runs that many", async () => {
    const many = Array.from({ length: 53_000 }, () => crypto.randomUUID());
    const bytes: number[] = [];
    await submitInChunks(many.slice(), async (chunk, selection) => (bytes.push(JSON.stringify(batchBody("autotag", chunk, undefined, selection)).length), {}));
    expect(bytes[0]!).toBeGreaterThan(1_000_000);
    expect(Math.max(...bytes)).toBeLessThan(2_000_000);
  });
  test("the selection goes with the runs that have a limit, never with an extraction", () => {
    expect(batchBody("autotag", ["a"], undefined, ["a", "b"])).toEqual({ kind: "autotag", ids: ["a"], lensId: undefined, selection: ["a", "b"] });
    expect(batchBody("lens", ["a"], "l", ["a", "b"])).toMatchObject({ lensId: "l", selection: ["a", "b"] });
    expect(batchBody("extract", ["a"], undefined, ["a", "b"])).not.toHaveProperty("selection");
    expect(batchBody("autotag", ["a"])).not.toHaveProperty("selection");
  });
  test("one request needs no selection", async () => {
    await submitInChunks(ids.slice(0, 100), async (_chunk, selection) => (expect(selection).toBeUndefined(), {}));
  });
});

describe("Settings > Usage", () => {
  const usage = (plan?: PlanUsage) => {
    const client = new QueryClient();
    client.setQueryData<Usage>(usageSummaryKey, {
      quotas: { links: { used: 3, max: 500, windowSeconds: 3600, resetsAt: "2026-12-24T16:00:00.000Z" } },
      month: { start: "2026-12-01T00:00:00.000Z", links: 7, web: 7, apiKeys: [], slack: [], features: [{ key: "lens", label: "Lenses", runs: 12 }] },
      ...(plan && { plan }),
    });
    return renderToStaticMarkup(<QueryClientProvider client={client}><UsageSection /></QueryClientProvider>);
  };
  const plan: PlanUsage = {
    id: "free", name: "Free", resetsAt,
    limits: [
      { meter: "links", used: 37, max: 100 }, { meter: "saved", used: 1501, max: 1000 }, { meter: "autotags", used: 0, max: 100 },
      { meter: "lenses", used: 200, max: 200 }, { meter: "tags", used: 7, max: 10 },
    ],
  };
  test("lists what is used of each limit and when the monthly ones start over", () => {
    const text = usage(plan).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    for (const part of ["Your plan: Free", "37 of 100", "1,501 of 1,000", "200 of 200", "7 of 10", `start over on ${local}`]) expect(text).toContain(part);
    expect(text).not.toContain("Runs have no limit");
    expect(text).not.toMatch(/token|cost|\$|upgrade|price/i);
  });
  test("without plan limits it is as it was", () => {
    const html = usage();
    expect(html).not.toMatch(/plan/i);
    expect(html).toContain("Runs have no limit.");
  });
});
