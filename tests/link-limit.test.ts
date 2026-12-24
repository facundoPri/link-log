// FAC-648: "See usage" answers one refusal only, the hourly limit of links saved.
import { describe, expect, test } from "bun:test";
import { linkLimitText } from "../src/lib/link-limit";

const now = Date.parse("2026-12-24T15:20:00.000Z");
const refused = (code?: string, retryAfter?: number, status = 429) => Object.assign(new Error("Link limit reached. Try again later."), { status, data: { code }, retryAfter });
const clock = (iso: string) => new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(new Date(iso));

describe("the hourly link limit", () => {
  test("says nothing was saved and when to save again", () => {
    expect(linkLimitText(refused("links", 2400), { saved: 0, existing: 0, left: 3 }, now)).toEqual({
      title: "Hourly link limit reached",
      description: `These links were not saved. Save them again after ${clock("2026-12-24T16:00:00.000Z")}.`,
    });
  });
  test("tells one link from several, and what a paste did save before the limit", () => {
    expect(linkLimitText(refused("links", 2400), { saved: 0, existing: 0, left: 1 }, now)!.description).toStartWith("This link was not saved. Save it again");
    expect(linkLimitText(refused("links", 2400), { saved: 100, existing: 0, left: 40 }, now)!.description).toStartWith("100 links were saved and 40 were not. Save them again");
  });
  test("links that were already in the library are not counted as saved", () => {
    const said = (saved: number, existing: number, left: number) => linkLimitText(refused("links"), { saved, existing, left }, now)!.description;
    expect(said(0, 100, 40)).toBe("100 links moved to the top and 40 were not saved. Save them again later.");
    expect(said(60, 1, 1)).toBe("60 links were saved, 1 moved to the top and 1 was not saved. Save it again later.");
  });
  test("without the time it still says what to do", () => {
    expect(linkLimitText(refused("links"), { saved: 0, existing: 0, left: 2 }, now)!.description).toBe("These links were not saved. Save them again later.");
  });
  test("any other refusal is not this one", () => {
    for (const error of [refused("writes", 60), refused("feedback", 60), refused(undefined), refused("links", 60, 500), new Error("Failed to fetch"), null]) expect(linkLimitText(error, { saved: 0, existing: 0, left: 1 }, now)).toBeNull();
  });
});
