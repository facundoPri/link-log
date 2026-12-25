// Continue with Google (FAC-628) through the Worker entry: router -> Better Auth -> D1. Only Google's token endpoint is
// fake (qa/video/fake-google.ts); the account page is the browser's, so a test answers its redirect.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { FAKE_GOOGLE_ENV, fakeGoogleCode, fakeGoogleToken, type FakeGoogleAccount } from "../qa/video/fake-google";
import { FRESH_SESSION_AGE } from "../worker/auth";
import { TestD1 } from "./support/d1";
import { client, cookieOf, linkFrom, makeEnv, signUpVerified, TEST_ORIGIN, type SentEmail } from "./support/env";

const PASSWORD = "correct horse battery";
const ANA: FakeGoogleAccount = { sub: "1001", email: "ana@example.test" };
const SETTINGS = "/settings/account";

let logs: string[], db: TestD1, env: Env, outbox: SentEmail[], call: ReturnType<typeof client>;
let spies: ReturnType<typeof spyOn>[] = [];
const realFetch = globalThis.fetch;
let tokenCalls = 0;
async function server(overrides: Record<string, unknown> = {}) {
  db = await TestD1.migrated();
  ({ env, outbox } = makeEnv(db, { ...FAKE_GOOGLE_ENV, ...overrides }));
  const raw = client(env);
  let n = 0;
  // Every request from its own address: these tests are not about the per-IP limits.
  call = (path, init = {}) => raw(path, { ip: `198.51.100.${++n}`, ...init });
}
beforeEach(async () => {
  logs = [];
  tokenCalls = 0;
  spies = (["log", "info", "warn", "error"] as const).map((level) => spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(" "))));
  const used = new Set<string>();
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    if (request.url !== "https://oauth2.googleapis.com/token") throw new Error(`unexpected fetch ${request.url}`);
    tokenCalls++;
    return fakeGoogleToken(request, { firstUse: async (code) => !used.has(code) && !!used.add(code) });
  }) as typeof fetch;
  await server();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  spies.forEach((s) => s.mockRestore());
});

const rows = <T = Record<string, unknown>>(sql: string, ...args: string[]) => db.sqlite.query(sql).all(...args) as T[];
const users = () => rows<{ id: string; email: string; emailVerified: number; name: string; image: string | null }>('SELECT id,email,emailVerified,name,image FROM "user" ORDER BY email');
const providersOf = (email: string) => rows<{ providerId: string }>('SELECT a.providerId FROM account a JOIN "user" u ON u.id=a.userId WHERE u.email=? ORDER BY 1', email).map((r) => r.providerId);
const googleOwner = (sub: string) => rows<{ email: string }>(`SELECT u.email FROM account a JOIN "user" u ON u.id=a.userId WHERE a.providerId='google' AND a.accountId=?`, sub).map((r) => r.email);
const sessions = () => rows("SELECT id FROM session").length;
/** Both cookies a browser would send. */
const jar = (...cookies: (string | undefined)[]) => cookies.filter(Boolean).join("; ");
const errorOf = (response: Response) => new URL(response.headers.get("location")!, TEST_ORIGIN).searchParams.get("error");
const pathOf = (response: Response) => new URL(response.headers.get("location")!, TEST_ORIGIN).pathname;
const emailOf = async (cookie: string) => ((await (await call("/api/auth/get-session", { cookie })).json()) as { user: { email: string } } | null)?.user.email;
const ageSessions = (seconds: number) => db.sqlite.query("UPDATE session SET createdAt=?").run(new Date(Date.now() - seconds * 1000).toISOString());

/** Starts at Linklog: what "Continue with Google" or "Connect Google" sends. */
async function start(kind: "sign-in/social" | "link-social", cookie?: string) {
  const back = kind === "link-social" ? { callbackURL: `${SETTINGS}?google=connected`, errorCallbackURL: `${SETTINGS}?via=google` } : { callbackURL: "/", errorCallbackURL: "/?via=google" };
  const response = await call(`/api/auth/${kind}`, { body: { provider: "google", ...back }, cookie });
  if (!response.ok) return { response, url: null, state: "", cookie: "" };
  const { url } = (await response.clone().json()) as { url: string };
  return { response, url: new URL(url), state: new URL(url).searchParams.get("state")!, cookie: cookieOf(response) };
}
/** Google sends the browser back with this. */
const back = (query: Record<string, string>, cookie?: string) => call(`/api/auth/callback/google?${new URLSearchParams(query)}`, { cookie });
async function signIn(account: FakeGoogleAccount, cookie?: string) {
  const s = await start("sign-in/social", cookie);
  return back({ state: s.state, code: fakeGoogleCode(account) }, jar(s.cookie, cookie));
}
async function connect(account: FakeGoogleAccount, cookie: string) {
  const s = await start("link-social", cookie);
  return s.url ? back({ state: s.state, code: fakeGoogleCode(account) }, jar(s.cookie, cookie)) : s.response;
}
const withPassword = (email: string) => signUpVerified(call, outbox, email, PASSWORD);
async function withEmailLink(email: string) {
  await call("/api/auth/sign-in/magic-link", { body: { email, callbackURL: "/" } });
  const link = linkFrom(outbox, email, "Sign in");
  return cookieOf(await call(link.pathname + link.search));
}

describe("without the whole configuration", () => {
  const off = {
    "neither value": { GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined },
    "no client id": { GOOGLE_CLIENT_ID: undefined },
    "no client secret": { GOOGLE_CLIENT_SECRET: undefined },
    "a blank secret": { GOOGLE_CLIENT_SECRET: "  " },
  };
  for (const [name, overrides] of Object.entries(off))
    test(`${name}: every Google route is 404, the page is told so, and email still works`, async () => {
      await server(overrides);
      const cookie = await withPassword("ana@example.test");
      expect((await (await call("/api/sign-in-methods")).json()) as unknown).toEqual({ google: false });
      const body = { provider: "google", callbackURL: "/" };
      expect((await call("/api/auth/sign-in/social", { body })).status).toBe(404);
      expect((await call("/api/auth/link-social", { body, cookie })).status).toBe(404);
      expect((await call("/api/auth/unlink-account", { body: { accountId: "x" }, cookie })).status).toBe(404);
      expect((await call("/api/auth/list-accounts", { cookie })).status).toBe(404);
      expect((await back({ state: "x", code: fakeGoogleCode(ANA) })).status).toBe(404);
      expect((await call("/api/library", { cookie })).status).toBe(200);
      expect(tokenCalls).toBe(0);
    });

  test("turning it off leaves an account made with Google reachable by email link, and on again by Google", async () => {
    await signIn(ANA);
    env.GOOGLE_CLIENT_SECRET = undefined;
    expect(await emailOf(await withEmailLink(ANA.email))).toBe(ANA.email);
    env.GOOGLE_CLIENT_SECRET = FAKE_GOOGLE_ENV.GOOGLE_CLIENT_SECRET;
    expect(await emailOf(cookieOf(await signIn(ANA)))).toBe(ANA.email);
    expect(users()).toHaveLength(1);
  });
});

describe("Continue with Google", () => {
  test("the page is told it is on, without a session", async () => {
    expect((await (await call("/api/sign-in-methods")).json()) as unknown).toEqual({ google: true });
  });

  test("it asks Google only for the address, lets the user pick the account, and comes back to this server", async () => {
    const { url } = await start("sign-in/social");
    expect(url!.origin + url!.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const asked = Object.fromEntries(url!.searchParams);
    expect(asked).toMatchObject({ client_id: FAKE_GOOGLE_ENV.GOOGLE_CLIENT_ID, redirect_uri: `${TEST_ORIGIN}/api/auth/callback/google`, response_type: "code", prompt: "select_account", code_challenge_method: "S256" });
    expect(asked.scope!.split(" ").sort()).toEqual(["email", "openid"]);
    expect(asked.access_type).toBeUndefined();
    expect(asked.include_granted_scopes).toBeUndefined();
    expect(url!.href).not.toContain(FAKE_GOOGLE_ENV.GOOGLE_CLIENT_SECRET);
  });

  test("a new address gets a verified account and an ordinary session, and nothing of Google's but the id is kept", async () => {
    const response = await signIn(ANA);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
    const cookie = cookieOf(response);
    expect((await call("/api/library", { cookie })).status).toBe(200);
    expect(users()).toEqual([{ id: expect.any(String), email: ANA.email, emailVerified: 1, name: "", image: null }]);
    const [account] = rows("SELECT * FROM account");
    expect(account).toMatchObject({ providerId: "google", accountId: ANA.sub, accessToken: null, refreshToken: null, idToken: null, password: null });
    const session = response.headers.getSetCookie().find((c) => c.startsWith("linklog.session_token="))!;
    expect(session).toContain("HttpOnly");
    expect(session).toContain("SameSite=Lax");
    expect(session).toContain(`Max-Age=${60 * 60 * 24 * 7}`);
    expect(outbox).toEqual([]);
  });

  test("coming back signs in to the same account, also after its Google address changed, and keeps no token then either", async () => {
    await signIn(ANA);
    const [ana] = users();
    const again = cookieOf(await signIn({ sub: ANA.sub, email: "ana.new@example.test" }));
    expect(await emailOf(again)).toBe(ANA.email);
    expect(users()).toEqual([ana!]);
    expect(rows("SELECT accessToken,refreshToken,idToken FROM account")).toEqual([{ accessToken: null, refreshToken: null, idToken: null }]);
  });

  test("signing out ends that session only on the server too, and Google can sign in again", async () => {
    const cookie = cookieOf(await signIn(ANA));
    const out = await call("/api/auth/sign-out", { body: {}, cookie });
    expect(out.headers.get("clear-site-data")).toBe('"cache"');
    expect((await call("/api/library", { cookie })).status).toBe(401);
    expect(sessions()).toBe(0);
    expect((await call("/api/library", { cookie: cookieOf(await signIn(ANA)) })).status).toBe(200);
  });

  test("cancelling at Google creates nothing and says so", async () => {
    const s = await start("sign-in/social");
    const response = await back({ state: s.state, error: "access_denied" }, s.cookie);
    expect([pathOf(response), errorOf(response)]).toEqual(["/", "access_denied"]);
    expect([users().length, sessions(), tokenCalls]).toEqual([0, 0, 0]);
  });

  test("an answer from another browser, a made-up one or a repeated one signs nobody in", async () => {
    const s = await start("sign-in/social");
    const query = { state: s.state, code: fakeGoogleCode(ANA) };
    expect(cookieOf(await back(query))).toBe("");
    expect(cookieOf(await back({ ...query, state: "made-up" }, s.cookie))).toBe("");
    expect([users().length, tokenCalls]).toEqual([0, 0]);
    const t = await start("sign-in/social");
    const once = { state: t.state, code: fakeGoogleCode(ANA) };
    expect(cookieOf(await back(once, t.cookie))).toContain("session_token");
    const replay = await back(once, t.cookie);
    expect([cookieOf(replay), pathOf(replay), errorOf(replay)]).toEqual(["", SETTINGS, "state_mismatch"]);
    expect(sessions()).toBe(1);
  });

  test("an ID token posted straight to the server is not a way in", async () => {
    const body = { provider: "google", callbackURL: "/", idToken: { token: "a.b.c" } };
    expect((await call("/api/auth/sign-in/social", { body })).status).toBe(404);
    const cookie = await withPassword("ana@example.test");
    expect((await call("/api/auth/link-social", { body, cookie })).status).toBe(404);
    expect(providersOf("ana@example.test")).toEqual(["credential"]);
  });

  test("other origins can't start it, and it never leaves for another site", async () => {
    const body = { provider: "google", callbackURL: "/" };
    expect((await call("/api/auth/sign-in/social", { body, cookie: "linklog.x=1", origin: "https://evil.example" })).status).toBe(403);
    expect((await call("/api/auth/sign-in/social", { body: { ...body, callbackURL: "https://evil.example" } })).status).toBe(403);
    expect((await call("/api/auth/sign-in/social", { body: { ...body, errorCallbackURL: "https://evil.example" } })).status).toBe(403);
  });
});

describe("an address Google has not verified", () => {
  const unverified = { ...ANA, verified: false };
  test("makes no account, and is answered the same whether or not Linklog knows the address", async () => {
    const unknown = await signIn(unverified);
    expect([errorOf(unknown), users().length]).toEqual(["email_not_found", 0]);
    await withPassword(ANA.email);
    const before = sessions();
    const known = await signIn(unverified);
    expect(known.headers.get("location")).toBe(unknown.headers.get("location")!);
    expect([cookieOf(known).includes("session_token"), sessions(), providersOf(ANA.email)]).toEqual([false, before, ["credential"]]);
  });
  test("can't be connected either", async () => {
    const cookie = await withPassword(ANA.email);
    expect(errorOf(await connect(unverified, cookie))).toBe("unable_to_link_account");
    expect(providersOf(ANA.email)).toEqual(["credential"]);
  });
});

describe("an address that already has an account", () => {
  const cases: [string, () => Promise<unknown>, string[]][] = [
    ["with a password", () => withPassword(ANA.email), ["credential"]],
    ["with email links only", () => withEmailLink(ANA.email), []],
    ["with a password and the address never confirmed", () => call("/api/auth/sign-up/email", { body: { email: ANA.email, password: PASSWORD, name: "a" } }), ["credential"]],
  ];
  for (const [name, make, providers] of cases)
    test(`${name}: Google neither signs in nor connects, however often it is tried`, async () => {
      await make();
      const before = { users: users(), sessions: sessions() };
      for (let i = 0; i < 2; i++) {
        const response = await signIn({ ...ANA, email: "Ana@Example.test" });
        expect([pathOf(response), errorOf(response)]).toEqual(["/", "account_not_linked"]);
        expect(cookieOf(response)).not.toContain("session_token");
      }
      expect({ users: users(), sessions: sessions() }).toEqual(before);
      expect(providersOf(ANA.email)).toEqual(providers);
    });

  test("whoever proves the address by email link can then connect Google, even if someone else signed up with it", async () => {
    await call("/api/auth/sign-up/email", { body: { email: ANA.email, password: "the squatter's password", name: "a" } });
    const cookie = await withEmailLink(ANA.email);
    expect(pathOf(await connect(ANA, cookie))).toBe(SETTINGS);
    expect(providersOf(ANA.email)).toEqual(["google"]);
    expect((await call("/api/auth/sign-in/email", { body: { email: ANA.email, password: "the squatter's password" } })).status).toBe(401);
  });
});

describe("Connect Google in Settings", () => {
  test("after signing in the current way: both ways then open the same account", async () => {
    const cookie = await withPassword(ANA.email);
    const response = await connect(ANA, cookie);
    expect(response.headers.get("location")).toBe(`${SETTINGS}?google=connected`);
    expect(providersOf(ANA.email)).toEqual(["credential", "google"]);
    expect(rows("SELECT accessToken,refreshToken,idToken FROM account WHERE providerId='google'")).toEqual([{ accessToken: null, refreshToken: null, idToken: null }]);
    expect(await emailOf(cookieOf(await signIn(ANA)))).toBe(ANA.email);
    expect((await call("/api/auth/sign-in/email", { body: { email: ANA.email, password: PASSWORD } })).status).toBe(200);
    expect(users()).toHaveLength(1);
  });

  test("connecting again keeps one row and still no token", async () => {
    const cookie = await withPassword(ANA.email);
    await connect(ANA, cookie);
    await connect(ANA, cookie);
    expect(rows("SELECT accountId,accessToken,refreshToken,idToken FROM account WHERE providerId='google'")).toEqual([{ accountId: ANA.sub, accessToken: null, refreshToken: null, idToken: null }]);
  });

  test("an old session must sign in the current way first: password or email link", async () => {
    const old = await withPassword(ANA.email);
    ageSessions(FRESH_SESSION_AGE + 5);
    const refused = await start("link-social", old);
    expect([refused.response.status, ((await refused.response.json()) as { code: string }).code]).toEqual([403, "SESSION_NOT_FRESH"]);
    // Using Linklog extends a session but proves nothing.
    db.sqlite.query("UPDATE session SET updatedAt=?").run(new Date().toISOString());
    expect((await start("link-social", old)).response.status).toBe(403);
    expect((await call("/api/auth/sign-in/email", { body: { email: ANA.email, password: "not the password" }, cookie: old })).status).toBe(401);
    expect((await start("link-social", old)).response.status).toBe(403);

    const proved = cookieOf(await call("/api/auth/sign-in/email", { body: { email: ANA.email, password: PASSWORD }, cookie: old }));
    expect((await start("link-social", proved)).response.status).toBe(200);
    ageSessions(FRESH_SESSION_AGE + 5);
    expect((await start("link-social", await withEmailLink(ANA.email))).response.status).toBe(200);
    expect(providersOf(ANA.email)).toEqual(["credential"]);
  });

  test("needs a session: none, a signed-out one and an API key are refused", async () => {
    expect((await start("link-social")).response.status).toBe(401);
    const cookie = await withPassword(ANA.email);
    const { key } = (await (await call("/api/auth/api-key/create", { body: { name: "k" }, cookie })).json()) as { key: string };
    expect((await call("/api/auth/link-social", { body: { provider: "google", callbackURL: "/" }, headers: { authorization: `Bearer ${key}`, "x-api-key": key } })).status).toBe(401);
    await call("/api/auth/sign-out", { body: {}, cookie });
    expect((await start("link-social", cookie)).response.status).toBe(401);
  });

  test("cancelling at Google, or picking an account with another address, connects nothing", async () => {
    const cookie = await withPassword(ANA.email);
    const s = await start("link-social", cookie);
    const cancelled = await back({ state: s.state, error: "access_denied" }, jar(s.cookie, cookie));
    expect([pathOf(cancelled), errorOf(cancelled)]).toEqual([SETTINGS, "access_denied"]);
    expect(errorOf(await connect({ sub: "9", email: "other@example.test" }, cookie))).toBe("email_does_not_match");
    expect(providersOf(ANA.email)).toEqual(["credential"]);
    expect((await call("/api/library", { cookie })).status).toBe(200);
  });

  test("the session that asked must still be there when Google answers, and be the same person's", async () => {
    const ana = await withPassword(ANA.email);
    const ben = await withPassword("ben@example.test");
    const s = await start("link-social", ana);
    expect(errorOf(await back({ state: s.state, code: fakeGoogleCode(ANA) }, jar(s.cookie, ben)))).toBe("session_changed");
    const t = await start("link-social", ana);
    expect(errorOf(await back({ state: t.state, code: fakeGoogleCode(ANA) }, t.cookie))).toBe("session_changed");
    const u = await start("link-social", ana);
    await call("/api/auth/sign-out", { body: {}, cookie: ana });
    expect(errorOf(await back({ state: u.state, code: fakeGoogleCode(ANA) }, jar(u.cookie, ana)))).toBe("session_changed");
    expect([providersOf(ANA.email), providersOf("ben@example.test")]).toEqual([["credential"], ["credential"]]);
  });
});

test("without Google, Better Auth's own error page and session list stay as they were", async () => {
  await server({ GOOGLE_CLIENT_ID: undefined });
  const cookie = await withPassword(ANA.email);
  ageSessions(FRESH_SESSION_AGE + 5);
  expect((await call("/api/auth/list-sessions", { cookie })).status).toBe(200);
  expect((await call("/api/auth/callback/github?state=x&code=y")).headers.get("location") ?? "").not.toContain("via=google");
});

describe("one Google account, one Linklog account", () => {
  test("a Google account connected to someone can't be connected to another", async () => {
    await signIn(ANA);
    const ben = await withPassword("ben@example.test");
    expect(errorOf(await connect({ sub: ANA.sub, email: "ben@example.test" }, ben))).toBe("account_already_linked_to_different_user");
    expect([googleOwner(ANA.sub), providersOf("ben@example.test")]).toEqual([[ANA.email], ["credential"]]);
    const [row] = rows("SELECT id FROM account WHERE providerId='google'");
    // The database itself refuses a second row for the same Google account.
    expect(() => db.sqlite.query("INSERT INTO account(id,accountId,providerId,userId,createdAt,updatedAt) SELECT ?,accountId,providerId,userId,createdAt,updatedAt FROM account WHERE providerId='google'").run(row!.id as string)).toThrow();
    expect(row!.id).toBe(`google-${ANA.sub}`);
  });

  test("two answers at once for a new address make one account, connected once", async () => {
    const both = [await start("sign-in/social"), await start("sign-in/social")];
    // Neither answer goes on until Google has answered both.
    let waiting = 0, release = () => {};
    const met = new Promise<void>((resolve) => (release = resolve));
    const google = globalThis.fetch;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      if (++waiting === both.length) release();
      await met;
      return google(...args);
    }) as typeof fetch;
    const answers = await Promise.all(both.map((s) => back({ state: s.state, code: fakeGoogleCode(ANA) }, s.cookie)));
    expect(answers.map((r) => r.status)).toEqual([302, 302]);
    expect([users().length, providersOf(ANA.email)]).toEqual([1, ["google"]]);
    expect(await emailOf(cookieOf(await signIn(ANA)))).toBe(ANA.email);
  });

  test("each account's library stays its own", async () => {
    const ana = cookieOf(await signIn(ANA));
    const ben = cookieOf(await signIn({ sub: "2002", email: "ben@example.test" }));
    expect((await call("/api/links", { body: { url: "https://example.com/ana-only" }, cookie: ana })).ok).toBe(true);
    const links = async (cookie: string) => ((await (await call("/api/library", { cookie })).json()) as { links: unknown[] }).links.length;
    expect([await links(ana), await links(ben)]).toEqual([1, 0]);
    const listed = (await (await call("/api/auth/list-accounts", { cookie: ben })).json()) as { accountId: string }[];
    expect(listed.map((a) => a.accountId)).toEqual(["2002"]);
    expect(JSON.stringify(listed)).not.toMatch(/token|password/i);
  });
});

describe("Disconnect Google", () => {
  const disconnect = (cookie: string, sub = ANA.sub) => call("/api/auth/unlink-account", { body: { accountId: `google-${sub}` }, cookie });
  test("Google no longer opens the account, the other way does, and it can be connected again", async () => {
    const cookie = await withPassword(ANA.email);
    await connect(ANA, cookie);
    expect((await disconnect(cookie)).status).toBe(200);
    expect(errorOf(await signIn(ANA))).toBe("account_not_linked");
    expect((await call("/api/library", { cookie })).status).toBe(200);
    expect(pathOf(await connect(ANA, cookie))).toBe(SETTINGS);
  });
  test("an account made with Google can too: an email link opens it", async () => {
    const cookie = cookieOf(await signIn(ANA));
    const [ana] = users();
    expect((await disconnect(cookie)).status).toBe(200);
    expect(await emailOf(await withEmailLink(ANA.email))).toBe(ANA.email);
    expect(users()).toEqual([ana!]);
  });
  test("needs a recent sign-in, and never touches someone else's", async () => {
    const ana = cookieOf(await signIn(ANA));
    const ben = await withPassword("ben@example.test");
    expect((await disconnect(ben)).status).toBe(400);
    ageSessions(FRESH_SESSION_AGE + 5);
    expect((await disconnect(ana)).status).toBe(403);
    expect(googleOwner(ANA.sub)).toEqual([ANA.email]);
  });
});

// What docs/google-sign-in.md › "What still opens the account" says (ADR 0014).
describe("what still opens the account", () => {
  const NEW_PASSWORD = "a brand new password";
  const reset = async (email: string) => {
    await call("/api/auth/request-password-reset", { body: { email, redirectTo: "/reset-password" } });
    const link = linkFrom(outbox, email, "Choose a new password");
    const token = new URL((await call(link.pathname + link.search)).headers.get("location")!, TEST_ORIGIN).searchParams.get("token");
    expect((await call("/api/auth/reset-password", { body: { newPassword: NEW_PASSWORD, token } })).status).toBe(200);
  };
  const apiKey = async (cookie: string) => ((await (await call("/api/auth/api-key/create", { body: { name: "script" }, cookie })).json()) as { key: string }).key;
  /** Tries every way in. */
  const ways = async (email: string, account: FakeGoogleAccount, session: string, key: string) => ({
    google: !errorOf(await signIn(account)),
    oldPassword: (await call("/api/auth/sign-in/email", { body: { email, password: PASSWORD } })).ok,
    newPassword: (await call("/api/auth/sign-in/email", { body: { email, password: NEW_PASSWORD } })).ok,
    emailLink: (await emailOf(await withEmailLink(email))) === email,
    openSession: (await call("/api/library", { cookie: session })).ok,
    apiKey: (await call("/api/v1/links", { body: { urls: ["https://example.com/saved"] }, headers: { authorization: `Bearer ${key}` } })).ok,
  });
  const both = async () => {
    const cookie = await withPassword(ANA.email);
    await connect(ANA, cookie);
    return { cookie, key: await apiKey(cookie), googleSession: cookieOf(await signIn(ANA)) };
  };

  test("after disconnecting Google: all but Google, and the sessions it opened last until they end", async () => {
    const { cookie, key, googleSession } = await both();
    expect((await call("/api/auth/unlink-account", { body: { accountId: `google-${ANA.sub}` }, cookie })).status).toBe(200);
    expect(await ways(ANA.email, ANA, googleSession, key)).toEqual({ google: false, oldPassword: true, newPassword: false, emailLink: true, openSession: true, apiKey: true });
  });
  test("after resetting the password: Google still does; the old password and every open session don't", async () => {
    const { key, googleSession } = await both();
    await reset(ANA.email);
    expect(await ways(ANA.email, ANA, googleSession, key)).toEqual({ google: true, oldPassword: false, newPassword: true, emailLink: true, openSession: false, apiKey: true });
  });
  test("an account made with Google by someone else: its inbox's owner gets in by email, and closes every other way in", async () => {
    const theirs = cookieOf(await signIn(ANA));
    const owner = await withEmailLink(ANA.email);
    // The steps of the doc, in its order.
    expect((await call("/api/auth/unlink-account", { body: { accountId: `google-${ANA.sub}` }, cookie: owner })).status).toBe(200);
    // Their session is still open, so it can make a key until the reset ends it. That is why the keys go last.
    const theirKey = await apiKey(theirs);
    await reset(ANA.email);
    const back = cookieOf(await call("/api/auth/sign-in/email", { body: { email: ANA.email, password: NEW_PASSWORD } }));
    expect((await call("/api/library", { cookie: theirs })).status).toBe(401);
    expect(providersOf(ANA.email)).toEqual(["credential"]);
    const { apiKeys } = (await (await call("/api/auth/api-key/list", { cookie: back })).json()) as { apiKeys: { id: string }[] };
    expect(apiKeys).toHaveLength(1);
    for (const { id } of apiKeys) expect((await call("/api/auth/api-key/delete", { body: { keyId: id }, cookie: back })).status).toBe(200);
    expect(await ways(ANA.email, ANA, theirs, theirKey)).toEqual({ google: false, oldPassword: false, newPassword: true, emailLink: true, openSession: false, apiKey: false });
  });
});

describe("deleting the account", () => {
  test("Google's row and any connection under way go with it; Google then starts an empty account", async () => {
    const cookie = await withPassword(ANA.email);
    await connect(ANA, cookie);
    await call("/api/links", { body: { url: "https://example.com/old" }, cookie });
    const [old] = users();
    const pending = await start("link-social", cookie);
    const other = await start("sign-in/social");
    expect((await call("/api/account", { method: "DELETE", body: { email: ANA.email }, cookie })).status).toBe(200);
    expect(rows("SELECT id FROM account")).toEqual([]);
    // Only the sign-in that names nobody is left.
    expect(rows<{ identifier: string }>("SELECT identifier FROM verification").map((v) => v.identifier)).toEqual([`auth-state:${other.state}`]);
    expect(cookieOf(await back({ state: pending.state, code: fakeGoogleCode(ANA) }, jar(pending.cookie, cookie)))).not.toContain("session_token");
    expect(users()).toEqual([]);

    const fresh = cookieOf(await signIn(ANA));
    expect(users()[0]!.id).not.toBe(old!.id);
    expect(((await (await call("/api/library", { cookie: fresh })).json()) as { links: unknown[] }).links).toEqual([]);
  });
});

test("a sign-in refused on purpose is no error, and no log has an address, a code, a state or a token", async () => {
  await withPassword(ANA.email);
  await signIn(ANA);
  await signIn({ ...ANA, verified: false });
  expect(logs.filter((l) => l.includes("[auth]"))).toEqual([]);
  const s = await start("sign-in/social");
  await back({ state: s.state, code: "not-a-real-code" }, s.cookie);
  await back({ state: s.state, code: "not-a-real-code" }, s.cookie);
  const text = logs.join("\n");
  for (const secret of [ANA.email, ANA.sub, s.state, "not-a-real-code", "fake-google-", FAKE_GOOGLE_ENV.GOOGLE_CLIENT_SECRET]) expect(text).not.toContain(secret);
});

// What a request carries must never reach the logs: a refused return address can hold anything the caller put in it.
test("a refused or failed request logs why, never its addresses, parameters, emails or tokens", async () => {
  const cookie = await withPassword(ANA.email);
  const evil = "https://evil.example/steal?token=SECRETTOKEN&email=victim@example.test";
  const refused: [string, Record<string, unknown>][] = [
    ["sign-in/social", { provider: "google", callbackURL: evil }],
    ["sign-in/social", { provider: "google", callbackURL: "/", errorCallbackURL: evil }],
    ["sign-in/social", { provider: "google", callbackURL: "/", newUserCallbackURL: evil }],
    ["sign-in/social", { provider: "SECRETTOKEN", callbackURL: "/" }],
    ["sign-in/social", { provider: "google", callbackURL: "/\\\\evil.example?token=SECRETTOKEN" }],
    ["link-social", { provider: "google", callbackURL: evil }],
    ["link-social", { provider: "github", callbackURL: "/" }],
    ["sign-in/magic-link", { email: "victim@example.test", callbackURL: evil }],
    ["sign-in/email", { email: "victim@example.test", password: "SECRETTOKEN", callbackURL: evil }],
    ["sign-up/email", { email: "victim@example.test", password: "SECRETTOKEN", name: "v", callbackURL: evil }],
    ["request-password-reset", { email: "victim@example.test", redirectTo: evil }],
  ];
  logs = [];
  for (const [path, body] of refused) expect((await call(`/api/auth/${path}`, { body, cookie })).status).toBeGreaterThanOrEqual(400);
  await call("/api/auth/sign-in/social", { body: { provider: "google", callbackURL: "/" }, cookie, origin: "https://SECRETTOKEN.evil.example" });
  await call(`/api/auth/magic-link/verify?token=SECRETTOKEN&callbackURL=${encodeURIComponent(evil)}`);
  await call(`/api/auth/verify-email?token=SECRETTOKEN&callbackURL=${encodeURIComponent(evil)}`);
  const s = await start("sign-in/social");
  await back({ state: s.state, error: "SECRETTOKEN", error_description: "victim@example.test" }, s.cookie);
  await back({ error: "SECRETTOKEN", error_description: "victim@example.test" });
  await back({ state: "SECRETTOKEN", code: "SECRETTOKEN" });
  const text = logs.join("\n");
  for (const secret of ["evil.example", "steal", "SECRETTOKEN", "secrettoken", "victim", "http://", "https://", s.state]) expect(text).not.toContain(secret);
  // Still useful: what was refused is named.
  expect(text).toContain("[auth] Invalid callbackURL");
  expect(text).toContain("[auth] Invalid origin");
});

test("a request with an odd media type is refused fast, and what it says stays out of the log", async () => {
  const post = (type: string) => call("/api/auth/sign-in/email", { body: {}, headers: { "content-type": type } });
  logs = [];
  for (const type of ["secret/TOKEN=abc123", 'a"SECRETTOKEN"b', "victim@example.test", "SECRETTOKEN ".repeat(40)]) expect((await post(type)).status).toBe(415);
  const text = logs.join("\n");
  expect(text).toContain("[auth] Content-Type");
  expect(text).not.toMatch(/abc123|SECRETTOKEN|victim/);
  // Redacting takes time in proportion to the text: this header once took ten seconds.
  logs = [];
  const started = performance.now();
  expect((await post("a".repeat(60_000))).status).toBe(415);
  expect(performance.now() - started).toBeLessThan(4000);
  expect(logs.join("").length).toBeLessThan(400);
});

test("when Google refuses the client or doesn't answer, the log says which, and not what was sent", async () => {
  const s = await start("sign-in/social");
  env.GOOGLE_CLIENT_SECRET = "SECRETTOKEN";
  logs = [];
  expect(errorOf(await back({ state: s.state, code: fakeGoogleCode(ANA) }, s.cookie))).toBe("invalid_code");
  expect(logs).toEqual([expect.stringMatching(/^\[auth\] .*401.*invalid_client/)]);
  const t = await start("sign-in/social");
  globalThis.fetch = (async () => {
    throw new TypeError("could not reach https://oauth2.googleapis.com/token?code=SECRETTOKEN");
  }) as unknown as typeof fetch;
  logs = [];
  expect(errorOf(await back({ state: t.state, code: "SECRETTOKEN" }, t.cookie))).toBe("invalid_code");
  expect(logs).toEqual([expect.stringMatching(/^\[auth\] .*TypeError/)]);
  expect(logs.join()).not.toMatch(/SECRETTOKEN|https?:/);
});

test("an unexpected failure is logged by its kind, without what the request or the database said, and opens an alert", async () => {
  const cookie = await withPassword(ANA.email);
  logs = [];
  expect((await call("/api/auth/api-key/list?sortBy=SECRETTOKEN", { cookie })).status).toBe(500);
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = ((sql: string) => {
    if (/from "user"/i.test(sql)) throw new Error("D1_ERROR: Network connection lost. params: victim@example.test"); // setup: a D1 outage
    return prepare(sql);
  }) as typeof env.DB.prepare;
  expect((await call("/api/auth/sign-in/email", { body: { email: "victim@example.test", password: PASSWORD } })).status).toBe(500);
  env.DB.prepare = prepare;
  const text = logs.join("\n");
  expect(text).toContain("[auth] Unexpected error: Error: D1_ERROR; Network connection lost");
  expect(text).not.toMatch(/SECRETTOKEN|victim/);
  expect(rows("SELECT subject FROM alerts")).toContainEqual({ subject: "auth/handler" });
});
