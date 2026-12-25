// FAC-639: what Settings › Feedback and the admin's inbox show. What they do with a click is in the verify-linklog journey feedback.ts.
import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import { FeedbackSection, ReviewIssue, SentReport } from "../src/components/settings/FeedbackSection";
import { ADMIN_SECTIONS } from "../src/components/admin/AdminPage";
import { FeedbackReport } from "../src/components/admin/AdminFeedback";
import { browserName, reportId } from "../src/lib/feedback-form";
import { feedbackOptionsKey } from "../src/feedbackData";
import type { FeedbackItem } from "../src/feedback";

const text = (node: ReactNode, options?: { publicRepo: string | null } | null) => {
  const client = new QueryClient();
  if (options !== undefined) client.setQueryData(feedbackOptionsKey, options);
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
};
const page = (publicRepo: string | null) => text(<FeedbackSection account={{ email: "ana@example.test" }} screen="browser" onBack={() => {}} />, { publicRepo });

describe("Settings › Feedback", () => {
  test("a server without a repository offers no public issue", () => {
    const html = page(null);
    expect(html).toContain("Send feedback");
    expect(html).not.toContain("GitHub");
    // The server may get a repository later: the mark has to be there already.
    expect(html).toContain("It’s sensitive");
  });

  test("a server that takes no feedback shows no form", () => {
    const html = text(<FeedbackSection account={{ email: "ana@example.test" }} screen={null} onBack={() => {}} />, null);
    expect(html).toContain("doesn’t take feedback");
    expect(html).not.toContain("<form");
  });

  test("with one, private is what is chosen until the user says otherwise", () => {
    const html = page("acme/linklog");
    expect(html).toMatch(/<input[^>]*checked=""[^>]*value="private"|<input[^>]*value="private"[^>]*checked=""/);
    expect(html).toContain("github.com/acme/linklog");
    expect(html).not.toContain("Public title");
  });

  test("says what goes with the report before it is sent", () => {
    expect(page(null)).toContain("Browser view");
  });

  test("the review shows the exact public text, as text", () => {
    const html = text(<ReviewIssue repo="acme/linklog" kind="bug" issue={{ title: "It jumps", body: "Line one\n<b>two</b>" }} agreed={false} onAgree={() => {}} />);
    expect(html).toContain("It jumps");
    expect(html).toContain("Line one\n&lt;b&gt;two&lt;/b&gt;");
    expect(html).toContain("Bug report sent from Linklog. Reference:");
    expect(html).toMatch(/aria-checked="false"/);
  });

  test.each([
    [null, "private inbox", null],
    [{ state: "published", url: "https://github.com/acme/linklog/issues/7" } as const, "public issue", 'href="https://github.com/acme/linklog/issues/7"'],
    [{ state: "failed", url: null } as const, "saved", "You don’t need to send it again"],
    [{ state: "unknown", url: null } as const, "saved", "You don’t need to send it again"],
  ])("the confirmation for %j never hides that the report was saved, nor claims an issue that isn't there", (issue, saved, also) => {
    const html = text(<SentReport issue={issue} onAnother={() => {}} onBack={() => {}} />);
    expect(html).toContain(saved);
    if (also) expect(html).toContain(also);
    expect(html.includes("href=")).toBe(issue?.state === "published");
  });

  test("the same report keeps its id when it is sent again, and an edited one gets another", () => {
    const first = reportId(null, { message: "One" });
    expect(reportId(first, { message: "One" })).toEqual(first);
    expect(reportId(first, { message: "Two" }).id).not.toBe(first.id);
    // Trying again from another screen or a resized window is still the same report.
    const sent = reportId(null, { message: "One", context: { screen: "library", width: 1280 } });
    expect(reportId(sent, { message: "One", context: { screen: "settings", width: 390 } }).id).toBe(sent.id);
  });

  test.each([
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36", "Chrome 140"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0", "Edge 140"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:142.0) Gecko/20100101 Firefox/142.0", "Firefox 142"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1", "Safari 18"],
    ["curl/8.0", undefined],
  ])("names the browser in %s and nothing more", (ua, name) => {
    expect(browserName(ua)).toBe(name);
  });
});

const item = (over: Partial<FeedbackItem> = {}): FeedbackItem => ({
  id: "r1", kind: "bug", message: "First line\n<script>alert(1)</script>", context: { screen: "browser", browser: "Chrome 140", width: 390 },
  email: null, status: "new", note: "", sensitive: null, createdAt: "2026-12-24T10:00:00.000Z", issue: null, ...over,
});
const card = (over: Partial<FeedbackItem> = {}, publicRepo: string | null = "acme/linklog") => text(<FeedbackReport item={item(over)} repo={publicRepo} />);
const issue = (over: Partial<NonNullable<FeedbackItem["issue"]>>) => ({ state: "failed", url: null, number: null, by: "author", title: "T", body: "B", error: null, ...over }) as NonNullable<FeedbackItem["issue"]>;

describe("/admin/feedback", () => {
  test("is in the admin navigation", () => {
    expect(ADMIN_SECTIONS).toContainEqual(expect.objectContaining({ path: "/admin/feedback", label: "Feedback" }));
  });

  test("shows the message as plain text, where it was written, and whether the author may be contacted", () => {
    const html = card();
    expect(html).toContain("First line\n&lt;script&gt;");
    expect(html).toContain("Browser view, Chrome 140, 390 px wide");
    expect(html).toContain("No contact");
    expect(card({ email: "ana@example.test" })).toContain("ana@example.test");
  });

  test("offers a public issue only when there is a repository, the report isn't sensitive and it has none", () => {
    expect(card()).toContain("Create public issue");
    expect(card({}, null)).not.toContain("Create public issue");
    expect(card({ sensitive: "author" })).not.toContain("Create public issue");
    const published = card({ issue: issue({ state: "published", number: 7, url: "https://github.com/acme/linklog/issues/7" }) });
    expect(published).toContain('href="https://github.com/acme/linklog/issues/7"');
    expect(published).not.toContain("Create public issue");
  });

  test("says why an issue was not made, and offers to try again", () => {
    const html = card({ issue: issue({ error: "access" }) });
    expect(html).toContain("FEEDBACK_GITHUB_TOKEN");
    expect(html).toContain("Try again");
    expect(card({ issue: issue({ state: "unknown" }) })).toContain("may already exist");
  });
});
