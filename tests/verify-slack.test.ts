// What keeps verify-linklog journeys off the real Slack: "Add to Slack" is answered from the install route's own redirect,
// which is read and never followed, and the browser can't resolve Slack's hosts if that answer is missing. Nothing here
// opens a socket; journeys/slack-sealed.ts proves both in a real browser.
import { afterEach, beforeEach, expect, spyOn, test, type Mock } from "bun:test";
import { answerSlackAuthorize, SLACK_HOSTS } from "../.agents/skills/verify-linklog/scripts/slack";
import { fakeSlackCode } from "../qa/video/fake-slack";
import { blockHosts } from "../scripts/qa-offline";

const UI = "http://127.0.0.1:3400", INSTALL = `${UI}/api/slack/install`;
const AUTHORIZE = "https://slack.com/oauth/v2/authorize";
const NONCE_COOKIE = "linklog_slack_state=signed%2Bnonce; Path=/api/slack; HttpOnly; SameSite=Lax";
const identity = { team: "T0QA1", teamName: "QA Acme", user: "U_A1" };
const authorize = (over: Record<string, string | undefined> = {}, base = AUTHORIZE) => {
  const url = new URL(base);
  for (const [k, v] of Object.entries({ client_id: "qa", redirect_uri: `${UI}/api/slack/callback`, state: "n-1", ...over })) if (v !== undefined) url.searchParams.set(k, v);
  return url.toString();
};
const redirect = (location: string) => new Response(null, { status: 302, headers: { location, "set-cookie": NONCE_COOKIE } });

let fetched: Mock<typeof fetch>, errors: Mock<typeof console.error>;
beforeEach(() => {
  fetched = spyOn(globalThis, "fetch");
  errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  fetched.mockRestore();
  errors.mockRestore();
});

type Fulfilled = { status: number; headers?: Record<string, string>; body?: string | Buffer };
type Handler = (route: { request: () => { url: () => string }; fulfill: (o: Fulfilled) => Promise<void> }) => Promise<void>;

/** A browser context that remembers its route handlers, signed in with a session cookie. */
function fakeContext() {
  const routes = new Map<string, Handler>();
  return {
    routes,
    async cookies(url: string) {
      return url === INSTALL ? [{ name: "session", value: "abc" }, { name: "other", value: "1" }] : [];
    },
    async unroute(url: string) {
      routes.delete(url);
    },
    async route(url: string, handler: Handler) {
      if (routes.has(url)) throw new Error(`${url} is routed twice`);
      routes.set(url, handler);
    },
  };
}

/** Clicks "Add to Slack": the install route answers `response`, and this returns what the browser gets. */
async function install(response: Response | Error, who: typeof identity | "cancel" = identity, context = fakeContext()) {
  fetched.mockImplementation((async () => {
    if (response instanceof Error) throw response;
    return response;
  }) as unknown as typeof fetch);
  await answerSlackAuthorize(context as never, who);
  const got: Fulfilled[] = [];
  expect([...context.routes.keys()]).toEqual(["**/api/slack/install"]);
  await [...context.routes.values()][0]!({ request: () => ({ url: () => INSTALL }), fulfill: async (o) => void got.push(o) });
  expect(got).toHaveLength(1);
  return got[0]!;
}

test("Allow: the browser goes to the local callback with a code, the same state and the install's cookie", async () => {
  const got = await install(redirect(authorize()));
  expect(got.status).toBe(302);
  const back = new URL(got.headers!.location!);
  expect(back.origin + back.pathname).toBe(`${UI}/api/slack/callback`);
  expect([...back.searchParams.keys()].sort()).toEqual(["code", "state"]);
  expect(back.searchParams.get("state")).toBe("n-1");
  // The fake code ends in a random id: Slack's codes work once.
  const upToId = (code: string) => code.slice(0, code.lastIndexOf(".") + 1);
  expect(upToId(back.searchParams.get("code")!)).toBe(upToId(fakeSlackCode("T0QA1", "QA Acme", "U_A1")));
  expect(got.headers!["set-cookie"]).toBe(NONCE_COOKIE);
});

test("Cancel: the callback gets access_denied and the state, and no code", async () => {
  const got = await install(redirect(authorize()), "cancel");
  expect(Object.fromEntries(new URL(got.headers!.location!).searchParams)).toEqual({ error: "access_denied", state: "n-1" });
});

test("only the install route is asked, as the signed-in user, and its redirect is not followed", async () => {
  await install(redirect(authorize()));
  expect(fetched).toHaveBeenCalledTimes(1);
  const [url, init] = fetched.mock.calls[0]!;
  expect(String(url)).toBe(INSTALL);
  expect(init!.redirect).toBe("manual");
  expect(new Headers(init!.headers).get("cookie")).toBe("session=abc; other=1");
});

test("a later answer replaces the earlier one", async () => {
  const context = fakeContext();
  await install(redirect(authorize()), identity, context);
  const got = await install(redirect(authorize()), "cancel", context);
  expect(new URL(got.headers!.location!).searchParams.get("error")).toBe("access_denied");
});

test("an install that does not redirect reaches the browser with its status and body", async () => {
  const got = await install(Response.json({ error: "Too many attempts" }, { status: 429 }));
  expect(got.status).toBe(429);
  expect(got.headers!["content-type"]).toContain("application/json");
  expect(got.headers!.location).toBeUndefined();
  expect(String(got.body)).toBe('{"error":"Too many attempts"}');
});

test.each([
  ["another host", authorize({}, "https://slack.com.evil.example/oauth/v2/authorize")],
  ["another Slack page", authorize({}, "https://slack.com/signin")],
  ["plain http", authorize({}, "http://slack.com/oauth/v2/authorize")],
  ["a callback on another host", authorize({ redirect_uri: "https://linklog.example/api/slack/callback" })],
  ["a callback on another local port", authorize({ redirect_uri: "http://127.0.0.1:9100/api/slack/callback" })],
  ["another local path", authorize({ redirect_uri: `${UI}/api/slack/elsewhere` })],
  ["no callback", authorize({ redirect_uri: undefined })],
  ["no state", authorize({ state: undefined })],
])("an install that redirects to %s is refused, and the browser goes nowhere", async (_what, location) => {
  const got = await install(redirect(location));
  expect(got.status).toBe(502);
  expect(got.headers?.location).toBeUndefined();
  expect(String(got.body)).toContain("answerSlackAuthorize");
  expect(errors).toHaveBeenCalledTimes(1);
});

test("an install that can't be read is refused too", async () => {
  const got = await install(new Error("connection refused"));
  expect(got.status).toBe(502);
  expect(String(got.body)).toContain("connection refused");
});

test("a journey's browser resolves neither slack.com nor its subdomains", () => {
  expect(blockHosts([], SLACK_HOSTS)).toEqual(["--host-resolver-rules=MAP slack.com ~NOTFOUND, MAP *.slack.com ~NOTFOUND"]);
});

test("blocked hosts join the rules already there: Chromium reads only the last --host-resolver-rules", () => {
  expect(blockHosts(["--mute-audio", "--host-resolver-rules=MAP fonts.gstatic.com ~NOTFOUND"], ["slack.com"])).toEqual([
    "--mute-audio",
    "--host-resolver-rules=MAP fonts.gstatic.com ~NOTFOUND, MAP slack.com ~NOTFOUND",
  ]);
});
