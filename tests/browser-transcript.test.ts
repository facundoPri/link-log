// FAC-258: a YouTube tab's transcript comes from the server (the same adapter Library uses), is cached by video id,
// shows in the Content preview, and travels with the tab into the Jev evaluation. The transcript source is faked.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { lensFingerprint } from "@linklog/browser-protocol";
import { resetClock, setup, tick } from "./worker-harness";
import { youtubeAdapter } from "../worker/adapters/youtube";
import type { Discovered } from "../worker/adapters/types";
import { MAX_JEV_TEXT_CHARS } from "../worker/ai/jev";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";

const realFetch = globalThis.fetch;
afterEach(() => {
  resetClock();
  globalThis.fetch = realFetch;
  for (const m of mocks.splice(0)) m.mockRestore();
});
const mocks: { mockRestore(): void }[] = [];

const VIDEO = "dQw4w9WgXcQ";
const WATCH = `https://www.youtube.com/watch?v=${VIDEO}`;
const found = (text: string): Discovered => ({
  source: "youtube", title: "Fake video", text, media: [],
  details: { type: "youtube-video", completeness: "verified", issues: [], transcript: { tracks: [], originalLanguage: "en", selectedLanguage: "en", reason: "original" } },
});
const notFound = (reason: "unavailable" | "needs-selection" | "rate-limited" | "restricted", issues: string[]): Discovered => ({
  source: "youtube", title: "YouTube video", text: "", media: [],
  details: { type: "youtube-video", completeness: "unverified", issues, transcript: { tracks: [], originalLanguage: null, selectedLanguage: null, reason } },
});
const NO_TRANSCRIPT = "No public transcript is available for this video.";
const FETCH_FAILED = "The transcript couldn't be fetched from YouTube.";
const OTHER_LANGUAGES = "Transcript only in other languages.";

function transcriptSource(...answers: (Discovered | Error)[]) {
  const discover = spyOn(youtubeAdapter, "discover").mockImplementation((async () => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    if (answer instanceof Error) throw answer;
    return answer;
  }) as NonNullable<typeof youtubeAdapter.discover>);
  mocks.push(discover);
  return discover;
}

type Sent = { state: Record<string, unknown>; questions: Record<string, { type: string; criteria: Record<string, string> }> };
function recordJev() {
  const sent: Sent[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Sent;
    sent.push(body);
    const answer = (q: Sent["questions"][string]) => {
      if (q.type !== "choice") return { type: "noul", noul: 0.9 };
      const keys = Object.keys(q.criteria);
      return { type: "choice", choice: keys[0], confidence: 0.9, probabilities: Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 0.9 : 0.1 / (keys.length - 1)])) };
    };
    return Response.json({ model: "jev-test", answers: Object.fromEntries(Object.entries(body.questions).map(([k, q]) => [k, answer(q)])), usage: { input_tokens: 100, output_tokens: 5 } });
  }) as typeof fetch;
  return sent;
}

const capture = { source: "dom", capturedAt: new Date().toISOString(), completeness: "complete", reasons: ["Only content already loaded was read."], facts: [], markdown: "page body" };

async function browserSetup() {
  const s = await setup();
  Object.assign(s.env as object, { JEV_PROVIDER: "typesafe", TYPESAFE_API_KEY: "test-only" });
  const lens = { type: "noul", question: "Relevant?", options: [], levels: [], criteria: { yes: "", no: "" } };
  s.db.query("INSERT INTO lenses(id,user_id,name,type,question,options,created_at,scope) VALUES('bl',?,'Relevant','noul','Relevant?','{}','t','browser')").run(s.userId);
  const libraryId = (await s.api("/browser/catalog")).data.libraryId as string;
  const base = { libraryId, sessionId: "s" };
  const targets = (urls: string[]) => urls.map((url, i) => ({ targetKey: `t${i}`, url, title: `Tab ${i}`, capture }));
  const evaluate = async (kind: "lens" | "autogroup", requestId: string, urls: string[]) => {
    const body = kind === "lens"
      ? { ...base, requestId, kind, lens: { id: "bl", fingerprint: lensFingerprint(lens as never) }, targets: targets(urls) }
      : { ...base, requestId, kind, catalogVersion: "v1", destinations: [{ key: "group-news", name: "News", description: "News" }], targets: targets(urls) };
    const created = await s.api("/browser/evaluations", "POST", body);
    expect(created.status).toBe(201);
    await s.runQueued();
    return (await s.api(`/browser/evaluations/${requestId}`)).data.targets as { state: string }[];
  };
  const transcript = (id = VIDEO) => s.api(`/browser/youtube/${id}/transcript`);
  return { s, evaluate, transcript };
}

test("the preview gets a video's transcript, and the next read comes from the cache", async () => {
  const { transcript, s } = await browserSetup();
  const discover = transcriptSource(found("[0:00] hello world"));
  const first = await transcript();
  expect(first.status).toBe(200);
  expect(first.data).toEqual({ videoId: VIDEO, title: "Fake video", text: "[0:00] hello world", language: "en", issues: [] });
  expect(discover).toHaveBeenCalledTimes(1);
  expect(discover.mock.calls[0]![1]).toBe(WATCH);
  expect((await transcript()).data).toEqual(first.data);
  expect(discover).toHaveBeenCalledTimes(1);
  expect([...s.r2.keys()]).toEqual([`cache/youtube-transcripts/${VIDEO}.json`]);
});

test("lens and autogroup evaluations send the transcript to Jev, fetched once when the preview already ran", async () => {
  const { transcript, evaluate } = await browserSetup();
  const discover = transcriptSource(found("[0:00] the transcript text"));
  const sent = recordJev();
  await transcript();
  expect(await evaluate("lens", "req-lens", [WATCH])).toMatchObject([{ state: "done" }]);
  expect(await evaluate("autogroup", "req-group", [`https://youtu.be/${VIDEO}`])).toMatchObject([{ state: "done" }]);
  expect(discover).toHaveBeenCalledTimes(1);
  expect(sent).toHaveLength(2);
  for (const { state } of sent) {
    expect(state.transcript).toBe("[0:00] the transcript text");
    expect(state.transcriptSource).toBe("Transcript fetched by Linklog from YouTube");
    expect(state.content).toBe("page body");
  }
});

test("an evaluation with a cold cache fetches the transcript itself", async () => {
  const { evaluate } = await browserSetup();
  const discover = transcriptSource(found("[0:00] cold"));
  const sent = recordJev();
  await evaluate("lens", "req-cold", [WATCH]);
  expect(discover).toHaveBeenCalledTimes(1);
  expect(sent[0]!.state.transcript).toBe("[0:00] cold");
});

for (const [name, source, reason] of [
  ["requires sign-in", notFound("restricted", []), "YouTube restricted access to this video or its captions."],
  ["is rate limited", notFound("rate-limited", []), "YouTube is limiting requests. Try again later."],
  ["has no transcript", notFound("unavailable", ["No public transcript is available; paste subtitles manually."]), NO_TRANSCRIPT],
  ["has captions disabled", notFound("unavailable", ['Transcripts are disabled for the video with ID "dQw4w9WgXcQ".', "No public transcript is available; paste subtitles manually."]), NO_TRANSCRIPT],
  ["only has other languages", notFound("needs-selection", ["Choose an available subtitle track to extract a transcript."]), OTHER_LANGUAGES],
  ["cannot be read", notFound("unavailable", ["YouTube is receiving too many requests from your IP address.", "No public transcript is available; paste subtitles manually."]), FETCH_FAILED],
  ["makes the source throw", new Error("fetch failed"), FETCH_FAILED],
] as const)
  test(`a video that ${name} says so in Browser's words, in the preview and in what Jev reads, and the job still completes`, async () => {
    const { transcript, evaluate } = await browserSetup();
    transcriptSource(source);
    const sent = recordJev();
    const preview = await transcript();
    expect(preview.status).toBe(200);
    expect(preview.data).toMatchObject({ videoId: VIDEO, text: "", issues: [reason] });
    expect(await evaluate("lens", "req-none", [WATCH])).toMatchObject([{ state: "done" }]);
    expect(sent[0]!.state.transcript).toBeUndefined();
    expect(sent[0]!.state.limitations).toEqual(["Only content already loaded was read.", reason]);
  });

test("a failed fetch is kept for an hour and a transcript for a week", async () => {
  const { transcript } = await browserSetup();
  const discover = transcriptSource(new Error("fetch failed"), found("[0:00] back"));
  expect((await transcript()).data.issues).toEqual([FETCH_FAILED]);
  tick(59 * 60_000);
  expect((await transcript()).data.issues).toEqual([FETCH_FAILED]);
  expect(discover).toHaveBeenCalledTimes(1);
  tick(2 * 60_000);
  expect((await transcript()).data.text).toBe("[0:00] back");
  expect(discover).toHaveBeenCalledTimes(2);
  tick(6 * 24 * 3600_000);
  await transcript();
  expect(discover).toHaveBeenCalledTimes(2);
  tick(2 * 24 * 3600_000);
  await transcript();
  expect(discover).toHaveBeenCalledTimes(3);
});

test("an unreadable cache entry is fetched again instead of failing the read", async () => {
  const { transcript, s } = await browserSetup();
  s.r2.set(`cache/youtube-transcripts/${VIDEO}.json`, "not json");
  const discover = transcriptSource(found("[0:00] fresh"));
  expect((await transcript()).data.text).toBe("[0:00] fresh");
  expect(discover).toHaveBeenCalledTimes(1);
});

test("a very long transcript is whole in the preview and capped in what Jev reads", async () => {
  const { transcript, evaluate } = await browserSetup();
  const long = "[0:00] " + "word ".repeat(20_000);
  transcriptSource(found(long));
  const sent = recordJev();
  expect((await transcript()).data.text).toBe(long);
  await evaluate("lens", "req-long", [WATCH]);
  const sentTranscript = sent[0]!.state.transcript as string;
  expect(sentTranscript.length).toBeLessThanOrEqual(MAX_JEV_TEXT_CHARS);
  expect(sentTranscript.startsWith("[0:00] word word")).toBe(true);
  expect(sentTranscript).toContain("[Transcript truncated for classification]");
});

test("a tab that is not YouTube never touches the transcript source, and its Jev state is what it was", async () => {
  const { evaluate } = await browserSetup();
  const discover = transcriptSource(found("never used"));
  const sent = recordJev();
  await evaluate("lens", "req-plain", ["https://x.dev/page"]);
  expect(discover).not.toHaveBeenCalled();
  expect(sent[0]!.state).toEqual({
    url: "https://x.dev/page", title: "Tab 0", source: "Text read from the page as loaded in the user's browser",
    completeness: "complete", limitations: ["Only content already loaded was read."], content: "page body",
  });
});

test("a YouTube URL that names no video is not looked up", async () => {
  const { evaluate } = await browserSetup();
  const discover = transcriptSource(found("never used"));
  recordJev();
  await evaluate("lens", "req-home", ["https://www.youtube.com/"]);
  expect(discover).not.toHaveBeenCalled();
});

test("the transcript route rejects a malformed video id and a request without a session", async () => {
  const { transcript } = await browserSetup();
  const discover = transcriptSource(found("never used"));
  for (const id of ["short", "has space!!", "waytoolongvideoid"]) expect((await transcript(id)).status).toBe(400);
  expect(discover).not.toHaveBeenCalled();
  const { env } = makeEnv(await TestD1.migrated());
  expect((await client(env)(`/api/browser/youtube/${VIDEO}/transcript`)).status).toBe(401);
});

const used = (s: Awaited<ReturnType<typeof browserSetup>>["s"], count: number) =>
  s.db.query("INSERT OR REPLACE INTO app_rate_limits(key,window_start,count) VALUES(?,?,?)").run(`youtube-transcripts:${s.userId}`, Math.floor(Date.now() / 1000 / 3600) * 3600, count);
const counted = (s: Awaited<ReturnType<typeof browserSetup>>["s"]) =>
  (s.db.query("SELECT count FROM app_rate_limits WHERE key=?").get(`youtube-transcripts:${s.userId}`) as { count: number } | null)?.count ?? 0;
const ids = (n: number) => Array.from({ length: n }, (_, i) => `vid${String(i).padStart(8, "0")}`);

test("a user may have 60 transcripts fetched an hour: the 61st miss is a 429, and a cached video is still free", async () => {
  const { transcript, s } = await browserSetup();
  const discover = transcriptSource(found("[0:00] text"));
  const videos = ids(61);
  for (const id of videos.slice(0, 60)) expect((await transcript(id)).status).toBe(200);
  expect(discover).toHaveBeenCalledTimes(60);
  expect(counted(s)).toBe(60);
  const refused = await transcript(videos[60]);
  expect(refused.status).toBe(429);
  expect(refused.data.code).toBe("transcripts");
  expect(discover).toHaveBeenCalledTimes(60);
  expect((await transcript(videos[0])).status).toBe(200);
  expect(discover).toHaveBeenCalledTimes(60);
  expect(counted(s)).toBe(60);
  tick(3600_000);
  expect((await transcript(videos[60])).status).toBe(200);
});

test("a cache hit costs nothing and a miss costs one, whatever the fetch returns", async () => {
  const { transcript, s } = await browserSetup();
  transcriptSource(new Error("fetch failed"));
  await transcript();
  await transcript();
  expect(counted(s)).toBe(1);
});

test("an evaluation of a video past the quota still completes, saying the transcript was not looked up", async () => {
  const { evaluate, s } = await browserSetup();
  const discover = transcriptSource(found("never used"));
  const sent = recordJev();
  used(s, 60);
  expect(await evaluate("lens", "req-quota", [WATCH])).toMatchObject([{ state: "done" }]);
  expect(discover).not.toHaveBeenCalled();
  expect(sent[0]!.state.transcript).toBeUndefined();
  expect(sent[0]!.state.limitations).toEqual(["Only content already loaded was read.", "Transcript lookups are limited to 60 an hour. Try again later."]);
});
