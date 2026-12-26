// FAC-177: running the service happens in a web of its own (docs/operations-web.md). The app has no way in, and the
// operations web opens only for a token Cloudflare Access signed for an operator on the server's own list.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { generateKeyPair } from "jose";
import { accessKeys } from "../worker/ops/access";
import { TestD1 } from "./support/d1";
import { TEST_ORIGIN, client, makeEnv } from "./support/env";
import { testApiKey, testSession } from "./support/auth.test-instance";
import { APP_PAGE, JWKS, OPERATOR, OPS_ORIGIN, OPS_VARS, TEAM, accessToken, opsClient, useTestKeys } from "./support/ops";
import { takesFeedback } from "../worker/ops/config";

const USAGE = "/api/ops/usage?from=2026-12-01&to=2026-12-01";
let db: TestD1;
let person: { userId: string; cookie: string };
/** The server with these variables over the operations web's, on the same database and sessions. */
const server = (over: Record<string, unknown> = {}) => makeEnv(db, { ...OPS_VARS, ...over }).env;
let quiet: ReturnType<typeof spyOn>[];

beforeEach(async () => {
  quiet = (["warn", "error"] as const).map((m) => spyOn(console, m).mockImplementation(() => {}));
  db = await TestD1.migrated();
  // Even the operator's own address is a plain account in the app.
  person = await testSession(server(), OPERATOR);
});
afterEach(() => { for (const s of quiet) s.mockRestore(); });

const ROUTES: [string, Parameters<ReturnType<typeof client>>[1]][] = [
  ["/session", {}],
  ["/usage?from=2026-12-01&to=2026-12-01", {}],
  ["/feedback", {}],
  ["/feedback/00000000-0000-4000-8000-000000000000", { method: "PATCH", body: { status: "closed" } }],
  ["/feedback/00000000-0000-4000-8000-000000000000/issue", { body: { title: "T", body: "B", consent: true } }],
  ["/alerts", {}],
  ["/alerts/stream", {}],
  ["/alerts/resolve", { body: { id: "x", episode: 1 } }],
];

describe("the app", () => {
  test("answers every operations address, old and new, like one that does not exist, whoever asks", async () => {
    // ADMIN_EMAILS opened /admin in the app before there was an operations web: a server that still has it opens nothing.
    const call = client(server({ ADMIN_EMAILS: OPERATOR })), token = await accessToken();
    const { key } = await testApiKey(server(), person.userId);
    const asked: Parameters<typeof call>[1][] = [
      { cookie: person.cookie },
      { cookie: person.cookie, headers: { "cf-access-jwt-assertion": token } },
      { headers: { "cf-access-jwt-assertion": token } },
      { headers: { authorization: `Bearer ${key}` } },
      {},
    ];
    for (const base of ["/api/ops", "/api/admin", "/api/v1/ops"])
      for (const [path, init] of ROUTES)
        for (const who of asked) {
          const own = { ...init, ...who }, missing = `${base.startsWith("/api/v1") ? "/api/v1" : "/api"}/no-such-route`;
          const [real, none] = [await call(base + path, own), await call(missing, own)];
          expect([base + path, real.status, await real.text()]).toEqual([base + path, none.status, await none.text()]);
          expect([401, 404]).toContain(real.status);
        }
  });

  test("says nothing about operators in a person's settings", async () => {
    const settings = await client(server({ ADMIN_EMAILS: OPERATOR }))("/api/settings", { cookie: person.cookie });
    expect((await settings.json()) as unknown).toEqual({});
  });

  test.each(["/api/usage", "/api/usage/costs"])("no longer has %s, which carried costs", async (path) => {
    expect((await client(server())(path, { cookie: person.cookie })).status).toBe(404);
  });
});

describe("who opens the operations web", () => {
  const status = async (init: Parameters<ReturnType<typeof opsClient>>[1], over = {}) => {
    const ops = opsClient(server(over));
    const [page, api] = [await ops("/feedback", init), await ops(USAGE, init)];
    expect(page.status).toBe(api.status);
    if (page.status !== 200) expect(await page.text()).not.toContain(APP_PAGE);
    return api.status;
  };

  test("somebody who is refused can read why and leave to sign in as somebody else", async () => {
    const page = await opsClient(server())("/feedback", { token: await accessToken({ email: "guest@example.test" }) });
    expect([page.status, page.headers.get("content-type"), page.headers.get("cache-control")]).toEqual([403, "text/html; charset=utf-8", "private, no-cache"]);
    const text = await page.text();
    expect(text).toContain("This account is not an operator of this Linklog server.");
    expect(text).toContain('href="/cdn-cgi/access/logout"');
    expect(text).not.toContain("guest@example.test");
  });

  test("an operator whose Access token is good", async () => {
    expect(await status({})).toBe(200);
    expect((await (await opsClient(server())("/api/ops/session")).json()) as unknown).toEqual({ operator: OPERATOR, publicRepo: null });
  });

  test("the list ignores case and spaces, and may name several", async () => {
    expect(await status({}, { OPERATOR_EMAILS: ` other@example.test , ${OPERATOR.toUpperCase()}\n` })).toBe(200);
    expect(await status({ token: await accessToken({ email: "Operator@Example.test" }) })).toBe(200);
  });

  test("nobody without a token: neither a Linklog session nor headers that only name an operator", async () => {
    expect(await status({ token: null })).toBe(401);
    expect(await status({ token: null, headers: { cookie: person.cookie } })).toBe(401);
    expect(await status({ token: null, headers: { "cf-access-authenticated-user-email": OPERATOR, "x-forwarded-user": OPERATOR } })).toBe(401);
    expect(await status({ token: null, headers: { cookie: `CF_Authorization=${await accessToken()}` } })).toBe(401);
  });

  test("not a token of another application, of another team, expired, altered or signed by someone else", async () => {
    const { privateKey: other } = await generateKeyPair("RS256");
    const [head, , signature] = (await accessToken({ email: "someone@example.test" })).split(".");
    const [, payload] = (await accessToken()).split(".");
    const none = `${btoa(JSON.stringify({ alg: "none" })).replace(/=+$/, "")}.${payload}.`;
    for (const token of [
      await accessToken({ aud: "b".repeat(64) }),
      await accessToken({ iss: "https://elsewhere.cloudflareaccess.com" }),
      await accessToken({ expiresIn: -60 }),
      await accessToken({ key: other }),
      `${head}.${payload}.${signature}`,
      none,
      "nonsense",
      "",
    ])
      expect(await status({ token })).toBe(401);
  });

  test("not a signed token without a person's address, as a service token's", async () => {
    for (const email of [null, "", 3, [OPERATOR]]) expect(await status({ token: await accessToken({ email }) })).toBe(401);
  });

  test("not somebody Access let in who is not on this server's list", async () => {
    expect(await status({ token: await accessToken({ email: "guest@example.test" }) })).toBe(403);
    expect(await status({ token: await accessToken({ email: `super-${OPERATOR}` }) })).toBe(403);
    expect(await status({}, { OPERATOR_EMAILS: "someone@example.test" })).toBe(403);
  });

  test.each(["OPS_URL", "OPS_ACCESS_TEAM_DOMAIN", "OPS_ACCESS_AUD", "OPERATOR_EMAILS"])("nobody at all without %s", async (name) => {
    for (const value of [undefined, "", " , "]) expect(await status({}, { [name]: value })).toBe(503);
  });

  test.each([
    ["the app's own address", { OPS_URL: TEST_ORIGIN }],
    ["an address without HTTPS", { OPS_URL: "http://ops.linklog.test" }],
    ["more than an origin", { OPS_URL: `${OPS_ORIGIN}/panel` }],
    ["operators separated by something else", { OPERATOR_EMAILS: `${OPERATOR};b@example.test` }],
    ["operators separated by spaces", { OPERATOR_EMAILS: `${OPERATOR} b@example.test` }],
    ["operators in quotes", { OPERATOR_EMAILS: `"${OPERATOR}"` }],
    ["an operator that is not an address", { OPERATOR_EMAILS: `${OPERATOR}, everyone` }],
    ["an issuer that is not Access", { OPS_ACCESS_TEAM_DOMAIN: "https://evil.example" }],
    ["an issuer that only looks like Access", { OPS_ACCESS_TEAM_DOMAIN: "https://cloudflareaccess.com.evil.example" }],
    ["an issuer without HTTPS", { OPS_ACCESS_TEAM_DOMAIN: TEAM.replace("https", "http") }],
  ])("nobody when it is configured with %s", async (_, over) => {
    expect(await status({}, over)).toBe(503);
  });

  test("a deployed server never trusts a local issuer", async () => {
    const local = { OPS_URL: "http://127.0.0.1:3001", OPS_ACCESS_TEAM_DOMAIN: "http://127.0.0.1:3001" };
    const deployed = { APP_ENV: "production", BETTER_AUTH_URL: "https://linklog.test", BETTER_AUTH_SECRET: "x9".repeat(20), EMAIL_FROM: "a@linklog.test" };
    expect(await status({ token: null }, local)).toBe(401);
    expect(await status({ token: null }, { ...deployed, ...local })).toBe(503);
    expect(await status({}, deployed)).toBe(200);
  });

  test("the refusals name what is wrong without echoing a value", async () => {
    const answer = await opsClient(server({ OPERATOR_EMAILS: "" }))(USAGE);
    const text = await answer.text();
    expect(text).toContain("not configured");
    for (const value of [TEAM, OPERATOR, OPS_VARS.OPS_ACCESS_AUD]) expect([text, ...quiet.flatMap((s) => s.mock.calls.flat())].join()).not.toContain(value);
  });
});

test.each([{ ADMIN_EMAILS: OPERATOR }, { ALERT_EMAIL: "1" }, { FEEDBACK_INBOX: "1" }])("a server that expected somebody to run it says in its logs that nobody can: %j", (set) => {
  const lines = (over: object) => {
    for (const s of quiet) s.mockClear();
    // A server that never asked for any of it says nothing, and forgets what the last one said.
    takesFeedback({ ...server(), OPS_URL: undefined, OPS_ACCESS_TEAM_DOMAIN: undefined, OPS_ACCESS_AUD: undefined, OPERATOR_EMAILS: undefined, FEEDBACK_INBOX: undefined, ...over } as Env);
    return quiet.flatMap((s) => s.mock.calls.flat()).filter((l) => String(l).includes("ops_config_error"));
  };
  expect(lines({})).toEqual([]);
  expect(lines(set)).toHaveLength(1);
  expect(lines(set)).toHaveLength(0);
  expect(lines({})).toEqual([]);
});

describe("the team's keys", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    useTestKeys();
  });
  const answering = (answer: () => Response) => {
    const asked: string[] = [];
    accessKeys.clear();
    globalThis.fetch = (async (url: unknown) => (asked.push(String(url)), answer())) as unknown as typeof fetch;
    return asked;
  };

  test("are read from the team's own address, once for many requests", async () => {
    const asked = answering(() => Response.json(JWKS));
    const ops = opsClient(server());
    for (let i = 0; i < 3; i++) expect((await ops(USAGE)).status).toBe(200);
    expect(asked).toEqual([`${TEAM}/cdn-cgi/access/certs`]);
  });

  test("that can't be read let nobody in, and it is a fault to look at, not a bad token", async () => {
    answering(() => new Response("down", { status: 500 }));
    expect((await opsClient(server())(USAGE)).status).toBe(503);
    expect(db.sqlite.query("SELECT kind,subject FROM alerts").all()).toEqual([{ kind: "background", subject: "ops/access_keys" }]);
  });
});

describe("the operations API", () => {
  test("takes writes only from its own page", async () => {
    const ops = opsClient(server()), body = { id: "x", episode: 1 };
    for (const origin of [null, TEST_ORIGIN, "https://elsewhere.example"]) expect((await ops("/api/ops/alerts/resolve", { body, origin })).status).toBe(403);
    expect((await ops("/api/ops/alerts/resolve", { body, headers: { "sec-fetch-site": "same-site" } })).status).toBe(403);
    expect((await ops("/api/ops/alerts/resolve", { rawBody: "id=x", headers: { "content-type": "text/plain" } })).status).toBe(415);
    expect((await ops("/api/ops/alerts/resolve", { body })).status).toBe(404);
  });

  test("bounds what it reads, and answers a broken body with a 400", async () => {
    const ops = opsClient(server());
    expect((await ops("/api/ops/alerts/resolve", { rawBody: "{" })).status).toBe(400);
    expect((await ops("/api/ops/alerts/resolve", { rawBody: JSON.stringify({ id: "x".repeat(2_200_000) }) })).status).toBe(413);
  });

  test("has nothing of the app: no library, account or sign-in", async () => {
    const ops = opsClient(server());
    for (const path of ["/api/library", "/api/links", "/api/account", "/api/settings", "/api/feedback", "/api/auth/get-session", "/api/v1/links", "/api/admin/usage", "/api/ops", "/api/ops/nothing"])
      expect([path, (await ops(path, { headers: { cookie: person.cookie } })).status]).toEqual([path, 404]);
  });

  test("answers are never cached, and neither they nor the page can be framed or load anything foreign", async () => {
    const ops = opsClient(server());
    const [api, page] = [await ops(USAGE), await ops("/alerts")];
    expect(api.headers.get("cache-control")).toBe("no-store");
    for (const res of [api, page]) {
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    }
    expect(page.headers.get("content-security-policy")).toContain("connect-src 'self';");
    expect(page.headers.get("cache-control")).toContain("private");
    expect(page.headers.get("x-robots-tag")).toBe("noindex");
  });
});
