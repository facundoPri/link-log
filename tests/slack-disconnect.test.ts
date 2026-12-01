// FAC-321 (slice 321c): a workspace's Slack connections go away when Slack says the app was removed
// (app_uninstalled, tokens_revoked for the bot), and when their owner disconnects them. Disconnecting a workspace's
// last connection uninstalls the app from it first (docs/grills/FAC-170-slack.md, B5e).
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { symmetricEncrypt } from "better-auth/crypto";
import { FAKE_SLACK_ENV, fakeSlack } from "../qa/video/fake-slack";
import { slackSignature, workspaceEvent } from "../qa/video/slack-events";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";
import { stayInsideWindows } from "./support/quota";

type User = { userId: string; cookie: string };
type Row = { team_id: string; slack_user_id: string; user_id: string; installed_at: number };
let db: TestD1, env: Env, call: ReturnType<typeof client>;
let A: User, B: User;

const TEAM = "T0ACME", OTHER_TEAM = "T0GLOBEX";
const realFetch = globalThis.fetch;
/** Every request the Worker sent to slack.com, and an optional override answering some of them. */
let slackCalls: { method: string; params: URLSearchParams; token: string | null }[] = [];
let slackOverride: ((method: string) => Response | Promise<Response> | undefined) | undefined;
/** Runs before each D1 statement the Worker sends, to interleave two requests (like fakes.onSql in worker-harness). */
let onSql: ((sql: string) => Promise<void>) | undefined;

/** env.DB with a hook before each statement runs. Better Auth and the routes see the same D1 surface. */
function hooked(d1: TestD1): D1Database {
  type Stmt = ReturnType<TestD1["prepare"]>;
  const wrap = (stmt: Stmt): unknown => {
    const before = async () => onSql?.(stmt.sql);
    return {
      inner: stmt,
      bind: (...params: unknown[]) => wrap(stmt.bind(...params)),
      first: async (column?: string) => (await before(), stmt.first(column)),
      all: async () => (await before(), stmt.all()),
      run: async () => (await before(), stmt.run()),
      raw: async () => (await before(), stmt.raw()),
    };
  };
  return {
    prepare: (sql: string) => wrap(d1.prepare(sql)),
    batch: (list: { inner: Stmt }[]) => d1.batch(list.map((s) => s.inner)),
    exec: (sql: string) => d1.exec(sql),
  } as unknown as D1Database;
}

stayInsideWindows(3600);
beforeEach(async () => {
  db = await TestD1.migrated();
  ({ env } = makeEnv(db, FAKE_SLACK_ENV));
  A = await testSession(env, "a@example.test");
  B = await testSession(env, "b@example.test");
  env = { ...env, DB: hooked(db) } as Env;
  call = client(env);
  onSql = undefined;
  slackCalls = [];
  slackOverride = undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    if (url.hostname !== "slack.com") return realFetch(input as RequestInfo, init);
    const method = url.pathname.replace(/^\/api\//, "");
    const params = request.method === "POST" ? new URLSearchParams(await request.clone().text()) : url.searchParams;
    slackCalls.push({ method, params, token: request.headers.get("authorization") });
    const override = await slackOverride?.(method);
    if (override) return override;
    return fakeSlack(request, { clientId: FAKE_SLACK_ENV.SLACK_CLIENT_ID, clientSecret: FAKE_SLACK_ENV.SLACK_CLIENT_SECRET, firstUse: async () => true });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A Slack connection as the callback leaves it: the workspace's bot token sealed with the app's secret. */
async function link(team: string, slackUser: string, who: User, installedAt: number) {
  const sealed = await symmetricEncrypt({ key: env.BETTER_AUTH_SECRET!, data: `xoxb-fake-${team}` });
  db.sqlite
    .query("INSERT INTO slack_connections(team_id,slack_user_id,user_id,team_name,bot_token,bot_user_id,created_at,installed_at) VALUES(?,?,?,?,?,?,?,?)")
    .run(team, slackUser, who.userId, team === TEAM ? "Acme" : "Globex", sealed, `UBOT${team}`, new Date().toISOString(), installedAt);
}
const rows = () =>
  (db.sqlite.query("SELECT team_id,slack_user_id,user_id,installed_at FROM slack_connections ORDER BY team_id,slack_user_id").all() as Row[]).map(
    (r) => `${r.team_id}/${r.slack_user_id}`,
  );
const uninstalls = () => slackCalls.filter((c) => c.method === "apps.uninstall");

const postEvent = async (event: unknown) => {
  const raw = JSON.stringify(event);
  return call("/api/slack/events", { rawBody: raw, origin: null, headers: await slackSignature(raw) });
};
const disconnect = (who: User, team: string, slackUser: string, body: unknown) =>
  call(`/api/slack/connections/${team}/${slackUser}`, { method: "DELETE", cookie: who.cookie, body });

describe("Slack removes the app from a workspace", () => {
  const T = 1_800_000_000; // event_time, Unix seconds
  beforeEach(async () => {
    await link(TEAM, "U_A1", A, T * 1000 - 60_000);
    await link(TEAM, "U_B1", B, T * 1000 - 1);
    await link(OTHER_TEAM, "U_A9", A, T * 1000 - 60_000);
  });

  test("app_uninstalled deletes every connection of that workspace, and only that workspace", async () => {
    const res = await postEvent(workspaceEvent(TEAM, { type: "app_uninstalled" }, T));
    expect(res.status).toBe(200);
    expect(rows()).toEqual([`${OTHER_TEAM}/U_A9`]);
  });

  test("tokens_revoked for the bot does the same; with only user (oauth) tokens it deletes nothing", async () => {
    expect((await postEvent(workspaceEvent(TEAM, { type: "tokens_revoked", tokens: { oauth: ["U_A1", "U_B1"] } }, T))).status).toBe(200);
    expect(rows()).toEqual([`${TEAM}/U_A1`, `${TEAM}/U_B1`, `${OTHER_TEAM}/U_A9`]);
    expect((await postEvent(workspaceEvent(TEAM, { type: "tokens_revoked", tokens: { bot: [`UBOT${TEAM}`] } }, T))).status).toBe(200);
    expect(rows()).toEqual([`${OTHER_TEAM}/U_A9`]);
  });

  for (const order of [["app_uninstalled", "tokens_revoked"], ["tokens_revoked", "app_uninstalled"]] as const) {
    test(`${order.join(" then ")}, each delivered twice, ends with no rows and answers 200 every time`, async () => {
      const event = (type: string) =>
        workspaceEvent(TEAM, type === "app_uninstalled" ? { type: "app_uninstalled" } : { type: "tokens_revoked", tokens: { oauth: [], bot: [`UBOT${TEAM}`] } }, T);
      for (const type of [...order, ...order]) expect((await postEvent(event(type))).status).toBe(200);
      expect(rows()).toEqual([`${OTHER_TEAM}/U_A9`]);
    });
  }

  test("an install after the event's second survives a delayed event; one in the same second is deleted", async () => {
    db.sqlite.query("UPDATE slack_connections SET installed_at=? WHERE slack_user_id='U_A1'").run((T + 1) * 1000);
    db.sqlite.query("UPDATE slack_connections SET installed_at=? WHERE slack_user_id='U_B1'").run((T + 1) * 1000 - 1);
    await postEvent(workspaceEvent(TEAM, { type: "app_uninstalled" }, T));
    expect(rows()).toEqual([`${TEAM}/U_A1`, `${OTHER_TEAM}/U_A9`]);
  });

  test("an unsigned event deletes nothing", async () => {
    const res = await call("/api/slack/events", { rawBody: JSON.stringify(workspaceEvent(TEAM, { type: "app_uninstalled" }, T)), origin: null });
    expect(res.status).toBe(401);
    expect(rows()).toHaveLength(3);
  });
});

describe("DELETE /api/slack/connections/:team/:user", () => {
  const INSTALLED = 1_700_000_000_000;

  test("another user's connection answers already-disconnected, as one that doesn't exist does: nothing deleted or uninstalled", async () => {
    await link(TEAM, "U_B1", B, INSTALLED);
    const foreign = await disconnect(A, TEAM, "U_B1", { installedAt: INSTALLED });
    const missing = await disconnect(A, TEAM, "U_NOBODY", { installedAt: INSTALLED });
    expect([foreign.status, (await foreign.json()) as unknown]).toEqual([200, { status: "already-disconnected" }]);
    expect([missing.status, (await missing.json()) as unknown]).toEqual([200, { status: "already-disconnected" }]);
    expect(rows()).toEqual([`${TEAM}/U_B1`]);
    expect(uninstalls()).toEqual([]);
  });

  test("signed out it answers 401 and nothing changes", async () => {
    await link(TEAM, "U_A1", A, INSTALLED);
    expect((await call(`/api/slack/connections/${TEAM}/U_A1`, { method: "DELETE", body: { installedAt: INSTALLED } })).status).toBe(401);
    expect(rows()).toEqual([`${TEAM}/U_A1`]);
    expect(uninstalls()).toEqual([]);
  });

  test("it names the installation it means: installedAt must be the number the connection list showed", async () => {
    await link(TEAM, "U_A1", A, INSTALLED);
    for (const body of [{}, { installedAt: String(INSTALLED) }, { installedAt: 1.5 }, { installedAt: -1 }]) {
      const res = await disconnect(A, TEAM, "U_A1", body);
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
    }
    const listed = (await (await call("/api/slack/connections", { cookie: A.cookie })).json()) as { connections: { installedAt: number }[] };
    expect(listed.connections[0]!.installedAt).toBe(INSTALLED);
    expect(rows()).toEqual([`${TEAM}/U_A1`]);
  });

  test("a connection that is not the workspace's last is deleted without uninstalling the app", async () => {
    await link(TEAM, "U_A1", A, INSTALLED);
    await link(TEAM, "U_B1", B, INSTALLED + 5);
    const res = await disconnect(A, TEAM, "U_A1", { installedAt: INSTALLED });
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toEqual({ status: "disconnected" });
    expect(rows()).toEqual([`${TEAM}/U_B1`]);
    expect(uninstalls()).toEqual([]);
  });

  test("the workspace's last connection uninstalls the app once, with its own bot token, then is deleted", async () => {
    await link(TEAM, "U_A1", A, INSTALLED);
    await link(OTHER_TEAM, "U_A9", A, INSTALLED);
    let rowsDuringUninstall: string[] = [];
    slackOverride = (method) => void (method === "apps.uninstall" && (rowsDuringUninstall = rows()));
    const res = await disconnect(A, TEAM, "U_A1", { installedAt: INSTALLED });
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toEqual({ status: "disconnected" });
    expect(uninstalls()).toHaveLength(1);
    expect(uninstalls()[0]!.token).toBe(`Bearer xoxb-fake-${TEAM}`);
    expect(Object.fromEntries(uninstalls()[0]!.params)).toEqual({ client_id: FAKE_SLACK_ENV.SLACK_CLIENT_ID, client_secret: FAKE_SLACK_ENV.SLACK_CLIENT_SECRET });
    expect(rowsDuringUninstall).toContain(`${TEAM}/U_A1`);
    expect(rows()).toEqual([`${OTHER_TEAM}/U_A9`]);
  });

  test("a stale installedAt (re-installed since) or a connection already gone answers already-disconnected and uninstalls nothing", async () => {
    await link(TEAM, "U_A1", A, INSTALLED + 1000);
    const stale = await disconnect(A, TEAM, "U_A1", { installedAt: INSTALLED });
    expect(stale.status).toBe(200);
    expect((await stale.json()) as unknown).toEqual({ status: "already-disconnected" });
    expect(rows()).toEqual([`${TEAM}/U_A1`]);

    expect((await disconnect(A, TEAM, "U_A1", { installedAt: INSTALLED + 1000 })).status).toBe(200);
    const again = await disconnect(A, TEAM, "U_A1", { installedAt: INSTALLED + 1000 });
    expect(again.status).toBe(200);
    expect((await again.json()) as unknown).toEqual({ status: "already-disconnected" });
    expect(uninstalls()).toHaveLength(1);
  });

  test("a re-install that lands while the app is being uninstalled is kept", async () => {
    await link(TEAM, "U_A1", A, INSTALLED);
    slackOverride = (method) => void (method === "apps.uninstall" && db.sqlite.query("UPDATE slack_connections SET installed_at=? WHERE slack_user_id='U_A1'").run(INSTALLED + 9));
    expect((await disconnect(A, TEAM, "U_A1", { installedAt: INSTALLED })).status).toBe(200);
    expect(rows()).toEqual([`${TEAM}/U_A1`]);
  });

  test("two users disconnecting a workspace's last two connections at the same moment uninstall the app exactly once", async () => {
    await link(TEAM, "U_A1", A, INSTALLED);
    await link(TEAM, "U_B1", B, INSTALLED + 1);
    // Both requests reach their conditional DELETE before either runs it.
    const arrived: (() => void)[] = [];
    onSql = async (sql) => {
      if (!/^\s*DELETE FROM slack_connections/i.test(sql) || !/count\(\*\)/i.test(sql)) return;
      await new Promise<void>((resolve) => {
        arrived.push(resolve);
        if (arrived.length === 2) {
          onSql = undefined;
          for (const go of arrived) go();
        }
      });
    };
    const [a, b] = await Promise.all([disconnect(A, TEAM, "U_A1", { installedAt: INSTALLED }), disconnect(B, TEAM, "U_B1", { installedAt: INSTALLED + 1 })]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(arrived).toHaveLength(2);
    expect(uninstalls()).toHaveLength(1);
    expect(rows()).toEqual([]);
  });

  for (const error of ["invalid_auth", "token_revoked", "account_inactive"]) {
    test(`Slack answering ${error} (the app is already gone) still deletes the last connection`, async () => {
      await link(TEAM, "U_A1", A, INSTALLED);
      slackOverride = (method) => (method === "apps.uninstall" ? Response.json({ ok: false, error }) : undefined);
      const res = await disconnect(A, TEAM, "U_A1", { installedAt: INSTALLED });
      expect(res.status).toBe(200);
      expect(rows()).toEqual([]);
    });
  }

  test("any other Slack failure keeps the last connection and answers an error the user can retry", async () => {
    await link(TEAM, "U_A1", A, INSTALLED);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      slackOverride = (method) => (method === "apps.uninstall" ? Response.json({ ok: false, error: "ratelimited" }, { status: 429, headers: { "retry-after": "30" } }) : undefined);
      const limited = await disconnect(A, TEAM, "U_A1", { installedAt: INSTALLED });
      expect(limited.status).toBe(502);
      expect(await limited.json()).toMatchObject({ code: "slack-unavailable" });
      expect(rows()).toEqual([`${TEAM}/U_A1`]);
      expect(warn.mock.calls.flat().join(" ")).toContain("ratelimited");
      expect(warn.mock.calls.flat().join(" ")).not.toContain("xoxb");

      slackOverride = undefined;
      expect((await disconnect(A, TEAM, "U_A1", { installedAt: INSTALLED })).status).toBe(200);
      expect(rows()).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  test("a last connection whose token can't be decrypted answers 409 slack-reconnect and stays; a shared one is deleted", async () => {
    await link(TEAM, "U_A1", A, INSTALLED);
    const foreign = await symmetricEncrypt({ key: "another-secret-0123456789abcdefghijklmnopqrstuvwxyz", data: `xoxb-fake-${TEAM}` });
    db.sqlite.query("UPDATE slack_connections SET bot_token=?").run(foreign);
    const res = await disconnect(A, TEAM, "U_A1", { installedAt: INSTALLED });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "slack-reconnect" });
    expect(rows()).toEqual([`${TEAM}/U_A1`]);

    await link(TEAM, "U_B1", B, INSTALLED);
    expect((await disconnect(A, TEAM, "U_A1", { installedAt: INSTALLED })).status).toBe(200);
    expect(rows()).toEqual([`${TEAM}/U_B1`]);
    expect(uninstalls()).toEqual([]);
  });

  test("without the Slack configuration it answers 404", async () => {
    await link(TEAM, "U_A1", A, INSTALLED);
    const bare = client({ ...env, SLACK_CLIENT_ID: undefined } as unknown as Env);
    expect((await bare(`/api/slack/connections/${TEAM}/U_A1`, { method: "DELETE", cookie: A.cookie, body: { installedAt: INSTALLED } })).status).toBe(404);
    expect(rows()).toEqual([`${TEAM}/U_A1`]);
  });
});

describe("the QA fake's apps.uninstall", () => {
  test("a REVOKED team is already gone (deleted), a RATELIMITED one keeps its connection", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await link("T0REVOKED", "U_A1", A, 1);
      await link("T0RATELIMITED", "U_A1", A, 1);
      expect((await disconnect(A, "T0REVOKED", "U_A1", { installedAt: 1 })).status).toBe(200);
      expect((await disconnect(A, "T0RATELIMITED", "U_A1", { installedAt: 1 })).status).toBe(502);
      expect(rows()).toEqual(["T0RATELIMITED/U_A1"]);
    } finally {
      warn.mockRestore();
    }
  });
});
