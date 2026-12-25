// FAC-642: the panel's side of the error feed: one copy of each alert whatever order the answers arrive in, a
// connection that comes back by itself, and a page that says what is open, what recovered and whether it is live.
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { alertsKey, alertsLiveKey, alertsQuery, followAlerts, mergeFeed } from "../src/alertFeed";
import { AdminPage } from "../src/components/admin/AdminPage";
import { settingsKey } from "../src/entities";
import type { Alert, AlertFeed } from "../src/types";

const alert = (over: Partial<Alert> = {}): Alert => ({
  id: "job:extract/web:service_unavailable", kind: "job", subject: "extract/web", cause: "service_unavailable",
  status: "open", resolution: null, episode: 1, count: 1, jobId: "job-1",
  firstSeenAt: "2026-12-24T10:00:00.000Z", openedAt: "2026-12-24T10:00:00.000Z", lastSeenAt: "2026-12-24T10:00:00.000Z", resolvedAt: null, seq: 1,
  ...over,
});
const other = alert({ id: "request:GET /api/library:Error", kind: "request", subject: "GET /api/library", cause: "Error", jobId: null, seq: 2 });

describe("one copy of each alert", () => {
  test("a pushed change replaces its alert and moves the cursor", () => {
    const feed = mergeFeed({ alerts: [alert(), other], cursor: 2 }, { alerts: [alert({ count: 5, seq: 3 })], cursor: 3 });
    expect(feed.cursor).toBe(3);
    expect(feed.alerts.map((a) => [a.id, a.count])).toEqual([[alert().id, 5], [other.id, 1]]);
  });

  test("an answer that left before a push never takes it back", () => {
    const pushed = { alerts: [alert({ count: 5, seq: 3 }), other], cursor: 3 };
    expect(mergeFeed(pushed, { alerts: [alert(), other], cursor: 2 })).toEqual(pushed);
  });

  test("open alerts come first, then the latest seen", () => {
    const closed = alert({ id: "z", status: "resolved", lastSeenAt: "2026-12-24T12:00:00.000Z", seq: 9 });
    const late = alert({ id: "y", lastSeenAt: "2026-12-24T11:00:00.000Z", seq: 4 });
    expect(mergeFeed(undefined, { alerts: [closed, alert(), late], cursor: 9 }).alerts.map((a) => a.id)).toEqual(["y", alert().id, "z"]);
  });
});

describe("a user who may not read the alerts any more", () => {
  const real = { fetch: globalThis.fetch, window: globalThis.window };
  // A 401 also announces the end of the session on the window.
  beforeEach(() => void Object.assign(globalThis, { window: new EventTarget() }));
  afterEach(() => void Object.assign(globalThis, real));
  test.each([[401], [404]])("a %d makes the page forget them, and a later failure does not bring them back", async (status) => {
    const client = new QueryClient();
    client.setQueryData(alertsKey, { alerts: [alert()], cursor: 1 });
    const answer = async (code: number, body: unknown = { error: "No" }) => {
      globalThis.fetch = (async () => Response.json(body, { status: code })) as unknown as typeof fetch;
      await client.fetchQuery({ ...alertsQuery(client), retry: false }).catch(() => {});
      return client.getQueryData<AlertFeed>(alertsKey);
    };
    expect((await answer(503))?.alerts).toHaveLength(1);
    expect(await answer(status)).toBeUndefined();
    expect(await answer(503)).toBeUndefined();
    expect(await answer(200, { alerts: [other], cursor: 2 })).toEqual({ alerts: [other], cursor: 2 });
  });
});

describe("the connection", () => {
  /** The browser's EventSource, driven by the test. */
  class FakeSource extends EventTarget {
    static all: FakeSource[] = [];
    static readonly CLOSED = 2;
    readyState = 0;
    constructor(readonly url: string) {
      super();
      FakeSource.all.push(this);
    }
    close() { this.readyState = 2; }
    open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
    push(a: Alert) { this.dispatchEvent(new MessageEvent("alert", { data: JSON.stringify(a), lastEventId: String(a.seq) })); }
    /** The browser reconnects by itself (`gone` false), or gave up on an error answer (`gone` true). */
    fail(gone: boolean) { this.readyState = gone ? 2 : 0; this.dispatchEvent(new Event("error")); }
  }
  let cursor: number, seen: number[], live: boolean[], lost: number, stop: () => void;
  beforeEach(() => {
    jest.useFakeTimers();
    FakeSource.all = [];
    [cursor, seen, live, lost] = [7, [], [], 0];
    stop = followAlerts({
      Source: FakeSource as unknown as typeof EventSource,
      cursor: () => cursor,
      onAlert: (a) => { seen.push(a.seq); cursor = a.seq; },
      onLive: (on) => void live.push(on),
      onLost: () => void lost++,
    });
  });
  afterEach(() => { stop(); jest.useRealTimers(); });

  test("starts from the cursor and hands over what is pushed", () => {
    const [source] = FakeSource.all;
    expect(source!.url).toBe("/api/admin/alerts/stream?after=7");
    source!.open();
    source!.push(alert({ seq: 8 }));
    expect([seen, live]).toEqual([[8], [true]]);
  });

  test("the short gap between two streams is not shown; a longer one is, until it is back", () => {
    const [source] = FakeSource.all;
    source!.open();
    source!.fail(false);
    jest.advanceTimersByTime(1_000);
    source!.open();
    jest.advanceTimersByTime(10_000);
    expect(live).toEqual([true, true]);
    source!.fail(false);
    jest.advanceTimersByTime(5_000);
    expect(live).toEqual([true, true, false]);
    source!.open();
    expect(live.at(-1)).toBe(true);
    expect(FakeSource.all).toHaveLength(1);
  });

  test("when the browser gives up, it checks the feed and connects again from the last alert it saw", () => {
    const [source] = FakeSource.all;
    source!.open();
    source!.push(alert({ seq: 12 }));
    source!.fail(true);
    expect([lost, FakeSource.all.length]).toEqual([1, 1]);
    jest.advanceTimersByTime(3_000);
    expect(FakeSource.all.map((s) => s.url).at(-1)).toBe("/api/admin/alerts/stream?after=12");
    expect(FakeSource.all).toHaveLength(2);
  });

  test("a server that stays down is asked less and less, at most twice a minute", () => {
    const attempts = () => FakeSource.all.length;
    for (let i = 0; i < 10; i++) { FakeSource.all.at(-1)!.fail(true); jest.advanceTimersByTime(30_000); }
    expect(attempts()).toBe(11);
    FakeSource.all.at(-1)!.fail(true);
    jest.advanceTimersByTime(29_000);
    expect(attempts()).toBe(11);
  });

  test("stopping closes it for good", () => {
    FakeSource.all[0]!.fail(true);
    stop();
    jest.advanceTimersByTime(60_000);
    expect(FakeSource.all).toHaveLength(1);
    expect(FakeSource.all[0]!.readyState).toBe(2);
  });
});

describe("/admin/alerts", () => {
  const page = (feed: AlertFeed, { live = true, admin = true } = {}) => {
    const client = new QueryClient();
    client.setQueryData(settingsKey, { admin });
    client.setQueryData(alertsKey, feed);
    client.setQueryData(alertsLiveKey, live);
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AdminPage path="/admin/alerts" onNavigate={() => {}} />
      </QueryClientProvider>,
    );
  };

  test("says what fails, why, how often, and lets an admin resolve it", () => {
    const html = page({ alerts: [alert({ count: 20, episode: 3 })], cursor: 1 });
    expect(html).toContain("Reading pages is failing (web)");
    expect(html).toContain("The page reader is unavailable right now.");
    expect(html).toContain("20 times");
    expect(html).toContain("Came back after being resolved");
    expect(html).toContain("job-1");
    expect(html).toContain("Resolve");
    expect(html).toContain("Live");
  });

  test("says in words what a daily cost, a call without a price, the email limit and a Slack fault mean (FAC-177)", () => {
    const signal = (kind: Alert["kind"], subject: string, cause: string, seq: number) => alert({ id: `${kind}:${subject}:${cause}`, kind, subject, cause, seq, jobId: null });
    const html = page({
      alerts: [
        signal("spend", "daily", "over_limit", 1), signal("spend", "daily", "over_usual", 2),
        signal("unpriced", "typesafe/jev", "done", 3), signal("unpriced", "typesafe/jev", "failed", 4), signal("unpriced", "typesafe/jev", "interrupted", 5),
        signal("limit", "auth_email", "near_daily_limit", 6), signal("background", "slack/import", "slack-token-unreadable", 7),
      ],
      cursor: 7,
    }).replaceAll("&#x27;", "'");
    for (const text of [
      "A day's estimated cost is too high", "more than $5 in one UTC day", "more than $1 in one UTC day, and over 3 times the median of the 7 days before",
      "Calls without a price (typesafe/jev)", "there is no rate or no usage", "without saying what it used", "was cut short",
      "Sign-in emails are close to their daily limit", "At least 80% of the UTC day's emails are used",
      "Linklog can't read a stored Slack token",
    ]) expect(html).toContain(text);
    expect(html).not.toMatch(/over_limit|over_usual|interrupted<|near_daily_limit/);
  });

  test("tells an alert that recovered from one an admin closed, and offers neither again", () => {
    const at = { status: "resolved" as const, resolvedAt: "2026-12-24T11:00:00.000Z" };
    const html = page({ alerts: [alert({ ...at, resolution: "recovered" }), { ...other, ...at, resolution: "admin" }], cursor: 2 });
    expect(html).toContain("No open alerts");
    expect(html).toContain("Recovered");
    expect(html).toContain("Resolved by an admin");
    expect(html).not.toContain(">Resolve<");
  });

  test("says when it is not live", () => {
    expect(page({ alerts: [], cursor: 0 }, { live: false })).toContain("Connecting");
  });

  test("the navigation counts the open alerts, and only an admin sees any of it", () => {
    const feed = { alerts: [alert(), other], cursor: 2 };
    expect(page(feed)).toMatch(/Alerts<span[^>]*>2<span class="sr-only"> open</);
    expect(page(feed, { admin: false })).not.toContain("Reading pages");
  });
});
