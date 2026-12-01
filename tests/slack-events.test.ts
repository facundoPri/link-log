// FAC-321 (slice 321b): Slack signs each event it sends to POST /api/slack/events. A message lands only in its
// author's library, found by (team_id, event.user), and only from a channel that author chose (ADR 0004).
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { FAKE_SLACK_ENV } from "../qa/video/fake-slack";
import { batchLabel } from "../src/components/ActivitySheet";
import type { Batch } from "../src/types";
import { messageEvent, slackSignature, type SlackMessage } from "../qa/video/slack-events";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";
import { setUsed, stayInsideWindows } from "./support/quota";

type User = { userId: string; cookie: string };
let db: TestD1, env: Env, call: ReturnType<typeof client>;
let A: User, B: User;

const TEAM = "T0ACME", OTHER_TEAM = "T0GLOBEX";
const A_SLACK = "U_A1", B_SLACK = "U_B1";

stayInsideWindows(60, 3600);
beforeEach(async () => {
  db = await TestD1.migrated();
  ({ env } = makeEnv(db, FAKE_SLACK_ENV));
  call = client(env);
  A = await testSession(env, "a@example.test");
  B = await testSession(env, "b@example.test");
  link(TEAM, "Acme", A_SLACK, A, ["C0READ1", "G0PRIV1"]);
  link(TEAM, "Acme", B_SLACK, B, ["C0READ1"]);
});

/** A Slack connection as the install leaves it (slice 321a), with the channels its owner chose. */
function link(team: string, teamName: string, slackUser: string, who: User, channels: string[]) {
  db.sqlite
    .query("INSERT INTO slack_connections(team_id,slack_user_id,user_id,team_name,bot_token,bot_user_id,channels,created_at,installed_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(team, slackUser, who.userId, teamName, "sealed", `UBOT${team}`, JSON.stringify(channels), new Date().toISOString(), Date.now());
}

const signedPost = async (raw: string, headers: Record<string, string> = {}, signing: Parameters<typeof slackSignature>[1] = {}) =>
  call("/api/slack/events", { rawBody: raw, origin: null, headers: { ...(await slackSignature(raw, signing)), ...headers } });
const post = (event: unknown, headers?: Record<string, string>) => signedPost(JSON.stringify(event), headers);
const message = (m: Partial<SlackMessage> & { text: string }) => messageEvent({ team: TEAM, user: A_SLACK, channel: "C0READ1", ...m });

const urlsOf = (who: User) => (db.sqlite.query("SELECT original_url FROM links WHERE user_id=? ORDER BY original_url").all(who.userId) as { original_url: string }[]).map((r) => r.original_url);
const batchesOf = (who: User) => db.sqlite.query("SELECT config FROM batches WHERE user_id=? AND kind='extract'").all(who.userId) as { config: string }[];
const counter = (key: string) => (db.sqlite.query("SELECT count FROM app_rate_limits WHERE key=?").get(key) as { count: number } | null)?.count ?? 0;
const totalLinks = () => (db.sqlite.query("SELECT count(*) n FROM links").get() as { n: number }).n;

describe("the request signature", () => {
  test("a missing, wrong or tampered signature answers 401 and saves nothing", async () => {
    const raw = JSON.stringify(message({ text: "<https://example.com/signed>" }));
    expect((await call("/api/slack/events", { rawBody: raw, origin: null })).status).toBe(401);
    expect((await signedPost(raw, {}, { secret: "not-the-signing-secret" })).status).toBe(401);
    const headers = await slackSignature(raw);
    const tampered = raw.replace("signed", "signex");
    expect((await call("/api/slack/events", { rawBody: tampered, origin: null, headers })).status).toBe(401);
    expect((await signedPost(raw, { "x-slack-signature": "v0=zz" })).status).toBe(401);
    expect(totalLinks()).toBe(0);
  });

  test("a timestamp more than 300 s off, either way, answers 401; inside the window is accepted", async () => {
    const raw = JSON.stringify(message({ text: "<https://example.com/stale>" }));
    const now = Math.floor(Date.now() / 1000);
    expect((await signedPost(raw, {}, { timestamp: now - 301 })).status).toBe(401);
    expect((await signedPost(raw, {}, { timestamp: now + 301 })).status).toBe(401);
    expect(totalLinks()).toBe(0);
    expect((await signedPost(raw, {}, { timestamp: now - 290 })).status).toBe(200);
    expect(urlsOf(A)).toEqual(["https://example.com/stale"]);
  });

  test("the signature is Slack's v0 HMAC-SHA256 over the exact bytes sent, not a reparsed body", async () => {
    // Spacing, key order and non-ASCII text are kept as sent: re-serializing the JSON would change the bytes.
    const raw = `{ "type":"event_callback",  "team_id":"${TEAM}", "event_id":"Ev1", "event":{"type":"message","user":"${A_SLACK}","channel":"C0READ1","team":"${TEAM}","text":"ñandú → <https://example.com/bytes>"} }`;
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac("sha256", FAKE_SLACK_ENV.SLACK_SIGNING_SECRET).update(`v0:${ts}:${raw}`).digest("hex")}`;
    const res = await call("/api/slack/events", { rawBody: raw, origin: null, headers: { "x-slack-request-timestamp": ts, "x-slack-signature": signature } });
    expect(res.status).toBe(200);
    expect(urlsOf(A)).toEqual(["https://example.com/bytes"]);
  });

  test("url_verification answers the challenge", async () => {
    const res = await post({ token: "x", challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P", type: "url_verification" });
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toEqual({ challenge: "3eZbrw1aBm2rZgRNFdxV2595E9CY3gmdALWMmHkvFXO7tYXAYM8P" });
  });

  test("without the Slack configuration the events route answers 404, even when signed", async () => {
    const bare = client(makeEnv(db).env);
    const raw = JSON.stringify(message({ text: "<https://example.com/off>" }));
    expect((await bare("/api/slack/events", { rawBody: raw, origin: null, headers: await slackSignature(raw) })).status).toBe(404);
  });

  test("it needs no session cookie or Origin, and a session alone does not get past the signature", async () => {
    const raw = JSON.stringify(message({ text: "<https://example.com/cookie>" }));
    expect((await call("/api/slack/events", { rawBody: raw, cookie: A.cookie })).status).toBe(401);
    expect(totalLinks()).toBe(0);
  });
});

describe("messages that land", () => {
  test("a message by a linked author in a channel they chose saves its links to that author's library, from Slack", async () => {
    const res = await post(message({ text: "two reads <https://example.com/one|One> and <https://example.com/two>" }));
    expect(res.status).toBe(200);
    expect(urlsOf(A)).toEqual(["https://example.com/one", "https://example.com/two"]);
    expect(urlsOf(B)).toEqual([]);
    expect(batchesOf(A).map((b) => JSON.parse(b.config))).toEqual([{ source: "slack", teamId: TEAM, teamName: "Acme" }]);
  });

  test("a thread reply, a reply also sent to the channel and a message with a file count; private channels too", async () => {
    await post({ ...message({ text: "<https://example.com/reply>" }), event: { ...message({ text: "<https://example.com/reply>" }).event, thread_ts: "1700000000.000100" } });
    await post(message({ text: "<https://example.com/broadcast>", subtype: "thread_broadcast" }));
    await post(message({ text: "<https://example.com/file>", subtype: "file_share" }));
    await post(message({ text: "<https://example.com/private>", channel: "G0PRIV1" }));
    expect(urlsOf(A)).toEqual(["https://example.com/broadcast", "https://example.com/file", "https://example.com/private", "https://example.com/reply"]);
  });

  test("each author's message lands only in their own library, in the same team and channel", async () => {
    await post(message({ text: "<https://example.com/by-b>", user: B_SLACK }));
    expect(urlsOf(B)).toEqual(["https://example.com/by-b"]);
    expect(urlsOf(A)).toEqual([]);
  });

  test("one user's connections in two workspaces each route to that user, named by their workspace", async () => {
    link(OTHER_TEAM, "Globex", "U_A9", A, ["C0LINKS"]);
    await post(messageEvent({ team: OTHER_TEAM, user: "U_A9", channel: "C0LINKS", text: "<https://example.com/globex>" }));
    expect(urlsOf(A)).toEqual(["https://example.com/globex"]);
    expect(JSON.parse(batchesOf(A)[0]!.config)).toEqual({ source: "slack", teamId: OTHER_TEAM, teamName: "Globex" });
  });
});

describe("events that save nothing and answer 200", () => {
  const cases: [string, () => unknown][] = [
    ["an author with no Slack connection", () => message({ text: "<https://example.com/x>", user: "U_NOBODY" })],
    ["a channel the author did not choose", () => message({ text: "<https://example.com/x>", channel: "C0RANDOM" })],
    ["a channel only another member chose", () => message({ text: "<https://example.com/x>", user: B_SLACK, channel: "G0PRIV1" })],
    ["a bot's message", () => message({ text: "<https://example.com/x>", botId: "B0SOMEBOT" })],
    ["a bot's message with a counted subtype", () => message({ text: "<https://example.com/x>", botId: "B0SOMEBOT", subtype: "thread_broadcast" })],
    ["an edit", () => message({ text: "<https://example.com/x>", subtype: "message_changed" })],
    ["a delete", () => message({ text: "<https://example.com/x>", subtype: "message_deleted" })],
    ["a join", () => message({ text: "<@U_A1> has joined the channel <https://example.com/x>", subtype: "channel_join" })],
    ["another team, for the same Slack user id and channel", () => message({ text: "<https://example.com/x>", team: OTHER_TEAM })],
    ["an author from another workspace in a shared channel", () => message({ text: "<https://example.com/x>", eventTeam: OTHER_TEAM })],
    ["another event type", () => ({ ...message({ text: "" }), event: { type: "reaction_added", user: A_SLACK, reaction: "eyes", item: { type: "message", channel: "C0READ1", ts: "1.2" } } })],
    ["an envelope that is not an event_callback", () => ({ type: "app_rate_limited", team_id: TEAM, minute_rate_limited: 1 })],
  ];
  for (const [name, event] of cases)
    test(name, async () => {
      const res = await post(event());
      expect(res.status).toBe(200);
      expect(totalLinks()).toBe(0);
      expect(counter(`writes:${A.userId}`)).toBe(0);
    });

  test("a message without links writes nothing and spends no write", async () => {
    expect((await post(message({ text: "just chatting, <@U_B1> see <#C0LINKS|links> <!here>" }))).status).toBe(200);
    expect(totalLinks()).toBe(0);
    expect(batchesOf(A)).toEqual([]);
    expect(counter(`writes:${A.userId}`)).toBe(0);
  });

  test("a body that is not JSON, signed, answers 400", async () => {
    expect((await signedPost("not json")).status).toBe(400);
  });
});

describe("mrkdwn links", () => {
  test("a link inside <url|label> is saved as Slack sent it: its trailing _ kept, &amp; decoded", async () => {
    await post(message({ text: "<https://example.com/article_|label> and <https://example.com/a?x=1&amp;y=2|query>" }));
    expect(urlsOf(A)).toEqual(["https://example.com/a?x=1&y=2", "https://example.com/article_"]);
  });

  test("Slack's other markup (mentions, channels, specials, mailto) is not a link; a URL in plain text is still found", async () => {
    await post(message({ text: "<@U_B1> <#C0LINKS|links> <!channel> <mailto:a@example.com|a@example.com> also https://example.com/plain." }));
    expect(urlsOf(A)).toEqual(["https://example.com/plain"]);
  });

  test("&lt; and &gt; inside a link are decoded before &amp;, so &amp;lt; stays literal", async () => {
    await post(message({ text: "<https://example.com/q?a=&amp;lt;b&amp;gt;|q>" }));
    expect(urlsOf(A)).toEqual([new URL("https://example.com/q?a=&lt;b&gt;").href]);
  });
});

describe("retries and limits", () => {
  test("a redelivery (same envelope, X-Slack-Retry-Num) adds no Link, batch or links charge, and spends 1 write", async () => {
    const event = message({ text: "<https://example.com/once> <https://example.com/twice>" });
    expect((await post(event)).status).toBe(200);
    const before = { links: totalLinks(), batches: batchesOf(A).length, linksQuota: counter(`links:${A.userId}`), writes: counter(`writes:${A.userId}`) };
    expect(before).toEqual({ links: 2, batches: 1, linksQuota: 2, writes: 1 });
    expect((await post(event, { "x-slack-retry-num": "1", "x-slack-retry-reason": "http_timeout" })).status).toBe(200);
    expect({ links: totalLinks(), batches: batchesOf(A).length, linksQuota: counter(`links:${A.userId}`), writes: counter(`writes:${A.userId}`) }).toEqual({ ...before, writes: 2 });
  });

  test("each message with links charges its author 1 write, whatever the number of links", async () => {
    await post(message({ text: "<https://example.com/1> <https://example.com/2> <https://example.com/3>" }));
    expect(counter(`writes:${A.userId}`)).toBe(1);
    expect(counter(`writes:${B.userId}`)).toBe(0);
  });

  test("an exhausted links quota answers 200, saves nothing and logs a warning without the message", async () => {
    setUsed(db, `links:${A.userId}`, 500, 3600);
    const warn = spyOn(console, "warn");
    try {
      const res = await post(message({ text: "secret plans <https://example.com/over>" }));
      expect(res.status).toBe(200);
      expect(totalLinks()).toBe(0);
      const logged = warn.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(logged).toContain("slack_links_limited");
      expect(logged).not.toContain("secret plans");
      expect(logged).not.toContain("example.com/over");
    } finally {
      warn.mockRestore();
    }
  });

  test("an exhausted writes budget answers 429, so Slack retries later", async () => {
    setUsed(db, `writes:${A.userId}`, 120, 60);
    const res = await post(message({ text: "<https://example.com/later>" }));
    expect(res.status).toBe(429);
    expect(totalLinks()).toBe(0);
  });

  test("more than 100 links saves the first 100, in order, and logs a warning", async () => {
    const urls = Array.from({ length: 101 }, (_, i) => `https://example.com/many/${String(i).padStart(3, "0")}`);
    const warn = spyOn(console, "warn");
    try {
      expect((await post(message({ text: urls.map((u) => `<${u}>`).join(" ") }))).status).toBe(200);
      expect(urlsOf(A)).toEqual(urls.slice(0, 100));
      expect(warn.mock.calls.map((c) => c.join(" ")).join("\n")).toContain("slack_links_truncated");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("Activity", () => {
  test("the batch a Slack message created reads `Extract context · Slack · <workspace>`; API and Web batches keep their labels", async () => {
    await post(message({ text: "<https://example.com/activity>" }));
    const res = await call("/api/library", { cookie: A.cookie });
    expect(res.status).toBe(200);
    const { batches } = (await res.json()) as { batches: Batch[] };
    expect(batches.filter((b) => b.kind === "extract").map(batchLabel)).toEqual(["Extract context · Slack · Acme"]);
    const extract = batches.find((b) => b.kind === "extract")!;
    expect(batchLabel({ ...extract, config: JSON.stringify({ source: "api", apiKeyId: "k1", apiKeyName: "Shortcuts" }) })).toBe("Extract context · API · Shortcuts");
    expect(batchLabel({ ...extract, config: "{}" })).toBe("Extract context");
  });
});
