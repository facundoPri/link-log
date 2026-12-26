// FAC-323 (slice 323a): importing a Slack channel's past messages. The Workflow reads conversations.history one page
// of 15 at a time, newest first, saves the connection user's own links at their message's time, and checkpoints the
// oldest message it handled, so a restart or a new run resumes there. The fake history (qa/video/fake-slack.ts)
// pages and rate-limits as Slack does for an app outside the Marketplace.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { WorkflowStep } from "cloudflare:workers";
import { FAKE_HISTORY, FAKE_SLACK_ENV, fakeSlack, type FakeMessage } from "../qa/video/fake-slack";
import { importChannel, type SlackImportParams } from "../worker/slack-import";
import { forgetWorkspace, millisTs, sealToken, tsMillis } from "../worker/slack";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";
import { setUsed, stayInsideWindows } from "./support/quota";

type User = { userId: string; cookie: string };
let db: TestD1, env: Env, call: ReturnType<typeof client>;
let A: User, B: User;
let created: { id: string; params: SlackImportParams }[];
/** What SLACK_IMPORT.get(id).status() reports per instance id; an id not listed doesn't exist. */
let instances: Record<string, string>;
let historyCalls: URLSearchParams[];
let history: ((channel: string) => FakeMessage[]) | undefined;
/** When set, conversations.history answers this instead of the fake (a Slack refusal, an outage). */
let historyAnswer: (() => Response) | undefined;
const realFetch = globalThis.fetch;

const TEAM = "T0ACME", A_SLACK = "U_A1", CHANNEL = "C0READ1";
const article = (path: string) => `https://article.qa.example/slack/history/${path}`;
const HOUR_MS = 3_600_000;
const historyStart = tsMillis(FAKE_HISTORY.C0READ1![0]!.ts);

stayInsideWindows(60, 3600);
beforeEach(async () => {
  db = await TestD1.migrated();
  created = [];
  instances = {};
  historyCalls = [];
  history = undefined;
  historyAnswer = undefined;
  ({ env } = makeEnv(db, {
    ...FAKE_SLACK_ENV,
    SLACK_IMPORT: {
      create: async (options: { id: string; params: SlackImportParams }) => {
        created.push(options);
        instances[options.id] = "queued";
      },
      get: async (id: string) => {
        if (!(id in instances)) throw new Error("instance.not_found");
        return { status: async () => ({ status: instances[id] }) };
      },
    },
  }));
  call = client(env);
  A = await testSession(env, "a@example.test");
  B = await testSession(env, "b@example.test");
  await connect(TEAM, A_SLACK, A, [CHANNEL, "G0PRIV1"]);
  const used = new Set<string>();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    if (new URL(request.url).pathname === "/api/conversations.history") {
      historyCalls.push(new URL(request.url).searchParams);
      if (historyAnswer) return historyAnswer();
    }
    return fakeSlack(request, { ...FAKE_SLACK_ENV, clientId: FAKE_SLACK_ENV.SLACK_CLIENT_ID, clientSecret: FAKE_SLACK_ENV.SLACK_CLIENT_SECRET, firstUse: async (code) => !used.has(code) && !!used.add(code), history });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A Slack connection as the install leaves it, its bot token sealed, installed after the fake history. */
async function connect(team: string, slackUser: string, who: User, channels: string[], installedAt = Date.now()) {
  const sealed = await sealToken({ secret: String(env.BETTER_AUTH_SECRET) }, `xoxb-fake-${team}`);
  db.sqlite
    .query("INSERT INTO slack_connections(team_id,slack_user_id,user_id,team_name,bot_token,bot_user_id,channels,created_at,installed_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(team, slackUser, who.userId, team === TEAM ? "Acme" : team, sealed, `UBOT${team}`, JSON.stringify(channels), new Date().toISOString(), installedAt);
}

/**
 * A Workflow engine that runs steps inline and keeps their results, as Cloudflare does: running again with the same
 * engine replays finished steps (a restart). `crashAfter` steps, the next step throws, like an evicted Worker.
 * A sleep is recorded; `onSleep` can move the world on meanwhile (a quota window resetting). `afterStep` runs once a
 * step finished, before the next one starts: what a user does while the Workflow runs.
 */
function engine(options: {
  crashAfter?: number;
  onSleep?: (name: string, duration: string) => void;
  afterStep?: (name: string) => Promise<void> | void;
  /** Steps whose callback runs twice, as when a step's writes landed but the step failed and was retried. */
  retried?: (name: string) => boolean;
} = {}) {
  const results = new Map<string, unknown>();
  const sleeps: [string, string][] = [];
  const ran: string[] = [];
  let left = options.crashAfter ?? Infinity;
  const step = {
    async do(name: string, a: unknown, b?: unknown) {
      const fn = (b ?? a) as () => Promise<unknown>;
      if (results.has(name)) return structuredClone(results.get(name));
      if (left-- <= 0) throw new Error("evicted");
      ran.push(name);
      if (options.retried?.(name)) await fn();
      const result = await fn();
      results.set(name, structuredClone(result));
      await options.afterStep?.(name);
      return result;
    },
    async sleep(name: string, duration: string) {
      if (results.has(name)) return;
      sleeps.push([name, duration]);
      options.onSleep?.(name, duration);
      results.set(name, undefined);
    },
  } as unknown as WorkflowStep;
  return {
    step,
    sleeps,
    ran,
    crashes: (n: number) => void (left = n),
    healthy: () => void (left = Infinity),
  };
}

/** Starts an import of `channel` the way the route does, without the route: a running row for run `run`. */
function startRow(run = "run1", team = TEAM) {
  const now = new Date().toISOString();
  db.sqlite
    .query("INSERT INTO slack_imports(team_id,slack_user_id,channel_id,user_id,status,instance_id,started_at,updated_at) VALUES(?,?,?,?,'running',?,?,?) ON CONFLICT DO UPDATE SET status='running',instance_id=excluded.instance_id")
    .run(team, A_SLACK, CHANNEL, A.userId, `${run}-0`, now, now);
  return { teamId: team, slackUserId: A_SLACK, channelId: CHANNEL, run, generation: 0 } satisfies SlackImportParams;
}

type Stamped = { original_url: string; created_at: string; last_saved_at: string };
const library = (who = A) =>
  db.sqlite.query("SELECT original_url,created_at,last_saved_at FROM links WHERE user_id=? ORDER BY last_saved_at DESC,id").all(who.userId) as Stamped[];
const row = () =>
  db.sqlite.query("SELECT status,messages_read,links_found,checkpoint,instance_id FROM slack_imports WHERE slack_user_id=? AND channel_id=?").get(A_SLACK, CHANNEL) as {
    status: string; messages_read: number; links_found: number; checkpoint: string | null; instance_id: string;
  };
const counter = (key: string) => (db.sqlite.query("SELECT count FROM app_rate_limits WHERE key=?").get(key) as { count: number } | null)?.count ?? 0;
const iso = (ts: string) => new Date(tsMillis(ts)).toISOString();

/** U_A1's links in #read-later's fake history, with the ts of each posting, oldest first. */
const OWN = FAKE_HISTORY.C0READ1!.flatMap((m) =>
  m.user === "U_A1" && !m.subtype ? [...m.text.matchAll(/https:\/\/article\.qa\.example\/slack\/history\/[\w-]+/g)].map((u) => ({ url: u[0], ts: m.ts })) : [],
);
const OWN_URLS = [...new Set(OWN.map((o) => o.url))];

describe("importing a channel", () => {
  test("saves the connection user's own links, decoded, each at its message's time; other members, bots and joins save nothing", async () => {
    const run = engine();
    await importChannel(env, startRow(), run.step);
    const saved = library();
    expect(saved.map((l) => l.original_url).sort()).toEqual([...OWN_URLS].sort());
    expect(OWN_URLS).toHaveLength(22);
    expect(saved.some((l) => /from-b|from-bot|\/b-\d/.test(l.original_url))).toBe(false);
    expect(library(B)).toEqual([]);
    for (const link of saved) {
      const postings = OWN.filter((o) => o.url === link.original_url).map((o) => o.ts);
      expect(link.created_at).toBe(iso(postings[0]!));
      expect(link.last_saved_at).toBe(iso(postings.at(-1)!));
    }
    // The library shows them in Slack's order: newest message first.
    expect(saved.map((l) => l.last_saved_at)).toEqual([...saved.map((l) => l.last_saved_at)].sort().reverse());
    expect(row()).toMatchObject({ status: "done", messages_read: 33, links_found: OWN_URLS.length, checkpoint: FAKE_HISTORY.C0READ1![0]!.ts });
  });

  test("a URL posted three times keeps its oldest posting as created_at and its newest as last_saved_at", async () => {
    await importChannel(env, startRow(), engine().step);
    const repeat = library().find((l) => l.original_url === article("repeat"))!;
    const postings = OWN.filter((o) => o.url === article("repeat")).map((o) => o.ts);
    expect(postings).toHaveLength(3);
    expect(repeat).toMatchObject({ created_at: iso(postings[0]!), last_saved_at: iso(postings[2]!) });
  });

  test("a Link saved before the import keeps its created_at, and its last_saved_at when that is more recent", async () => {
    const recent = await call("/api/links", { body: { url: article("first") }, cookie: A.cookie });
    expect(recent.status).toBe(201);
    const before = library().find((l) => l.original_url === article("first"))!;
    await importChannel(env, startRow(), engine().step);
    expect(library().find((l) => l.original_url === article("first"))).toEqual(before);
  });

  test("each batch is a Slack batch of that channel, with an Extraction for every new Link", async () => {
    await importChannel(env, startRow(), engine().step);
    const configs = db.sqlite.query("SELECT DISTINCT config FROM batches WHERE user_id=?").all(A.userId) as { config: string }[];
    expect(configs.map((c) => JSON.parse(c.config))).toEqual([{ source: "slack", teamId: TEAM, teamName: "Acme", channelId: CHANNEL }]);
    expect((db.sqlite.query("SELECT count(*) n FROM jobs j JOIN links l ON l.id=j.link_id WHERE l.user_id=?").get(A.userId) as { n: number }).n).toBe(22);
  });

  test("only messages from before the connection are read: the first page ends at installed_at", async () => {
    db.sqlite.query("DELETE FROM slack_connections").run();
    const installedAt = historyStart + 10 * HOUR_MS + 500;
    await connect(TEAM, A_SLACK, A, [CHANNEL], installedAt);
    await importChannel(env, startRow(), engine().step);
    expect(historyCalls[0]!.get("latest")).toBe(millisTs(installedAt));
    const urls = library().map((l) => l.original_url).sort();
    expect(urls).toEqual(OWN.filter((o) => tsMillis(o.ts) < installedAt).map((o) => o.url).filter((u, i, all) => all.indexOf(u) === i).sort());
    expect(row()).toMatchObject({ status: "done", messages_read: 11 });
  });
});

describe("pacing", () => {
  test("one history call per minute, each page of 15 starting before the oldest message already handled", async () => {
    const run = engine();
    await importChannel(env, startRow(), run.step);
    expect(historyCalls.map((q) => q.get("limit"))).toEqual(["15", "15", "15"]);
    const newestFirst = [...FAKE_HISTORY.C0READ1!].reverse();
    expect(historyCalls.slice(1).map((q) => q.get("latest"))).toEqual([newestFirst[14]!.ts, newestFirst[29]!.ts]);
    expect(historyCalls.every((q) => q.get("inclusive") === "false" && !q.has("cursor"))).toBe(true);
    // A pause of a minute between two calls, none after the last page.
    expect(run.sleeps.map(([, d]) => d)).toEqual(["1 minute", "1 minute"]);
  });

  test("a 429 waits Slack's Retry-After, then reads the same page again", async () => {
    db.sqlite.query("DELETE FROM slack_connections").run();
    await connect("T0RATELIMITED", A_SLACK, A, [CHANNEL]);
    const run = engine();
    await importChannel(env, startRow("run1", "T0RATELIMITED"), run.step);
    expect(run.sleeps.filter(([, d]) => d === "30 seconds")).toHaveLength(3);
    expect(historyCalls).toHaveLength(6);
    expect(library().map((l) => l.original_url).sort()).toEqual([...OWN_URLS].sort());
  });
});

describe("restarts", () => {
  test("a Worker restart replays the finished steps and resumes: every link saved once, links charged once", async () => {
    const run = engine({ crashAfter: 9 });
    const params = startRow();
    await expect(importChannel(env, params, run.step)).rejects.toThrow("evicted");
    run.crashes(9);
    await expect(importChannel(env, params, run.step)).rejects.toThrow("evicted");
    run.healthy();
    await importChannel(env, params, run.step);
    expect(new Set(run.ran).size).toBe(run.ran.length);
    expect(library().map((l) => l.original_url).sort()).toEqual([...OWN_URLS].sort());
    expect(counter(`links:${A.userId}`)).toBe(22);
    expect(row()).toMatchObject({ status: "done", messages_read: 33, links_found: OWN_URLS.length });
  });

  test("a new instance resumes from the checkpoint: it reads only messages older than it", async () => {
    const params = startRow();
    await expect(importChannel(env, params, engine({ crashAfter: 12 }).step)).rejects.toThrow("evicted");
    const { checkpoint, messages_read } = row();
    expect(checkpoint).not.toBeNull();
    historyCalls = [];
    await importChannel(env, params, engine().step);
    expect(historyCalls[0]!.get("latest")).toBe(checkpoint!);
    expect(library().map((l) => l.original_url).sort()).toEqual([...OWN_URLS].sort());
    expect(row()).toMatchObject({ status: "done", messages_read: 33 });
    expect(messages_read).toBeLessThan(33);
  });

  test("near the step limit, the import continues in a new instance from the checkpoint", async () => {
    const params = startRow();
    await importChannel(env, params, engine().step, { stepBudget: 10 });
    expect(created.map((c) => c.id)).toEqual(["run1-1"]);
    expect(created[0]!.params).toEqual({ ...params, generation: 1 });
    expect(row()).toMatchObject({ status: "running", instance_id: "run1-1" });
    // The instance it replaced does nothing more.
    await importChannel(env, params, engine().step);
    expect(row()).toMatchObject({ status: "running", instance_id: "run1-1" });
    for (let i = 0; i < created.length; i++) await importChannel(env, created[i]!.params, engine().step, { stepBudget: 10 });
    expect(row()).toMatchObject({ status: "done", messages_read: 33, links_found: OWN_URLS.length });
    expect(library().map((l) => l.original_url).sort()).toEqual([...OWN_URLS].sort());
  });
});

describe("quotas", () => {
  test("a spent links quota pauses the import until the window resets; nothing is dropped", async () => {
    setUsed(db, `links:${A.userId}`, 495, 3600);
    const run = engine({ onSleep: (name) => name.startsWith("quota") && db.sqlite.query("DELETE FROM app_rate_limits WHERE key=?").run(`links:${A.userId}`) });
    await importChannel(env, startRow(), run.step);
    expect(run.sleeps.filter(([name]) => name.startsWith("quota"))).toHaveLength(1);
    expect(library().map((l) => l.original_url).sort()).toEqual([...OWN_URLS].sort());
    expect(row()).toMatchObject({ status: "done", links_found: OWN_URLS.length });
  });

  test("a spent writes quota waits for the next minute; each message charges 1 write", async () => {
    setUsed(db, `writes:${A.userId}`, 115, 60);
    const run = engine({ onSleep: (name) => name.startsWith("quota") && db.sqlite.query("DELETE FROM app_rate_limits WHERE key=?").run(`writes:${A.userId}`) });
    await importChannel(env, startRow(), run.step);
    expect(run.sleeps.filter(([name]) => name.startsWith("quota")).length).toBeGreaterThanOrEqual(1);
    expect(library().map((l) => l.original_url).sort()).toEqual([...OWN_URLS].sort());
  });

  test("reading never charges: a channel with no links of the user's spends no write", async () => {
    history = () => FAKE_HISTORY.C0READ1!.filter((m) => m.user !== "U_A1");
    await importChannel(env, startRow(), engine().step);
    expect(counter(`writes:${A.userId}`)).toBe(0);
    expect(row()).toMatchObject({ status: "done", links_found: 0 });
  });
});

describe("running it again", () => {
  test("creates no new Link, charges no link and changes no order", async () => {
    await importChannel(env, startRow(), engine().step);
    const first = library();
    db.sqlite.query("DELETE FROM slack_imports").run();
    await importChannel(env, startRow("run2"), engine().step);
    expect(library()).toEqual(first);
    expect(counter(`links:${A.userId}`)).toBe(22);
  });

  test("a finished import resumed from its checkpoint reads one empty page and saves nothing", async () => {
    await importChannel(env, startRow(), engine().step);
    historyCalls = [];
    await importChannel(env, startRow("run2"), engine().step);
    expect(historyCalls).toHaveLength(1);
    expect(row()).toMatchObject({ status: "done", messages_read: 33 });
  });
});

describe("POST /api/slack/connections/:team/:user/channels/:channel/import", () => {
  const start = (who: User, channel = CHANNEL, team = TEAM, user = A_SLACK) => call(`/api/slack/connections/${team}/${user}/channels/${channel}/import`, { body: {}, cookie: who.cookie });

  test("starts a Workflow instance for an allowed channel and answers 202 with the running import", async () => {
    const res = await start(A);
    expect(res.status).toBe(202);
    expect((await res.json()) as unknown).toEqual({ import: { channelId: CHANNEL, status: "running", reason: null, messagesRead: 0, linksFound: 0 } });
    expect(created).toHaveLength(1);
    expect(created[0]!.params).toMatchObject({ teamId: TEAM, slackUserId: A_SLACK, channelId: CHANNEL, generation: 0 });
    expect(created[0]!.id).toBe(`${created[0]!.params.run}-0`);
    expect(row()).toMatchObject({ status: "running", instance_id: created[0]!.id });
  });

  test("a second start while it runs answers 409 and starts nothing", async () => {
    await start(A);
    const again = await start(A);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { code: string }).code).toBe("slack-import-running");
    expect(created).toHaveLength(1);
  });

  test.each(["running", "queued", "waiting", "paused"])("an instance that is still %s keeps the 409", async (status) => {
    await start(A);
    instances[created[0]!.id] = status;
    expect((await start(A)).status).toBe(409);
    expect(created).toHaveLength(1);
  });

  test("an instance whose status can't be read keeps the 409: never two instances for one import", async () => {
    await start(A);
    (env as unknown as { SLACK_IMPORT: { get: unknown } }).SLACK_IMPORT.get = async () => {
      throw new Error("internal error");
    };
    expect((await start(A)).status).toBe(409);
    expect(created).toHaveLength(1);
  });

  test.each([["errored"], ["terminated"], ["complete"], ["missing"]])(
    "a running import whose instance is %s is marked failed and started again from its checkpoint",
    async (status) => {
      await start(A);
      db.sqlite.query("UPDATE slack_imports SET checkpoint='1793520000.000100',messages_read=9").run();
      if (status === "missing") delete instances[created[0]!.id];
      else instances[created[0]!.id] = status;
      const again = await start(A);
      expect(again.status).toBe(202);
      expect(created).toHaveLength(2);
      expect(row()).toMatchObject({ status: "running", instance_id: created[1]!.id, checkpoint: "1793520000.000100", messages_read: 9 });
    },
  );

  test("a channel that isn't allowed answers 409; someone else's connection answers 404", async () => {
    const res = await start(A, "C0LINKS");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("slack-channel-not-allowed");
    expect((await start(B)).status).toBe(404);
    expect(created).toHaveLength(0);
  });

  test("starting a finished import again resumes from its checkpoint", async () => {
    await start(A);
    await importChannel(env, created[0]!.params, engine().step);
    const { checkpoint } = row();
    expect((await start(A)).status).toBe(202);
    expect(row()).toMatchObject({ status: "running", checkpoint, instance_id: created[1]!.id });
  });

  test("when the instance can't be created, the import is left as it was and the route fails", async () => {
    (env as unknown as { SLACK_IMPORT: unknown }).SLACK_IMPORT = { create: async () => { throw new Error("workflows unavailable"); } };
    expect((await start(A)).status).toBe(500);
    expect(row()).toBeNull();
  });
});

/** Calls the routes as Demo A, the way Settings will. */
const route = (path: string, init: { method?: string; body?: unknown } = {}) =>
  call(`/api/slack/connections/${TEAM}/${A_SLACK}${path}`, { body: {}, ...init, cookie: A.cookie });
const cancel = () => route(`/channels/${CHANNEL}/import/cancel`);
/** Calls `fn` once, after the `n`th add step (1-based) finished. */
const afterAdd = (n: number, fn: () => Promise<unknown> | unknown) => {
  let adds = 0;
  return async (name: string) => void (name.startsWith("add-") && ++adds === n && (await fn()));
};
/** U_A1's kept messages, newest first, as the import handles them. */
const KEPT = [...FAKE_HISTORY.C0READ1!].reverse().filter((m) => m.user === "U_A1" && !m.subtype && /https?:/.test(m.text));
const urlsOf = (messages: FakeMessage[]) => [...new Set(messages.flatMap((m) => [...m.text.matchAll(/https:\/\/article\.qa\.example\/slack\/history\/[\w-]+/g)].map((u) => u[0])))].sort();
const savedUrls = () => library().map((l) => l.original_url).sort();

describe("Cancel", () => {
  test("stops after the message in progress; the Links already imported stay", async () => {
    const params = startRow();
    const run = engine({ afterStep: afterAdd(3, async () => expect((await cancel()).status).toBe(200)) });
    await importChannel(env, params, run.step);
    expect(row()).toMatchObject({ status: "cancelled", checkpoint: KEPT[2]!.ts });
    expect(savedUrls()).toEqual(urlsOf(KEPT.slice(0, 3)));
    // The next message's step finds the import cancelled, saves nothing, and the run ends there.
    expect(run.ran.at(-1)).toBe(`add-${KEPT[3]!.ts}-0`);
  });

  test("answers the import as cancelled; an import that isn't running stays as it is; none at all is 404", async () => {
    startRow();
    const res = await cancel();
    expect(res.status).toBe(200);
    expect(((await res.json()) as { import: unknown }).import).toEqual({ channelId: CHANNEL, status: "cancelled", reason: null, messagesRead: 0, linksFound: 0 });
    db.sqlite.query("UPDATE slack_imports SET status='done'").run();
    expect(((await (await cancel()).json()) as { import: { status: string } }).import.status).toBe("done");
    expect((await route("/channels/G0PRIV1/import/cancel")).status).toBe(404);
    expect((await call(`/api/slack/connections/${TEAM}/${A_SLACK}/channels/${CHANNEL}/import/cancel`, { body: {}, cookie: B.cookie })).status).toBe(404);
  });

  test("starting again resumes from the checkpoint: no message read twice, nothing charged twice", async () => {
    const run = engine({ afterStep: afterAdd(3, cancel) });
    await importChannel(env, startRow(), run.step);
    const { checkpoint } = row();
    expect((await route(`/channels/${CHANNEL}/import`)).status).toBe(202);
    historyCalls = [];
    await importChannel(env, created.at(-1)!.params, engine().step);
    expect(historyCalls[0]!.get("latest")).toBe(checkpoint!);
    expect(row()).toMatchObject({ status: "done", messages_read: 33, links_found: OWN_URLS.length });
    expect(savedUrls()).toEqual([...OWN_URLS].sort());
    expect(counter(`links:${A.userId}`)).toBe(OWN_URLS.length);
    expect(counter(`writes:${A.userId}`)).toBe(KEPT.length + 2);
  });

  test("the instance it replaced does nothing when it wakes", async () => {
    const old = startRow();
    await cancel();
    expect((await route(`/channels/${CHANNEL}/import`)).status).toBe(202);
    await importChannel(env, old, engine().step);
    expect(historyCalls).toHaveLength(0);
    expect(row()).toMatchObject({ status: "running", instance_id: created.at(-1)!.id });
  });
});

describe("stopping without Cancel", () => {
  test("removing the channel from the allowed list cancels its import; nothing read but not yet added is saved", async () => {
    const run = engine({
      afterStep: afterAdd(2, async () => expect((await route("/channels", { method: "PUT", body: { channels: ["G0PRIV1"] } })).status).toBe(200)),
    });
    await importChannel(env, startRow(), run.step);
    expect(row()).toMatchObject({ status: "cancelled", checkpoint: KEPT[1]!.ts });
    expect(savedUrls()).toEqual(urlsOf(KEPT.slice(0, 2)));
  });

  test("keeping the channel allowed while changing the others leaves the import running", async () => {
    startRow();
    expect((await route("/channels", { method: "PUT", body: { channels: [CHANNEL] } })).status).toBe(200);
    expect(row()).toMatchObject({ status: "running" });
  });

  test("disconnecting deletes the import and the run stops at its next step", async () => {
    const { installed_at } = db.sqlite.query("SELECT installed_at FROM slack_connections").get() as { installed_at: number };
    const run = engine({
      afterStep: afterAdd(2, async () => expect((await route("", { method: "DELETE", body: { installedAt: installed_at } })).status).toBe(200)),
    });
    await importChannel(env, startRow(), run.step);
    expect(row()).toBeNull();
    expect(savedUrls()).toEqual(urlsOf(KEPT.slice(0, 2)));
  });

  test("Slack removing the app from the workspace stops the run the same way", async () => {
    const run = engine({ afterStep: afterAdd(2, () => forgetWorkspace(env.DB, TEAM, Math.floor(Date.now() / 1000))) });
    await importChannel(env, startRow(), run.step);
    expect(row()).toBeNull();
    expect(savedUrls()).toEqual(urlsOf(KEPT.slice(0, 2)));
  });

  test("adding Linklog to Slack again does not stop a running import", async () => {
    const run = engine({
      afterStep: afterAdd(2, () => db.sqlite.query("UPDATE slack_connections SET installed_at=installed_at+1000,bot_user_id='UBOTNEW'").run()),
    });
    await importChannel(env, startRow(), run.step);
    expect(row()).toMatchObject({ status: "done" });
    expect(savedUrls()).toEqual([...OWN_URLS].sort());
  });
});

describe("Slack refusals", () => {
  const refuse = (error: string) => () => Response.json({ ok: false, error });

  test.each([
    ["not_in_channel", /no longer in this channel/],
    ["channel_not_found", /can't find this channel/],
    ["token_revoked", /Add Linklog to Slack again/],
    ["invalid_auth", /Add Linklog to Slack again/],
    ["missing_scope", /Add Linklog to Slack again/],
    ["some_new_error", /Slack refused.*some_new_error/],
  ])("%s on a later page ends the import as failed with a plain reason; the Links already imported stay", async (error, reason) => {
    const run = engine({ onSleep: (name) => void (name.startsWith("pace-") && (historyAnswer = refuse(error))) });
    await importChannel(env, startRow(), run.step);
    const failed = db.sqlite.query("SELECT status,reason,messages_read FROM slack_imports").get() as { status: string; reason: string; messages_read: number };
    expect(failed).toMatchObject({ status: "failed", messages_read: 15 });
    expect(failed.reason).toMatch(reason);
    expect(library().length).toBeGreaterThan(0);
  });

  test("a bot token Linklog can't read ends the import as failed", async () => {
    db.sqlite.query("UPDATE slack_connections SET bot_token='sealed-with-another-secret'").run();
    await importChannel(env, startRow(), engine().step);
    expect(db.sqlite.query("SELECT status,reason FROM slack_imports").get()).toMatchObject({ status: "failed", reason: expect.stringMatching(/Add Linklog to Slack again/) });
  });

  test("an error that outlasts the step's retries ends the import as failed instead of leaving it running", async () => {
    historyAnswer = () => {
      throw new TypeError("network down");
    };
    await importChannel(env, startRow(), engine().step);
    expect(db.sqlite.query("SELECT status,reason FROM slack_imports").get()).toMatchObject({ status: "failed", reason: expect.stringMatching(/Try again/) });
  });

  test("a failed import starts again from its checkpoint", async () => {
    const run = engine({ onSleep: (name) => void (name.startsWith("pace-") && (historyAnswer = refuse("not_in_channel"))) });
    await importChannel(env, startRow(), run.step);
    const { checkpoint } = row();
    historyAnswer = undefined;
    expect((await route(`/channels/${CHANNEL}/import`)).status).toBe(202);
    expect(db.sqlite.query("SELECT status,reason FROM slack_imports").get()).toEqual({ status: "running", reason: null });
    historyCalls = [];
    await importChannel(env, created.at(-1)!.params, engine().step);
    expect(historyCalls[0]!.get("latest")).toBe(checkpoint!);
    expect(savedUrls()).toEqual([...OWN_URLS].sort());
  });
});

// FAC-177: a failed import is an alert when the fault is ours or Slack's, by labels of ours only.
describe("alerts", () => {
  const refuse = (error: string) => () => Response.json({ ok: false, error });
  const alerts = () => db.sqlite.query("SELECT kind,subject,cause,status,episode,count FROM alerts").all() as { cause: string }[];
  const open = (cause: string, over = {}) => ({ kind: "background", subject: "slack/import", cause, status: "open", episode: 1, count: 1, ...over });

  test("an import Slack stopped answering is one alert per import, and after an operator resolves it the next one reopens it", async () => {
    historyAnswer = refuse("internal_error");
    await importChannel(env, startRow("run1"), engine().step);
    await importChannel(env, startRow("run2"), engine().step);
    expect(alerts()).toEqual([open("slack-unavailable", { count: 2 })]);
    db.sqlite.exec("UPDATE alerts SET status='resolved',resolution='admin'");
    await importChannel(env, startRow("run3"), engine().step);
    expect(alerts()).toEqual([open("slack-unavailable", { episode: 2 })]);
  });

  test("an error that lost its class between Workflow steps has the same cause", async () => {
    const step = { do: async (name: string, fn: () => Promise<unknown>) => { if (name.startsWith("read-")) throw new Error("Slack conversations.history failed: unreachable"); return fn(); } } as unknown as WorkflowStep;
    await importChannel(env, startRow(), step);
    expect(alerts()).toEqual([open("slack-unavailable")]);
  });

  test("a refusal we don't know and a token we can't read are ours to look at, without Slack's text or any id", async () => {
    historyAnswer = refuse("https://leak.example/?channel=C0READ1 a@example.test");
    await importChannel(env, startRow("run1"), engine().step);
    db.sqlite.query("UPDATE slack_connections SET bot_token='sealed-with-another-secret'").run();
    await importChannel(env, startRow("run2"), engine().step);
    expect(alerts()).toEqual([open("slack-refused"), open("slack-token-unreadable")]);
    const stored = JSON.stringify(db.sqlite.query("SELECT * FROM alerts").all());
    for (const secret of ["leak.example", "@", TEAM, A_SLACK, CHANNEL, "Acme", "run1", A.userId, "sealed"]) expect(stored).not.toContain(secret);
  });

  test("our own failure keeps its type as the cause", async () => {
    history = () => { throw new TypeError("never used"); };
    historyAnswer = () => Response.json({ ok: true, messages: FAKE_HISTORY.C0READ1!.slice(0, 5), has_more: false });
    db.sqlite.exec("ALTER TABLE links RENAME TO links_gone");
    await importChannel(env, startRow(), engine().step);
    db.sqlite.exec("ALTER TABLE links_gone RENAME TO links");
    expect(alerts()).toEqual([open("SQLiteError")]);
  });

  test.each(["not_in_channel", "channel_not_found", "token_revoked", "account_inactive"])("what the user or their workspace decided is none: %s", async (error) => {
    historyAnswer = refuse(error);
    await importChannel(env, startRow(), engine().step);
    expect(row()).toMatchObject({ status: "failed" });
    expect(alerts()).toEqual([]);
  });

  test("a finished import and a cancelled one whose last step failed are none", async () => {
    await importChannel(env, startRow("run1"), engine().step);
    const params = startRow("run2");
    historyAnswer = refuse("internal_error");
    db.sqlite.query("UPDATE slack_imports SET checkpoint=NULL").run();
    const run = engine();
    const cancelled = { ...run.step, do: async (name: string, fn: () => Promise<unknown>) => { if (name.startsWith("read-")) { await cancel(); throw new Error("boom"); } return fn(); } } as unknown as WorkflowStep;
    await importChannel(env, params, cancelled);
    expect(row()).toMatchObject({ status: "cancelled" });
    expect(alerts()).toEqual([]);
  });

  test("an import whose instance died is one alert, however many times its progress is read", async () => {
    startRow();
    db.sqlite.query("UPDATE slack_imports SET updated_at=?").run(new Date(Date.now() - 6 * 60_000).toISOString());
    const read = () => call(`/api/slack/connections/${TEAM}/${A_SLACK}/imports`, { cookie: A.cookie });
    await Promise.all([read(), read()]);
    await read();
    expect(row()).toMatchObject({ status: "failed" });
    expect(alerts()).toEqual([open("interrupted")]);
  });
});

describe("the QA fake", () => {
  test("a REVOKED workspace answers the first page, then token_revoked: the import fails with its reason", async () => {
    db.sqlite.query("DELETE FROM slack_connections").run();
    await connect("T0REVOKED", A_SLACK, A, [CHANNEL]);
    await importChannel(env, startRow("run1", "T0REVOKED"), engine().step);
    expect(db.sqlite.query("SELECT status,reason,messages_read FROM slack_imports").get()).toMatchObject({ status: "failed", reason: expect.stringMatching(/Add Linklog to Slack again/), messages_read: 15 });
    expect(library().length).toBeGreaterThan(0);
  });
});

describe("retried steps", () => {
  test("a step retried after its writes landed counts its messages and links once", async () => {
    await importChannel(env, startRow(), engine({ retried: (name) => name.startsWith("add-") || name.startsWith("page-") }).step);
    expect(row()).toMatchObject({ status: "done", messages_read: 33, links_found: OWN_URLS.length, checkpoint: FAKE_HISTORY.C0READ1![0]!.ts });
    expect(savedUrls()).toEqual([...OWN_URLS].sort());
  });
});

describe("linksFound", () => {
  test("counts the Links the import added, not Duplicates or a URL posted again", async () => {
    expect((await call("/api/links", { body: { url: article("first") }, cookie: A.cookie })).status).toBe(201);
    await importChannel(env, startRow(), engine().step);
    expect(row()).toMatchObject({ status: "done", links_found: OWN_URLS.length - 1 });
  });
});

describe("GET /api/slack/connections/:team/:user/imports", () => {
  const read = (who: User, team = TEAM, user = A_SLACK) => call(`/api/slack/connections/${team}/${user}/imports`, { cookie: who.cookie });

  test("lists the connection's imports with their progress and reason", async () => {
    startRow();
    db.sqlite.query("UPDATE slack_imports SET messages_read=15,links_found=12").run();
    const now = new Date().toISOString();
    db.sqlite
      .query("INSERT INTO slack_imports(team_id,slack_user_id,channel_id,user_id,status,reason,instance_id,started_at,updated_at) VALUES(?,?,?,?,'failed','Slack can''t find this channel anymore.','x-0',?,?)")
      .run(TEAM, A_SLACK, "G0PRIV1", A.userId, now, now);
    const res = await read(A);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { imports: unknown[] }).imports).toEqual([
      { channelId: CHANNEL, status: "running", reason: null, messagesRead: 15, linksFound: 12 },
      { channelId: "G0PRIV1", status: "failed", reason: "Slack can't find this channel anymore.", messagesRead: 0, linksFound: 0 },
    ]);
  });

  test("a connection without imports lists none; someone else's answers 404", async () => {
    const res = await read(A);
    expect(((await res.json()) as { imports: unknown[] }).imports).toEqual([]);
    expect((await read(B)).status).toBe(404);
  });

  const staleFor = (minutes: number) =>
    db.sqlite.query("UPDATE slack_imports SET updated_at=?").run(new Date(Date.now() - minutes * 60_000).toISOString());
  const listed = async () => ((await (await read(A)).json()) as { imports: { status: string; reason: string | null }[] }).imports[0];

  test("a running import not updated for over 5 minutes whose instance ended comes back failed, with a reason", async () => {
    startRow();
    staleFor(6);
    instances["run1-0"] = "errored";
    expect(await listed()).toMatchObject({ status: "failed", reason: "The import stopped unexpectedly." });
    expect(row()).toMatchObject({ status: "failed" });
  });

  test("one whose instance doesn't exist any more comes back failed too", async () => {
    startRow();
    staleFor(6);
    expect(await listed()).toMatchObject({ status: "failed" });
  });

  test("a stale import whose instance is still alive (waiting out a quota) stays running", async () => {
    startRow();
    staleFor(30);
    instances["run1-0"] = "waiting";
    expect(await listed()).toMatchObject({ status: "running", reason: null });
  });

  test("a running import updated in the last 5 minutes is not checked", async () => {
    startRow();
    staleFor(4);
    (env as unknown as { SLACK_IMPORT: { get: unknown } }).SLACK_IMPORT.get = async () => {
      throw new Error("must not be called");
    };
    expect(await listed()).toMatchObject({ status: "running" });
  });

  test("works when the bot token can't be read: progress never needs Slack", async () => {
    startRow();
    db.sqlite.query("UPDATE slack_connections SET bot_token='sealed-with-another-secret'").run();
    expect((await read(A)).status).toBe(200);
  });
});
