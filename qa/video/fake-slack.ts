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
//  - conversations.history: FAKE_HISTORY's messages of a channel the bot is in, newest first, at most 15 per call
//    (Slack's cap for apps outside the Marketplace), honoring latest, oldest, inclusive and cursor, with has_more.
//    In a team whose id contains RATELIMITED, the first call for each page answers 429 with Retry-After: 30. In one
//    containing REVOKED, the first page answers and every later call gets token_revoked (removed mid-import).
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

/** A message as conversations.history returns it. `team` defaults to the calling workspace. */
export type FakeMessage = { type: "message"; ts: string; user?: string; text: string; subtype?: string; bot_id?: string; team?: string };

/** The fake history's clock: 2026-11-01T00:00:00Z, one message per hour after it. */
const HISTORY_START = 1_793_491_200;
const ts = (hour: number) => `${HISTORY_START + hour * 3600}.000100`;
const article = (path: string) => `https://article.qa.example/slack/history/${path}`;
const said = (hour: number, user: string, text: string, extra: Partial<FakeMessage> = {}): FakeMessage => ({ type: "message", ts: ts(hour), user, text, ...extra });

/**
 * #read-later's past messages, oldest first (the fake returns them newest first): 33 messages, three pages of 15.
 * U_A1 posts 22 links in 21 messages, `repeat` three times; U_B1, a bot and a channel join post the rest.
 */
export const FAKE_HISTORY: Record<string, FakeMessage[]> = {
  C0READ1: [
    said(0, "U_A1", `first one <${article("first")}|worth reading>`),
    said(1, "U_B1", `<${article("from-b")}>`),
    said(2, "B_BOT", `<${article("from-bot")}>`, { subtype: "bot_message", bot_id: "B0BOT", user: undefined }),
    said(3, "U_A1", `again <${article("repeat")}>`),
    said(4, "U_A1", "<@U_A1> has joined the channel", { subtype: "channel_join" }),
    said(5, "U_A1", "no link in this one"),
    said(6, "U_A1", `two at once: <${article("two-a")}> and ${article("two-b")}`),
    ...Array.from({ length: 26 }, (_, i) => {
      const hour = 7 + i;
      if (hour === 20 || hour === 31) return said(hour, "U_A1", `<${article("repeat")}|the same one>`);
      return hour % 4 === 0 ? said(hour, "U_B1", `<${article(`b-${hour}`)}>`) : said(hour, "U_A1", `<${article(`a-${hour}`)}>`);
    }),
  ],
};

export type FakeSlackOptions = {
  clientId?: string;
  clientSecret?: string;
  /** True the first time a code (or a rate-limited history page) is seen (the QA Worker counts in R2, so it holds across isolates). */
  firstUse: (code: string) => Promise<boolean>;
  /** A channel's past messages, oldest first. FAKE_HISTORY's unless set. */
  history?: (channel: string) => FakeMessage[];
};

const HISTORY_LIMIT = 15;

async function history(form: URLSearchParams, team: string, options: FakeSlackOptions) {
  const channel = FAKE_CHANNELS.find((c) => c.id === form.get("channel"));
  if (!channel) return Response.json({ ok: false, error: "channel_not_found" });
  if (!channel.bot) return Response.json({ ok: false, error: "not_in_channel" });
  const cursor = form.get("cursor");
  const latest = Number(cursor ? atob(cursor) : (form.get("latest") ?? Infinity)), oldest = Number(form.get("oldest") ?? 0);
  const inclusive = form.get("inclusive") === "true" && !cursor;
  if (team.includes("REVOKED") && !(await options.firstUse(`history ${team} ${channel.id}`))) return Response.json({ ok: false, error: "token_revoked" });
  if (team.includes("RATELIMITED") && (await options.firstUse(`history ${team} ${channel.id} ${latest}`)))
    return Response.json({ ok: false, error: "ratelimited" }, { status: 429, headers: { "retry-after": "30" } });
  const limit = Math.min(Number(form.get("limit") ?? 100) || 100, HISTORY_LIMIT);
  const inRange = (options.history ?? ((id) => FAKE_HISTORY[id] ?? []))(channel.id)
    .filter((m) => (inclusive ? Number(m.ts) <= latest : Number(m.ts) < latest) && Number(m.ts) > oldest)
    .reverse();
  // A member's message carries their own workspace: this one, unless the fake history says otherwise.
  const messages = inRange.slice(0, limit).map((m) => (m.user && !m.team ? { ...m, team } : m));
  const more = inRange.length > limit;
  return Response.json({
    ok: true,
    messages,
    has_more: more,
    pin_count: 0,
    response_metadata: { next_cursor: more ? btoa(messages.at(-1)!.ts) : "" },
  });
}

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
  if (method === "conversations.history") return history(form, token, options);
  if (method === "apps.uninstall") {
    if (form.get("client_id") !== options.clientId || form.get("client_secret") !== options.clientSecret) return Response.json({ ok: false, error: "invalid_client_id" });
    if (token.includes("REVOKED")) return Response.json({ ok: false, error: "token_revoked" });
    if (token.includes("RATELIMITED")) return Response.json({ ok: false, error: "ratelimited" }, { status: 429, headers: { "retry-after": "30" } });
    return Response.json({ ok: true });
  }
  return Response.json({ ok: false, error: "unknown_method" });
}
