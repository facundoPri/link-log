// FAC-638: the admin's usage report: totals, by feature, by day and by user, with a missing price said out loud.
import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { AdminUsageReport, AdminUsageSection } from "../src/components/admin/AdminUsage";
import { lastDays } from "../src/lib/admin-usage";
import type { AdminUsage, AdminUsageRow } from "../src/types";

const row = (over: Partial<AdminUsageRow>): AdminUsageRow => ({ day: "2026-12-02", service: "jev", feature: "Autotag", calls: 1, failed: 0, inputTokens: 0, outputTokens: 0, browserMs: 0, usd: 0, unpricedCalls: 0, ...over });
const usage: AdminUsage = {
  from: "2026-12-01",
  to: "2026-12-02",
  rows: [
    row({ calls: 10, failed: 2, inputTokens: 1_000_000, outputTokens: 40, usd: 0.042 }),
    row({ day: "2026-12-01", calls: 5, inputTokens: 200_000, usd: 0.0084, unpricedCalls: 3 }),
    row({ day: "2026-12-01", service: "browser-markdown", feature: "Content (browser)", browserMs: 36_000, usd: 0.0009 }),
  ],
  users: [{ id: "u1", email: "ana@example.test", calls: 16, usd: 0.0513, unpricedCalls: 3 }],
};
const html = (u: AdminUsage) => renderToStaticMarkup(<AdminUsageReport usage={u} />);
/** The text of each cell of the row that starts with `head`, in the table named `table`. */
const cells = (markup: string, table: string, head: string) => {
  const body = markup.match(new RegExp(`<table aria-label="${table}".*?</table>`, "s"))![0];
  const line = body.match(/<tr.*?<\/tr>/gs)!.find((r) => r.replace(/<[^>]+>/g, "").startsWith(head))!;
  return [...line.matchAll(/<td.*?<\/td>/gs)].map((c) => c[0].replace(/<[^>]+>/g, ""));
};

describe("the report", () => {
  test("adds up every row", () => {
    const text = html(usage).replace(/<[^>]+>/g, "|");
    expect(text).toMatch(/Est\. cost\|+\$0\.0513/);
    expect(text).toMatch(/Calls\|+16/);
    expect(text).toMatch(/Failed\|+2/);
    expect(text).toMatch(/Without a price\|+3/);
  });

  test("by feature: calls, failures, units and cost over all the days", () => {
    expect(cells(html(usage), "By feature", "Autotag")).toEqual(["15", "2", "1.2M tokens", "$0.0504"]);
    expect(cells(html(usage), "By feature", "Content (browser)")).toEqual(["1", "0", "36 s", "$0.0009"]);
  });

  test("by day: every feature together, the newest day first", () => {
    const markup = html(usage);
    expect(cells(markup, "By day", "Dec 2")).toEqual(["10", "2", "$0.042"]);
    expect(cells(markup, "By day", "Dec 1")).toEqual(["6", "0", "$0.0093"]);
    expect(markup.indexOf("Dec 2")).toBeLessThan(markup.indexOf("Dec 1"));
  });

  test("the users who spent the most", () => {
    expect(cells(html(usage), "Users who spent the most", "ana@example.test")).toEqual(["16", "$0.05133 without a price"]);
    expect(cells(html({ ...usage, users: [{ ...usage.users[0]!, unpricedCalls: 0 }] }), "Users who spent the most", "ana@example.test")).toEqual(["16", "$0.0513"]);
  });

  test("says that the costs are estimates", () => {
    expect(html(usage)).toContain("not the providers’ invoices");
  });

  test("a period without calls says so", () => {
    const empty = html({ ...usage, rows: [], users: [] });
    expect(empty).toContain("No provider calls in this period.");
    expect(empty).not.toContain("<table");
  });
});

test("a refresh that fails keeps the report it had, with the error above it", () => {
  const client = new QueryClient(), days = lastDays(30);
  const key = ["admin", "usage", days.from, days.to];
  client.setQueryData(key, usage);
  client.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("Could not reach Linklog.") });
  const markup = renderToStaticMarkup(<QueryClientProvider client={client}><AdminUsageSection /></QueryClientProvider>);
  expect(markup).toContain("Could not reach Linklog.");
  expect(markup).toContain('aria-label="By feature"');
});

test("the last days end today, in UTC, and include it", () => {
  const lateInTheDay = Date.parse("2026-12-24T23:30:00-03:00"); // already the 25th in UTC
  expect(lastDays(7, lateInTheDay)).toEqual({ from: "2026-12-19", to: "2026-12-25" });
  expect(lastDays(1, lateInTheDay)).toEqual({ from: "2026-12-25", to: "2026-12-25" });
});
