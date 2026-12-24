// FAC-638: what a user sees of their work is how much was done, its state and how long it took, never tokens or money.
// The way to /admin shows only to an admin.
import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { jobTook, statusCellWidth } from "../src/components/ActivitySheet";
import { FeatureTable, SettingsPage } from "../src/components/SettingsPage";
import { settingsKey } from "../src/entities";
import { FAILURE_MESSAGES, JEV_FAILURE_MESSAGES } from "../src/failures";

const settings = (admin: boolean) => {
  const client = new QueryClient();
  client.setQueryData(settingsKey, { admin });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <SettingsPage account={{ email: "ana@example.test" }} onSignOut={() => {}} onBack={() => {}} onAdmin={() => {}} onFeedback={() => {}} />
    </QueryClientProvider>,
  );
};

describe("Settings", () => {
  test("has no costs switch, and leads to /admin only for an admin", () => {
    expect(settings(false)).not.toMatch(/cost/i);
    expect(settings(true)).not.toContain("Show costs");
    expect(settings(true)).toContain("Open admin");
    expect(settings(false)).not.toContain("Open admin");
  });

  test("Usage lists each feature's runs and nothing else", () => {
    const html = renderToStaticMarkup(<FeatureTable features={[{ key: "lens", label: "Lenses", runs: 12 }]} />);
    expect([...html.matchAll(/<th scope="col"[^>]*>([^<]*)/g)].map((m) => m[1])).toEqual(["Feature", "Runs"]);
    expect(html).toContain(">12<");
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

  test('the status cell is 56px wide, enough for "Cancelled"', () => {
    expect(statusCellWidth(false)).toBe("w-14");
  });

  test("no failure message speaks of costs or billing", () => {
    for (const text of Object.values({ ...FAILURE_MESSAGES, ...JEV_FAILURE_MESSAGES })) expect(text).not.toMatch(/cost|billed|charge/i);
  });
});
