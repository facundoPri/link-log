// FAC-176: which month a plan's limits count in. Free counts UTC calendar months; a paid plan counts months from the
// day it started.
import { describe, expect, test } from "bun:test";
import { PLANS, planAt, type PlanRow } from "../worker/plans";

const at = (iso: string) => Date.parse(iso);
const paid = (over: Partial<PlanRow> = {}): PlanRow => ({ plan: "plus", started_at: at("2026-01-31T15:30:00.000Z"), ends_at: null, ...over });
const period = (row: PlanRow | null, now: string) => {
  const { id, period } = planAt(row, at(now));
  return [id, new Date(period.start).toISOString(), new Date(period.end).toISOString()];
};

describe("the plan and its month", () => {
  test("without a row the plan is Free and its month is the UTC calendar month", () => {
    expect(period(null, "2026-12-31T23:59:59.999Z")).toEqual(["free", "2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"]);
    expect(period(null, "2027-01-01T00:00:00.000Z")).toEqual(["free", "2027-01-01T00:00:00.000Z", "2027-02-01T00:00:00.000Z"]);
  });

  test("a paid month starts on the day and time the plan did", () => {
    const row = paid({ started_at: at("2026-11-10T08:00:00.000Z") });
    expect(period(row, "2026-12-10T07:59:59.999Z")).toEqual(["plus", "2026-11-10T08:00:00.000Z", "2026-12-10T08:00:00.000Z"]);
    expect(period(row, "2026-12-10T08:00:00.000Z")).toEqual(["plus", "2026-12-10T08:00:00.000Z", "2027-01-10T08:00:00.000Z"]);
  });

  test("a plan started on the 31st uses the last day of a shorter month, and goes back to the 31st", () => {
    expect(period(paid(), "2026-02-15T00:00:00.000Z")).toEqual(["plus", "2026-01-31T15:30:00.000Z", "2026-02-28T15:30:00.000Z"]);
    expect(period(paid(), "2026-02-28T15:30:00.000Z")).toEqual(["plus", "2026-02-28T15:30:00.000Z", "2026-03-31T15:30:00.000Z"]);
    expect(period(paid(), "2028-03-01T00:00:00.000Z")).toEqual(["plus", "2028-02-29T15:30:00.000Z", "2028-03-31T15:30:00.000Z"]);
  });

  test("every moment of four years falls in one month, and each month starts where the last one ended", () => {
    let last = planAt(paid(), at("2026-01-31T15:30:00.000Z")).period;
    for (let i = 0; i < 48; i++) {
      const next = planAt(paid(), last.end).period;
      expect(next.start).toBe(last.end);
      expect(planAt(paid(), last.end - 1).period).toEqual(last);
      last = next;
    }
  });

  test("a plan that has ended, or has not started, is Free", () => {
    const row = paid({ ends_at: at("2026-06-15T00:00:00.000Z") });
    expect(period(row, "2026-06-14T23:59:59.999Z")[0]).toBe("plus");
    expect(period(row, "2026-06-15T00:00:00.000Z")).toEqual(["free", "2026-06-01T00:00:00.000Z", "2026-07-01T00:00:00.000Z"]);
    expect(period(paid(), "2026-01-01T00:00:00.000Z")[0]).toBe("free");
  });

  test("a plan this code does not know is Free", () => {
    for (const plan of ["team", "constructor", "free"]) expect(period(paid({ plan }), "2026-03-05T00:00:00.000Z")[0]).toBe("free");
  });
});

test("the approved limits", () => {
  const row = ({ monthly, savedLinks, tags }: (typeof PLANS)["free"]) => [monthly.links, savedLinks, monthly.autotags, monthly.lenses, tags];
  expect(row(PLANS.free)).toEqual([100, 1000, 100, 200, 10]);
  expect(row(PLANS.plus)).toEqual([1000, 10_000, 3000, 4000, 30]);
  expect(row(PLANS.pro)).toEqual([2500, 50_000, 6000, 8000, 50]);
});
