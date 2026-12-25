// FAC-638: what a user sees of their work is how much was done, its state and how long it took, never tokens or money.
// The way to /admin shows only to an admin.
import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { jobTook } from "../src/components/ActivityPanel";
import { AccountSection } from "../src/components/settings/SettingsWindow";
import { UsageSection } from "../src/components/settings/UsageSection";
import { usageSummaryKey } from "../src/entities";
import { FAILURE_MESSAGES, JEV_FAILURE_MESSAGES } from "../src/failures";

const account = (admin: boolean) => renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><AccountSection account={{ email: "ana@example.test" }} admin={admin} onSignOut={() => {}} onAdmin={() => {}} /></QueryClientProvider>);
const usage = () => {
  const client = new QueryClient();
  client.setQueryData(usageSummaryKey, {
    quotas: { links: { used: 3, max: 500, windowSeconds: 3600, resetsAt: "2026-12-24T16:00:00.000Z" } },
    month: { start: "2026-12-01T00:00:00.000Z", links: 7, web: 7, apiKeys: [], slack: [], features: [{ key: "lens", label: "Lenses", runs: 12 }] },
  });
  return renderToStaticMarkup(<QueryClientProvider client={client}><UsageSection /></QueryClientProvider>);
};

describe("Settings", () => {
  test("has no costs switch, and leads to /admin only for an admin", () => {
    expect(account(false)).not.toMatch(/cost/i);
    expect(account(true)).not.toContain("Show costs");
    expect(account(true)).toContain("Open admin");
    expect(account(false)).not.toContain("Open admin");
  });

  test("Usage lists each feature's runs and nothing else", () => {
    const html = usage();
    expect(html).toMatch(/>Lenses<.*?tabular">12</);
    expect(html).not.toMatch(/token|cost|\$/i);
  });
});

describe("Activity", () => {
  const job = { step: "Done", created_at: "2026-12-01T10:00:00.000Z", completed_at: "2026-12-01T10:01:05.400Z" } as const;
  test("a finished job shows how long it took; an open, cancelled or stopped one shows nothing", () => {
    expect(jobTook(job)).toBe("1m 5s");
    expect(jobTook({ ...job, step: "Failed" })).toBe("1m 5s");
    expect(jobTook({ ...job, completed_at: null })).toBe("");
    expect(jobTook({ ...job, step: "Cancelled" })).toBe("");
    expect(jobTook({ ...job, step: "Stopped" })).toBe(""); // Jev refused the account: the rest of the batch never ran
  });

  test("no failure message speaks of costs or billing", () => {
    for (const text of Object.values({ ...FAILURE_MESSAGES, ...JEV_FAILURE_MESSAGES })) expect(text).not.toMatch(/cost|billed|charge/i);
  });
});
