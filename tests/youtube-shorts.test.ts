import { afterEach, expect, test } from "bun:test";
import { youtubeAdapter, youtubeId } from "../worker/adapters/youtube";
import { transcriptNotice, transcriptVideoId } from "../src/lib/youtube";
import { fakes, resetClock, setup } from "./worker-harness";

const id = "QAShort1234";
const short = `https://www.youtube.com/shorts/${id}`;
const watch = `https://www.youtube.com/watch?v=${id}`;
const fetchBefore = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = fetchBefore;
  resetClock();
});

test("Library and Browser agree on the video, including a mobile Short", () => {
  for (const url of [short, watch, short + "?v=another1234", short.replace("www.", "m.") + "?si=123", watch.replace("www.", "m.")]) {
    expect(youtubeId(url)).toBe(id);
    expect(transcriptVideoId(url)).toBe(id);
  }
});

function player(languages: string[], tags: string[] = [], failure?: "player" | "caption" | "empty" | "mismatch") {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/watch") return new Response('"INNERTUBE_API_KEY":"fixture"');
    if (url.pathname === "/youtubei/v1/player") {
      if (failure === "player") return new Response(null, { status: 503 });
      return Response.json({
        videoDetails: { videoId: failure === "mismatch" ? "OtherId0001" : id, title: "Test video" },
        playabilityStatus: { status: "OK" },
        streamingData: { adaptiveFormats: tags.map((tag) => ({
          mimeType: "audio/mp4", url: "https://example.test/audio?xtags=" + encodeURIComponent(tag),
        })) },
        captions: { playerCaptionsTracklistRenderer: { captionTracks: languages.map((languageCode) => ({
          languageCode, kind: "asr", baseUrl: "https://example.test/" + languageCode,
        })) } },
      });
    }
    if (failure === "empty") return new Response('<transcript><text start="0" dur="1">  </text></transcript>');
    if (failure === "caption") throw new Error("private provider detail");
    return new Response(`<transcript><text start="0" dur="1">Speech in ${url.pathname.slice(1)}</text></transcript>`);
  }) as typeof fetch;
}

const discover = (url: string, track?: string) =>
  youtubeAdapter.discover!({} as Env, url, { id: "fixture", batch_id: "", link_id: "" }, track);

test("an explicitly original Spanish stream beats a default English dub", async () => {
  player(["en", "es"], ["acont=dubbed-auto:lang=en-US", "acont=original:drc=1:lang=es-US"]);
  for (const url of [short, watch]) {
    const result = await discover(url);
    expect(result.text).toContain("Speech in es");
    expect(result.details.transcript).toMatchObject({ originalLanguage: "es-US", selectedLanguage: "es", reason: "original" });
  }
  expect((await discover(short, "en")).text).toContain("Speech in en");
});

test("a lone automatic caption, a dub and conflicting signals do not identify original audio", async () => {
  for (const tags of [[], ["acont=dubbed:lang=es"], ["acont=original:lang=es", "acont=original:lang=fr"]]) {
    player(["es"], tags);
    const result = await discover(short);
    expect(result.text).toBe("");
    expect(result.details.transcript?.reason).toBe("needs-selection");
  }
});

test("an inaccessible player or caption is retryable, distinct from no tracks", async () => {
  player([]);
  expect((await discover(short)).details.transcript?.reason).toBe("unavailable");
  for (const failure of ["player", "caption", "empty", "mismatch"] as const) {
    player(["en"], [], failure);
    const result = await discover(short);
    expect(result.details.transcript?.reason).toBe("fetch-failed");
    expect(JSON.stringify(result.details)).not.toContain("private provider detail");
  }
});

test("a vanished manual choice keeps its language without silently changing to English", async () => {
  player(["en"]);
  const result = await discover(short, "es");
  expect(result.text).toBe("");
  expect(result.details.transcript).toMatchObject({ reason: "needs-selection", requestedLanguage: "es" });
  expect(transcriptNotice(result.details)).toContain("no longer available");
});

test("old lookup errors do not read as a confirmed absence of captions", async () => {
  player([]);
  const { details } = await discover(short);
  expect(transcriptNotice(details)).toContain("no public captions");
  details.issues.unshift("private provider detail");
  expect(transcriptNotice(details)).toBe("YouTube captions could not be fetched. Try again.");
});

test("retry updates preview-only details and leaves a saved manual transcript intact", async () => {
  const s = await setup();
  player([]);
  fakes.discover = () => discover(short);
  const path = "/links/" + (await s.api("/links", "POST", { url: short })).data.id;
  const details = async () => JSON.parse((await s.api(path + "/details")).data.content_details).transcript;
  const retry = async () => {
    expect((await s.api(path + "/retry", "POST", { step: "content" })).status).toBe(200);
    await s.runQueued();
  };
  await s.runQueued();
  expect((await details()).reason).toBe("unavailable");
  player(["es"]);
  await retry();
  expect((await details()).reason).toBe("needs-selection");
  expect((await s.api(path + "/transcript", "POST", { language: "es" })).status).toBe(200);
  fakes.discover = () => discover(short, "es");
  await s.runQueued();
  const saved = (await s.api(path + "/content")).data;
  expect(saved.markdown).toContain("Speech in es");
  player([], [], "player");
  await retry();
  expect((await s.api(path + "/content")).data).toEqual(saved);
  expect(await details()).toMatchObject({ selectedLanguage: "es", reason: "manual" });
});
