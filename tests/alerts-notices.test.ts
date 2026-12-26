// FAC-642: the optional destinations. Both are off until configured, and they get one notice per episode with the
// group's labels only. Every destination here is a local sink.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import type { AlertFeed } from "../src/types";
import { TestD1 } from "./support/d1";
import { client, makeEnv, runCron, type SentEmail } from "./support/env";
import { testSession } from "./support/auth.test-instance";
import { OPERATOR, OPS_ORIGIN, OPS_VARS, opsClient } from "./support/ops";

const HOOK = "https://hooks.slack.com/services/T000/B000/synthetic";
const realFetch = globalThis.fetch;
let db: TestD1;
let slack: { url: string; text: string }[];
let slackStatus: number;
let user: { userId: string; cookie: string };

beforeEach(async () => {
  db = await TestD1.migrated();
  slack = [];
  slackStatus = 200;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    slack.push({ url: String(url), text: JSON.parse(String(init?.body)).text as string });
    return new Response("ok", { status: slackStatus });
  }) as typeof fetch;
  const { env } = makeEnv(db);
  user = await testSession(env, "user@example.test");
});
afterEach(() => void (globalThis.fetch = realFetch));
afterEach(() => void setSystemTime());
const wait = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * 60_000));

const on = (vars: Record<string, unknown>) => {
  const { env, outbox } = makeEnv(db, { ...OPS_VARS, ...vars });
  const call = client(env), ops = opsClient(env);
  const fail = async () => {
    db.sqlite.exec("ALTER TABLE lenses RENAME TO lenses_gone");
    await call("/api/library", { cookie: user.cookie });
    db.sqlite.exec("ALTER TABLE lenses_gone RENAME TO lenses");
  };
  const feed = async () => ((await (await ops("/api/ops/alerts")).json()) as AlertFeed).alerts;
  const resolve = async () => {
    const [a] = await feed();
    await ops("/api/ops/alerts/resolve", { body: { id: a!.id, episode: a!.episode } });
  };
  const cron = () => runCron(env);
  return { outbox, fail, feed, resolve, cron, env };
};

test("nothing is sent unless a destination is configured", async () => {
  const s = on({});
  await s.fail();
  await s.cron();
  expect(await s.feed()).toHaveLength(1);
  expect([s.outbox, slack]).toEqual([[], []]);
});

test("each destination hears once per episode, however often the fault repeats", async () => {
  const s = on({ ALERT_EMAIL: "1", ALERT_SLACK_WEBHOOK_URL: HOOK });
  for (let i = 0; i < 20; i++) await s.fail();
  await s.cron();
  expect([s.outbox.length, slack.length]).toEqual([1, 1]);
  await s.resolve();
  await s.fail();
  await s.fail();
  expect([s.outbox.length, slack.length]).toEqual([2, 2]);
});

test("a notice has the group's labels and a link to the panel, and nothing of the user", async () => {
  const s = on({ ALERT_EMAIL: "1", ALERT_SLACK_WEBHOOK_URL: HOOK });
  await s.fail();
  const mail = s.outbox[0]!;
  expect([mail.to].flat()).toEqual([OPERATOR]);
  expect(slack[0]!.url).toBe(HOOK);
  for (const text of [mail.text, mail.html, slack[0]!.text]) {
    expect(text).toContain("GET /api/library");
    expect(text).toContain(`${OPS_ORIGIN}/alerts`);
    for (const secret of ["user@example.test", user.userId, "no such table"]) expect(text).not.toContain(secret);
  }
});

test("email goes to every operator, who need no Linklog account", async () => {
  const s = on({ ALERT_EMAIL: "1", OPERATOR_EMAILS: ` Second@example.test, ${OPERATOR}` });
  await s.fail();
  expect(s.outbox.flatMap((m) => m.to)).toEqual(["second@example.test", OPERATOR]);
});

test("without an operations web nobody is emailed, and Slack still hears, with no link", async () => {
  const s = on({ ALERT_EMAIL: "1", ALERT_SLACK_WEBHOOK_URL: HOOK, OPS_URL: undefined, OPS_ACCESS_TEAM_DOMAIN: undefined, OPS_ACCESS_AUD: undefined });
  await s.fail();
  expect([s.outbox.length, slack.length]).toEqual([0, 1]);
  expect(slack[0]!.text).toContain("GET /api/library");
  expect(slack[0]!.text).not.toContain("http");
});

test("a destination that is down does not touch the other, and the cron tries it again until it answers", async () => {
  slackStatus = 500;
  const s = on({ ALERT_EMAIL: "1", ALERT_SLACK_WEBHOOK_URL: HOOK });
  await s.fail();
  await s.fail(); // it is not asked again at once
  await s.cron();
  expect([s.outbox.length, slack.length]).toEqual([1, 1]);
  wait(5);
  await s.cron();
  slackStatus = 200;
  wait(5);
  await s.cron();
  wait(5);
  await s.cron();
  expect([s.outbox.length, slack.length]).toEqual([1, 3]);
});

test("a run that died while sending leaves the notice for a later one", async () => {
  const s = on({ ALERT_SLACK_WEBHOOK_URL: HOOK });
  const answers = globalThis.fetch;
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch; // the webhook call never returns
  await Promise.race([s.fail(), Bun.sleep(300)]);
  globalThis.fetch = answers;
  await s.cron();
  expect(slack).toHaveLength(0);
  wait(5);
  await s.cron();
  await s.cron();
  expect(slack).toHaveLength(1);
});

test("two runs at the same time send one notice", async () => {
  const quiet = on({});
  await quiet.fail();
  const s = on({ ALERT_EMAIL: "1", ALERT_SLACK_WEBHOOK_URL: HOOK });
  await Promise.all([s.cron(), s.cron(), s.cron()]);
  expect([s.outbox.length, slack.length]).toEqual([1, 1]);
});

test("a daily cap bounds what a flapping fault can send", async () => {
  const s = on({ ALERT_SLACK_WEBHOOK_URL: HOOK });
  for (let i = 0; i < 25; i++) {
    await s.fail();
    await s.resolve();
  }
  expect(slack).toHaveLength(20);
  expect((await s.feed())[0]).toMatchObject({ episode: 25 });
});

test.each(["https://evil.example/services/x", "http://hooks.slack.com/services/x", "not a url"])("a webhook that is not Slack's is never called: %s", async (url) => {
  const s = on({ ALERT_SLACK_WEBHOOK_URL: url });
  await s.fail();
  expect(slack).toEqual([]);
  expect(await s.feed()).toHaveLength(1);
});
