// FAC-323: a Slack import saves each Link at its message's time (`savedAt`), so imported Links sit in the library by
// their Slack date, below more recent saves. Every other save (web, API key, a live Slack message) keeps stamping
// the time of the request, as before.
import { beforeEach, describe, expect, test } from "bun:test";
import { FAKE_SLACK_ENV } from "../qa/video/fake-slack";
import { messageEvent, slackSignature } from "../qa/video/slack-events";
import { addLinks } from "../worker/links";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testApiKey, testSession } from "./support/auth.test-instance";
import { stayInsideWindows } from "./support/quota";

let db: TestD1, env: Env, call: ReturnType<typeof client>;
let A: { userId: string; cookie: string };

stayInsideWindows(60, 3600);
beforeEach(async () => {
  db = await TestD1.migrated();
  ({ env } = makeEnv(db, FAKE_SLACK_ENV));
  call = client(env);
  A = await testSession(env, "a@example.test");
});

type Stamps = { created_at: string; last_saved_at: string };
const stamps = (url: string) => db.sqlite.query("SELECT created_at,last_saved_at FROM links WHERE user_id=? AND original_url=?").get(A.userId, url) as Stamps;
const iso = (ms: number) => new Date(ms).toISOString();
const DAY = 86_400_000;

/** Runs `save` and expects the URL's Link to be stamped with the request's time, inside [before, after]. */
async function stampedNow(url: string, save: () => Promise<unknown>) {
  const before = iso(Date.now());
  await save();
  const after = iso(Date.now());
  const s = stamps(url);
  expect(s.last_saved_at >= before && s.last_saved_at <= after).toBe(true);
  return s;
}

describe("a save at a given time (savedAt)", () => {
  test("a new Link gets created_at and last_saved_at = savedAt; its Extraction batch keeps the time of the call", async () => {
    const savedAt = Date.now() - 30 * DAY;
    const before = iso(Date.now());
    const [result] = await addLinks(env, A.userId, ["https://example.com/old"], { savedAt });
    expect(stamps("https://example.com/old")).toEqual({ created_at: iso(savedAt), last_saved_at: iso(savedAt) });
    const batch = db.sqlite.query("SELECT created_at FROM batches WHERE id=?").get("batchId" in result! ? result.batchId! : "") as { created_at: string };
    expect(batch.created_at >= before).toBe(true);
  });

  test("a Link saved more recently keeps its created_at and last_saved_at", async () => {
    const web = await stampedNow("https://example.com/recent", () => addLinks(env, A.userId, ["https://example.com/recent"]));
    const [result] = await addLinks(env, A.userId, ["https://example.com/recent"], { savedAt: Date.now() - 30 * DAY });
    expect(result).toMatchObject({ created: false });
    expect(stamps("https://example.com/recent")).toEqual(web);
  });

  test("a Link last saved before savedAt moves its last_saved_at to savedAt and keeps its created_at", async () => {
    const first = Date.now() - 30 * DAY, later = Date.now() - 10 * DAY;
    await addLinks(env, A.userId, ["https://example.com/older"], { savedAt: first });
    await addLinks(env, A.userId, ["https://example.com/older"], { savedAt: later });
    expect(stamps("https://example.com/older")).toEqual({ created_at: iso(first), last_saved_at: iso(later) });
    await addLinks(env, A.userId, ["https://example.com/older"], { savedAt: first });
    expect(stamps("https://example.com/older")).toEqual({ created_at: iso(first), last_saved_at: iso(later) });
  });

  const IMPORT = { source: "slack", teamId: "T0ACME", teamName: "Acme", channelId: "C0READ1" } as const;
  test("an import of a channel lowers created_at of a Link it created itself to an older posting", async () => {
    const newest = Date.now() - 10 * DAY, middle = Date.now() - 20 * DAY, oldest = Date.now() - 30 * DAY;
    for (const savedAt of [newest, middle, oldest]) await addLinks(env, A.userId, ["https://example.com/thrice"], { source: IMPORT, savedAt });
    expect(stamps("https://example.com/thrice")).toEqual({ created_at: iso(oldest), last_saved_at: iso(newest) });
  });

  test("an import never lowers created_at of a Link saved another way, or by another channel's import", async () => {
    const web = await stampedNow("https://example.com/web-first", () => addLinks(env, A.userId, ["https://example.com/web-first"]));
    await addLinks(env, A.userId, ["https://example.com/web-first"], { source: IMPORT, savedAt: Date.now() - 30 * DAY });
    expect(stamps("https://example.com/web-first")).toEqual(web);
    const other = Date.now() - 10 * DAY;
    await addLinks(env, A.userId, ["https://example.com/other-channel"], { source: { ...IMPORT, channelId: "G0PRIV1" }, savedAt: other });
    await addLinks(env, A.userId, ["https://example.com/other-channel"], { source: IMPORT, savedAt: Date.now() - 30 * DAY });
    expect(stamps("https://example.com/other-channel")).toEqual({ created_at: iso(other), last_saved_at: iso(other) });
  });
});

describe("saves without savedAt are stamped with the time of the request (regression)", () => {
  test("web: adding a Link, then saving it again, moves only last_saved_at", async () => {
    const url = "https://example.com/web";
    const created = await stampedNow(url, () => call("/api/links", { body: { url }, cookie: A.cookie }));
    expect(created.created_at).toBe(created.last_saved_at);
    await Bun.sleep(2);
    const again = await stampedNow(url, () => call("/api/import", { body: { urls: [url] }, cookie: A.cookie }));
    expect(again.created_at).toBe(created.created_at);
    expect(again.last_saved_at > created.last_saved_at).toBe(true);
  });

  test("API key: adding a Link, then saving it again, moves only last_saved_at", async () => {
    const key = await testApiKey(env, A.userId, "Shortcuts");
    const url = "https://example.com/api";
    const submit = () => call("/api/v1/links", { body: { urls: [url] }, origin: null, headers: { authorization: `Bearer ${key.key}` } });
    const created = await stampedNow(url, submit);
    expect(created.created_at).toBe(created.last_saved_at);
    await Bun.sleep(2);
    const again = await stampedNow(url, submit);
    expect(again.created_at).toBe(created.created_at);
    expect(again.last_saved_at > created.last_saved_at).toBe(true);
  });

  test("a live Slack message is stamped when it arrives, not at its ts", async () => {
    db.sqlite
      .query("INSERT INTO slack_connections(team_id,slack_user_id,user_id,team_name,bot_token,bot_user_id,channels,created_at,installed_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .run("T0ACME", "U_A1", A.userId, "Acme", "sealed", "UBOTT0ACME", JSON.stringify(["C0READ1"]), new Date().toISOString(), Date.now());
    const url = "https://example.com/live";
    const event = messageEvent({ team: "T0ACME", user: "U_A1", channel: "C0READ1", text: `<${url}>` });
    event.event.ts = `${Math.floor((Date.now() - 30 * DAY) / 1000)}.000100`;
    const raw = JSON.stringify(event);
    const headers = await slackSignature(raw);
    const created = await stampedNow(url, () => call("/api/slack/events", { rawBody: raw, origin: null, headers }).then(async (r) => expect(r.status).toBe(200)));
    expect(created.created_at).toBe(created.last_saved_at);
  });
});
