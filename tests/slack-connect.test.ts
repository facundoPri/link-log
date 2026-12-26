// FAC-321 (slice 321a): adding Linklog to Slack creates a Slack connection, and its owner lists and picks channels.
// The real Worker runs on the migrated schema with slack.com answered by the QA fake (qa/video/fake-slack.ts).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { symmetricEncrypt } from "better-auth/crypto";
import { FAKE_SLACK_ENV, fakeSlack, fakeSlackCode } from "../qa/video/fake-slack";
import { TestD1 } from "./support/d1";
import { TEST_ORIGIN, client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";
import { stayInsideWindows } from "./support/quota";

type User = { userId: string; cookie: string };
type Row = { team_id: string; slack_user_id: string; user_id: string; team_name: string; bot_token: string; bot_user_id: string; channels: string; installed_at: number; created_at: string };
let db: TestD1, env: Env, call: ReturnType<typeof client>;
let A: User, B: User;

const realFetch = globalThis.fetch;
/** Every request the Worker sent to slack.com, and an optional override answering some of them. */
let slackCalls: { method: string; params: URLSearchParams }[] = [];
let slackOverride: ((method: string, params: URLSearchParams) => Response | Promise<Response> | undefined) | undefined;

stayInsideWindows(3600);
beforeEach(async () => {
  db = await TestD1.migrated();
  ({ env } = makeEnv(db, FAKE_SLACK_ENV));
  call = client(env);
  A = await testSession(env, "a@example.test");
  B = await testSession(env, "b@example.test");
  slackCalls = [];
  slackOverride = undefined;
  const used = new Set<string>();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    if (url.hostname !== "slack.com") return realFetch(input as RequestInfo, init);
    const method = url.pathname.replace(/^\/api\//, "");
    const params = request.method === "POST" ? new URLSearchParams(await request.clone().text()) : url.searchParams;
    slackCalls.push({ method, params });
    const override = await slackOverride?.(method, params);
    if (override) return override;
    return fakeSlack(request, { clientId: FAKE_SLACK_ENV.SLACK_CLIENT_ID, clientSecret: FAKE_SLACK_ENV.SLACK_CLIENT_SECRET, firstUse: async (code) => !used.has(code) && !!used.add(code) });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const STATE_COOKIE = "linklog_slack_state";
const rows = () => db.sqlite.query("SELECT * FROM slack_connections ORDER BY team_id, slack_user_id").all() as Row[];
const setCookies = (res: Response) => res.headers.getSetCookie();
const stateCookieOf = (res: Response) => setCookies(res).find((c) => c.startsWith(`${STATE_COOKIE}=`))!;

/** Starts an install as `who`: the authorize URL and the state cookie Slack's redirect will carry back. */
async function install(who: User) {
  const res = await call("/api/slack/install", { cookie: who.cookie });
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location")!);
  const cookie = stateCookieOf(res).split(";")[0]!;
  return { res, location, state: location.searchParams.get("state")!, cookie };
}
/** Slack's redirect back to the callback, as the browser sends it. */
const callback = (who: User | null, query: Record<string, string>, stateCookie?: string) =>
  call(`/api/slack/callback?${new URLSearchParams(query)}`, { cookie: [who?.cookie, stateCookie].filter(Boolean).join("; ") || undefined });
/** A whole install: `who` adds Linklog to Slack and authorizes as `slackUser` in `team`. */
async function connect(who: User, team: string, teamName: string, slackUser: string) {
  const { state, cookie } = await install(who);
  return callback(who, { code: fakeSlackCode(team, teamName, slackUser), state }, cookie);
}
const result = (res: Response) => {
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get("location")!, TEST_ORIGIN);
  expect(location.pathname).toBe("/settings/slack");
  return location.searchParams.get("slack");
};
const clearsStateCookie = (res: Response) => {
  const cleared = stateCookieOf(res);
  expect(cleared).toMatch(/^linklog_slack_state=;/);
  expect(cleared).toMatch(/Max-Age=0/i);
  expect(cleared).toMatch(/Path=\/api\/slack/i);
};

describe("GET /api/slack/install", () => {
  test("signed out, it answers 401 and sets no cookie", async () => {
    const res = await call("/api/slack/install");
    expect(res.status).toBe(401);
    expect(setCookies(res).some((c) => c.startsWith(STATE_COOKIE))).toBe(false);
  });

  test("signed in, it redirects to Slack's authorize page with the four bot scopes and a nonce state bound to a signed cookie", async () => {
    const { res, location, state } = await install(A);
    expect(location.origin + location.pathname).toBe("https://slack.com/oauth/v2/authorize");
    expect(location.searchParams.get("client_id")).toBe(FAKE_SLACK_ENV.SLACK_CLIENT_ID);
    expect(location.searchParams.get("scope")!.split(",").sort()).toEqual(["channels:history", "channels:read", "groups:history", "groups:read"]);
    expect(location.searchParams.has("user_scope")).toBe(false);
    expect(location.searchParams.get("redirect_uri")).toBe(`${TEST_ORIGIN}/api/slack/callback`);
    expect(state).toMatch(/^[A-Za-z0-9-]{20,}$/);

    const cookie = stateCookieOf(res);
    const value = decodeURIComponent(cookie.split(";")[0]!.slice(STATE_COOKIE.length + 1));
    // `<userId>.<nonce>.<signature>`: the user and the nonce, signed with the app secret.
    expect(value.startsWith(`${A.userId}.${state}.`)).toBe(true);
    expect(value.length).toBeGreaterThan(`${A.userId}.${state}.`.length + 20);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\/api\/slack(;|$)/i);
    expect(cookie).toMatch(/Max-Age=600/i);
  });

  test("each install gets its own nonce", async () => {
    const one = await install(A);
    const two = await install(A);
    expect(one.state).not.toBe(two.state);
  });

  test("installs are rate-limited per user: the 21st in an hour answers 429, and another user is unaffected", async () => {
    for (let i = 0; i < 20; i++) expect((await call("/api/slack/install", { cookie: A.cookie })).status).toBe(302);
    const limited = await call("/api/slack/install", { cookie: A.cookie });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toMatch(/^\d+$/);
    expect((await call("/api/slack/install", { cookie: B.cookie })).status).toBe(302);
  });
});

describe("without the Slack configuration", () => {
  test("the Slack routes answer 404 and the rest of the API keeps working", async () => {
    for (const partial of [{}, { SLACK_CLIENT_ID: "id" }, { SLACK_CLIENT_ID: "id", SLACK_CLIENT_SECRET: "secret" }]) {
      const bare = client(makeEnv(db, partial).env);
      for (const path of ["/api/slack/install", "/api/slack/callback?code=x&state=y", "/api/slack/connections", "/api/slack/connections/T1/U1/channels"])
        expect({ path, status: (await bare(path, { cookie: A.cookie })).status }).toEqual({ path, status: 404 });
      expect((await bare("/api/slack/connections/T1/U1/channels", { cookie: A.cookie, method: "PUT", body: { channels: [] } })).status).toBe(404);
      expect((await bare("/api/library", { cookie: A.cookie })).status).toBe(200);
    }
  });
});

describe("GET /api/slack/callback", () => {
  test("a valid callback creates the Slack connection with a sealed bot token and sends the user to Settings", async () => {
    const before = Date.now();
    const res = await connect(A, "T0ACME", "Acme", "U_A1");
    expect(result(res)).toBe("connected");
    clearsStateCookie(res);
    const [row, ...others] = rows();
    expect(others).toEqual([]);
    expect(row).toMatchObject({ team_id: "T0ACME", slack_user_id: "U_A1", user_id: A.userId, team_name: "Acme", bot_user_id: "UBOTT0ACME", channels: "[]" });
    expect(row!.bot_token).not.toContain("xoxb-");
    expect(row!.bot_token).not.toContain("fake-T0ACME");
    expect(row!.installed_at).toBeGreaterThanOrEqual(before);
    expect(row!.installed_at).toBeLessThanOrEqual(Date.now());
    const exchange = slackCalls.find((c) => c.method === "oauth.v2.access")!;
    expect(exchange.params.get("redirect_uri")).toBe(`${TEST_ORIGIN}/api/slack/callback`);
  });

  test("the connection is listed for its owner only, without the token", async () => {
    await connect(A, "T0ACME", "Acme", "U_A1");
    const mine = (await (await call("/api/slack/connections", { cookie: A.cookie })).json()) as { connections: Record<string, unknown>[] };
    expect(mine.connections).toEqual([{ teamId: "T0ACME", teamName: "Acme", slackUserId: "U_A1", channels: [], installedAt: rows()[0]!.installed_at }]);
    expect(JSON.stringify(mine)).not.toContain("xoxb");
    const theirs = (await (await call("/api/slack/connections", { cookie: B.cookie })).json()) as { connections: unknown[] };
    expect(theirs.connections).toEqual([]);
  });

  test("a forged or foreign state, a missing or tampered cookie and another session user are refused with ?slack=invalid and no row", async () => {
    const code = () => fakeSlackCode("T0ACME", "Acme", "U_A1");
    const a = await install(A);
    const other = await install(A);
    const [name, value] = [a.cookie.slice(0, a.cookie.indexOf("=")), decodeURIComponent(a.cookie.slice(a.cookie.indexOf("=") + 1))];
    const tampered = `${name}=${encodeURIComponent(value.replace(A.userId, B.userId))}`;
    const cases: [string, Response][] = [
      ["forged state", await callback(A, { code: code(), state: "forged" }, a.cookie)],
      ["foreign state", await callback(A, { code: code(), state: other.state }, a.cookie)],
      ["no state", await callback(A, { code: code() }, a.cookie)],
      ["no cookie", await callback(A, { code: code(), state: a.state })],
      ["tampered cookie", await callback(A, { code: code(), state: a.state }, tampered)],
      ["another session user", await callback(B, { code: code(), state: a.state }, a.cookie)],
    ];
    for (const [what, res] of cases) {
      expect({ what, slack: result(res) }).toEqual({ what, slack: "invalid" });
      clearsStateCookie(res);
    }
    expect(rows()).toEqual([]);
    expect(slackCalls.filter((c) => c.method === "oauth.v2.access")).toEqual([]);
  });

  test("a replayed code, an Enterprise Grid install and a Slack outage give ?slack=failed and no row", async () => {
    const replayed = fakeSlackCode("T0ACME", "Acme", "U_A1");
    const first = await install(A);
    expect(result(await callback(A, { code: replayed, state: first.state }, first.cookie))).toBe("connected");
    db.sqlite.query("DELETE FROM slack_connections").run();

    const again = await install(A);
    const replay = await callback(A, { code: replayed, state: again.state }, again.cookie);
    expect(result(replay)).toBe("failed");
    clearsStateCookie(replay);

    const enterprise = await connect(A, "E0GRID", "Grid", "U_A1");
    expect(result(enterprise)).toBe("failed");
    clearsStateCookie(enterprise);

    slackOverride = () => {
      throw new TypeError("network down");
    };
    const outage = await connect(A, "T0ACME", "Acme", "U_A1");
    expect(result(outage)).toBe("failed");
    clearsStateCookie(outage);
    expect(rows()).toEqual([]);
  });

  test("an install Slack could not complete is an alert; a code used twice, an Enterprise Grid workspace and a cancel are none (FAC-177)", async () => {
    const alerts = () => db.sqlite.query("SELECT kind,subject,cause,count FROM alerts ORDER BY cause").all();
    const { state, cookie } = await install(A);
    await callback(A, { error: "access_denied", state }, cookie);
    await connect(A, "E0GRID", "Grid", "U_A1");
    slackOverride = () => Response.json({ ok: false, error: "code_already_used" });
    await connect(A, "T0ACME", "Acme", "U_A1");
    expect(alerts()).toEqual([]);

    slackOverride = () => Response.json({ ok: false, error: "bad_client_secret" });
    await connect(A, "T0ACME", "Acme", "U_A1");
    slackOverride = () => { throw new TypeError("network down"); };
    await connect(A, "T0ACME", "Acme", "U_A1");
    await connect(A, "T0ACME", "Acme", "U_A1");
    expect(alerts()).toEqual([
      { kind: "background", subject: "slack/install", cause: "slack-refused", count: 1 },
      { kind: "background", subject: "slack/install", cause: "slack-unavailable", count: 2 },
    ]);
    expect(JSON.stringify(db.sqlite.query("SELECT * FROM alerts").all())).not.toMatch(/T0ACME|Acme|U_A1|bad_client_secret|network/);
  });

  test("a user who cancels on Slack's page comes back with ?slack=denied and no row", async () => {
    const { state, cookie } = await install(A);
    const res = await callback(A, { error: "access_denied", state }, cookie);
    expect(result(res)).toBe("denied");
    clearsStateCookie(res);
    expect(rows()).toEqual([]);
  });

  test("an identity already linked to another user gives ?slack=taken and leaves that user's row unchanged", async () => {
    await connect(A, "T0ACME", "Acme", "U_A1");
    db.sqlite.query("UPDATE slack_connections SET channels='[\"C0READ1\"]'").run();
    const before = rows();
    const res = await connect(B, "T0ACME", "Acme Renamed", "U_A1");
    expect(result(res)).toBe("taken");
    clearsStateCookie(res);
    expect(rows()).toEqual(before);
  });

  test("a state cookie is good for one callback only", async () => {
    const { state, cookie } = await install(A);
    expect(result(await callback(A, { code: fakeSlackCode("T0ACME", "Acme", "U_A1"), state }, cookie))).toBe("connected");
    // The browser dropped the cookie (Max-Age=0); a replayed redirect arrives without it.
    expect(result(await callback(A, { code: fakeSlackCode("T0ACME", "Acme", "U_A1"), state }))).toBe("invalid");
  });

  test("the bot token is never logged", async () => {
    const logged: string[] = [];
    const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    for (const level of ["log", "warn", "error", "info"] as const) console[level] = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
    try {
      await connect(A, "T0ACME", "Acme", "U_A1");
      await connect(B, "T0ACME", "Acme", "U_A1");
      await connect(A, "E0GRID", "Grid", "U_A1");
      await call("/api/slack/connections/T0ACME/U_A1/channels", { cookie: A.cookie });
    } finally {
      Object.assign(console, original);
    }
    expect(logged.join("\n")).not.toContain("xoxb-");
    expect(logged.join("\n")).not.toContain("FAKE.");
  });
});

describe("several connections", () => {
  test("two Linklog users in one workspace and one user in two workspaces each get their own row", async () => {
    expect(result(await connect(A, "T0ACME", "Acme", "U_A1"))).toBe("connected");
    expect(result(await connect(B, "T0ACME", "Acme", "U_B1"))).toBe("connected");
    expect(result(await connect(A, "T0BETA", "Beta", "U_A9"))).toBe("connected");
    expect(rows().map((r) => [r.team_id, r.slack_user_id, r.user_id])).toEqual([
      ["T0ACME", "U_A1", A.userId],
      ["T0ACME", "U_B1", B.userId],
      ["T0BETA", "U_A9", A.userId],
    ]);
  });

  test("re-authorizing updates the row in place: new installed_at, team name and token, same channels", async () => {
    await connect(A, "T0ACME", "Acme", "U_A1");
    db.sqlite.query("UPDATE slack_connections SET channels='[\"C0READ1\"]', installed_at=1, bot_token='old'").run();
    const created = rows()[0]!.created_at;
    expect(result(await connect(A, "T0ACME", "Acme Inc", "U_A1"))).toBe("connected");
    const [row, ...others] = rows();
    expect(others).toEqual([]);
    expect(row).toMatchObject({ team_name: "Acme Inc", channels: '["C0READ1"]', created_at: created });
    expect(row!.installed_at).toBeGreaterThan(1);
    expect(row!.bot_token).not.toBe("old");
  });
});

describe("channels", () => {
  const channelsOf = (who: User, team = "T0ACME", user = "U_A1") => call(`/api/slack/connections/${team}/${user}/channels`, { cookie: who.cookie });
  const pick = (who: User, channels: unknown, team = "T0ACME", user = "U_A1") =>
    call(`/api/slack/connections/${team}/${user}/channels`, { cookie: who.cookie, method: "PUT", body: { channels } });

  test("lists the channels the Slack user is in that the bot is in too, across every page of both lists", async () => {
    await connect(A, "T0ACME", "Acme", "U_A1");
    const res = await channelsOf(A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { channels: { id: string; name: string; isPrivate: boolean }[]; selected: string[] };
    expect(body.channels).toEqual([
      { id: "C0LINKS", name: "links", isPrivate: false },
      { id: "C0READ1", name: "read-later", isPrivate: false },
      { id: "G0PRIV1", name: "a-private", isPrivate: true },
    ].sort((a, b) => a.name.localeCompare(b.name)));
    expect(body.selected).toEqual([]);
    // Two channels per fake page: both lists took more than one page, following next_cursor.
    const pages = (method: string) => slackCalls.filter((c) => c.method === method);
    expect(pages("users.conversations").length).toBeGreaterThan(1);
    expect(pages("conversations.list").length).toBeGreaterThan(1);
    expect(pages("users.conversations").every((c) => c.params.get("user") === "U_A1")).toBe(true);
    expect(pages("users.conversations").slice(1).every((c) => c.params.get("cursor"))).toBe(true);
  });

  test("stores only ids from that list, and lists them as selected", async () => {
    await connect(A, "T0ACME", "Acme", "U_A1");
    const ok = await pick(A, ["G0PRIV1", "C0READ1", "C0READ1"]);
    expect(ok.status).toBe(200);
    expect((await ok.json()) as unknown).toEqual({ channels: ["G0PRIV1", "C0READ1"] });
    expect(JSON.parse(rows()[0]!.channels)).toEqual(["G0PRIV1", "C0READ1"]);
    expect(((await (await channelsOf(A)).json()) as { selected: string[] }).selected).toEqual(["G0PRIV1", "C0READ1"]);

    for (const bad of [["C0RANDOM"], ["G0EXECS"], ["G0SOLO"], ["C0READ1", "C0NOPE"], "C0READ1", [1], null]) {
      const res = await pick(A, bad);
      expect({ bad, status: res.status }).toEqual({ bad, status: 400 });
    }
    expect(JSON.parse(rows()[0]!.channels)).toEqual(["G0PRIV1", "C0READ1"]);
    expect((await pick(A, [])).status).toBe(200);
    expect(rows()[0]!.channels).toBe("[]");
  });

  test("a Slack ok:false on any page answers a recoverable 502, never an empty list, and stores nothing", async () => {
    await connect(A, "T0ACME", "Acme", "U_A1");
    await pick(A, ["C0READ1"]);
    for (const [method, onPage] of [["users.conversations", 0], ["users.conversations", 1], ["conversations.list", 1]] as const) {
      let seen = 0;
      slackOverride = (m) => (m === method && seen++ === onPage ? Response.json({ ok: false, error: "ratelimited" }) : undefined);
      const listed = await channelsOf(A);
      expect({ method, onPage, status: listed.status }).toEqual({ method, onPage, status: 502 });
      expect(await listed.json()).toMatchObject({ code: "slack-unavailable" });
      seen = 0;
      const picked = await pick(A, ["G0PRIV1"]);
      expect(picked.status).toBe(502);
    }
    // Slack not answering is a fault for the operators too, by route and without the workspace.
    expect(db.sqlite.query("SELECT subject,cause,count FROM alerts ORDER BY subject").all()).toEqual([
      { subject: "GET /api/slack/connections/:team/:user/channels", cause: "slack-unavailable", count: 3 },
      { subject: "PUT /api/slack/connections/:team/:user/channels", cause: "slack-unavailable", count: 3 },
    ]);
    expect(JSON.parse(rows()[0]!.channels)).toEqual(["C0READ1"]);
  });

  test("a token that can't be decrypted answers 409 slack-reconnect", async () => {
    await connect(A, "T0ACME", "Acme", "U_A1");
    const foreign = await symmetricEncrypt({ key: "another-secret-0123456789abcdefghijklmnopqrstuvwxyz", data: "xoxb-fake-T0ACME" });
    db.sqlite.query("UPDATE slack_connections SET bot_token=?").run(foreign);
    for (const res of [await channelsOf(A), await pick(A, ["C0READ1"])]) {
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "slack-reconnect" });
    }
    expect(slackCalls.filter((c) => c.method !== "oauth.v2.access")).toEqual([]);
  });

  test("only the connection's owner can read or set its channels", async () => {
    await connect(A, "T0ACME", "Acme", "U_A1");
    expect((await channelsOf(B)).status).toBe(404);
    expect((await pick(B, ["C0READ1"])).status).toBe(404);
    expect((await channelsOf(A, "T0ACME", "U_B1")).status).toBe(404);
    expect(rows()[0]!.channels).toBe("[]");
  });
});
