// A fake of slack.com's Web API for the QA Worker (qa/video/worker-entry.ts) and the Worker tests.
// It answers the methods Linklog calls, the way Slack documents them:
//  - oauth.v2.access: a code `FAKE.<team id>.<team name>.<slack user id>.<anything>` installs the bot in that
//    workspace for that user, once (a replayed code gets invalid_code). Parts are URI-encoded, so a team name
//    may hold spaces. A team id starting with `E` answers as an Enterprise Grid org install.
//  - users.conversations (user's channels) and conversations.list (with is_member for the bot): two channels per
//    page with response_metadata.next_cursor, so every caller exercises pagination.
//  - apps.uninstall: checks the app's client id and secret and answers ok. A team id containing REVOKED answers
//    token_revoked (the app was already removed), and one containing RATELIMITED answers 429 ratelimited, so a
//    manual run can see both disconnect outcomes.
// Bot tokens are `xoxb-fake-<team id>`; anything else gets invalid_auth.

/** Configuration the QA Worker runs with (qa/video/wrangler.qa.jsonc) and the tests use. */
export const FAKE_SLACK_ENV = {
  SLACK_CLIENT_ID: "qa-fake-slack-client",
  SLACK_CLIENT_SECRET: "qa-fake-slack-client-secret",
  SLACK_SIGNING_SECRET: "qa-fake-slack-signing-secret",
};

type FakeChannel = { id: string; name: string; is_private: boolean; bot: boolean; members: "everyone" | string[] };
/** Every fake workspace has these channels. U_A1 shares read-later, links and a-private with the bot. */
export const FAKE_CHANNELS: FakeChannel[] = [
  { id: "C0READ1", name: "read-later", is_private: false, bot: true, members: "everyone" },
  { id: "C0RANDOM", name: "random", is_private: false, bot: false, members: "everyone" },
  { id: "C0LINKS", name: "links", is_private: false, bot: true, members: ["U_A1", "U_B1"] },
  { id: "G0PRIV1", name: "a-private", is_private: true, bot: true, members: ["U_A1"] },
  { id: "G0EXECS", name: "execs", is_private: true, bot: true, members: ["U_Z"] },
  { id: "G0SOLO", name: "no-bot", is_private: true, bot: false, members: ["U_A1"] },
];
const PAGE = 2;

export const fakeSlackCode = (team: string, teamName: string, user: string, nonce: string = crypto.randomUUID()) =>
  ["FAKE", team, teamName, user, nonce].map(encodeURIComponent).join(".");

export type FakeSlackOptions = {
  clientId?: string;
  clientSecret?: string;
  /** True the first time a code is seen (the QA Worker counts in R2, so it holds across isolates). */
  firstUse: (code: string) => Promise<boolean>;
};

const page = <T>(items: T[], cursor: string | null) => {
  const start = Number(cursor || 0);
  const next = start + PAGE < items.length ? String(start + PAGE) : "";
  return { items: items.slice(start, start + PAGE), response_metadata: { next_cursor: next } };
};
const visible = (c: FakeChannel) => !c.is_private || c.bot;
const memberOf = (c: FakeChannel, user: string) => c.members === "everyone" || c.members.includes(user);
const shape = (c: FakeChannel) => ({ id: c.id, name: c.name, is_private: c.is_private, is_channel: !c.is_private, is_archived: false });

export async function fakeSlack(request: Request, options: FakeSlackOptions): Promise<Response> {
  const url = new URL(request.url);
  const method = url.pathname.replace(/^\/api\//, "");
  const form = request.method === "POST" ? new URLSearchParams(await request.text()) : url.searchParams;
  if (method === "oauth.v2.access") {
    if (form.get("client_id") !== options.clientId || form.get("client_secret") !== options.clientSecret) return Response.json({ ok: false, error: "invalid_client_id" });
    const code = form.get("code") ?? "";
    const [prefix, team, teamName, user] = code.split(".").map(decodeURIComponent);
    if (prefix !== "FAKE" || !team || !teamName || !user || !(await options.firstUse(code))) return Response.json({ ok: false, error: "invalid_code" });
    return Response.json({
      ok: true,
      app_id: "A0LINKLOG",
      token_type: "bot",
      access_token: `xoxb-fake-${team}`,
      scope: "channels:history,groups:history,channels:read,groups:read",
      bot_user_id: `UBOT${team}`,
      team: { id: team, name: teamName },
      enterprise: team.startsWith("E") ? { id: team, name: teamName } : null,
      is_enterprise_install: team.startsWith("E"),
      authed_user: { id: user },
    });
  }
  const token = /^Bearer xoxb-fake-(\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!token) return Response.json({ ok: false, error: "invalid_auth" });
  if (method === "users.conversations") {
    const user = form.get("user") ?? "";
    const { items, response_metadata } = page(FAKE_CHANNELS.filter((c) => visible(c) && memberOf(c, user)), form.get("cursor"));
    return Response.json({ ok: true, channels: items.map(shape), response_metadata });
  }
  if (method === "conversations.list") {
    const { items, response_metadata } = page(FAKE_CHANNELS.filter(visible), form.get("cursor"));
    return Response.json({ ok: true, channels: items.map((c) => ({ ...shape(c), is_member: c.bot })), response_metadata });
  }
  if (method === "apps.uninstall") {
    if (form.get("client_id") !== options.clientId || form.get("client_secret") !== options.clientSecret) return Response.json({ ok: false, error: "invalid_client_id" });
    if (token.includes("REVOKED")) return Response.json({ ok: false, error: "token_revoked" });
    if (token.includes("RATELIMITED")) return Response.json({ ok: false, error: "ratelimited" }, { status: 429, headers: { "retry-after": "30" } });
    return Response.json({ ok: true });
  }
  return Response.json({ ok: false, error: "unknown_method" });
}
