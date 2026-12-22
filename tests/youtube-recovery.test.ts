import { afterEach, expect, test } from "bun:test";
import { youtubeAdapter } from "../worker/adapters/youtube";
import { transcriptNotice } from "../src/lib/youtube";

const id = "QAthrottle1";
const url = "https://www.youtube.com/shorts/" + id;
const run = () => youtubeAdapter.discover!({} as Env, url, { id: "private", link_id: "", batch_id: "" });
const original = globalThis.fetch;
const warn = console.warn;
afterEach(() => {
  globalThis.fetch = original;
  console.warn = warn;
});

const ok = () => Response.json({
  videoDetails: { videoId: id, title: "Fixture" },
  playabilityStatus: { status: "OK" },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [
    { languageCode: "en", baseUrl: "https://www.youtube.com/api/timedtext?token=secret" },
  ] } },
});
const page = () => new Response('"INNERTUBE_API_KEY":"secret"');
const speech = () => new Response('<transcript><text start="0" dur="1">Hello</text></transcript>');
function fixture(answers: (() => Response)[]) {
  const paths: string[] = [];
  const logs: string[] = [];
  console.warn = (...args) => logs.push(args.join(" "));
  globalThis.fetch = (async (input: string) => {
    paths.push(new URL(input).pathname);
    return answers.shift()!();
  }) as typeof fetch;
  return { paths, logs };
}

test("retry only the throttled player after Retry-After and reuse discovery for captions", async () => {
  const { paths, logs } = fixture([page, () => new Response("secret", { status: 429, headers: { "Retry-After": "1" } }), ok, speech]);
  const start = performance.now();
  const d = await run();
  expect(d.text).toContain("Hello");
  expect(performance.now() - start).toBeGreaterThanOrEqual(950);
  expect(paths).toEqual(["/watch", "/youtubei/v1/player", "/youtubei/v1/player", "/api/timedtext"]);
  expect(logs.join()).toContain("429");
  expect(logs.join()).toContain("player");
  expect(logs.join()).not.toMatch(/secret|private|https:|QAthrottle1/);
});

test("a long Retry-After is never shortened", async () => {
  for (const retry of ["120", new Date(Date.now() + 120000).toUTCString()]) {
    const { paths } = fixture([() => new Response(null, { status: 429, headers: { "Retry-After": retry } })]);
    const d = await run();
    expect(d.details.transcript?.reason).toBe("rate-limited");
    expect(paths).toHaveLength(1);
    expect(transcriptNotice(d.details)).toContain("limiting");
  }
});

test("HTTP 200 with a login wall or challenge is restricted, with no further request", async () => {
  for (const answers of [
    [page, () => Response.json({ playabilityStatus: { status: "LOGIN_REQUIRED", reason: "secret" } })],
    [() => new Response('class="g-recaptcha"')],
  ]) {
    const count = answers.length;
    const { paths, logs } = fixture(answers);
    const d = await run();
    expect(d.details.transcript?.reason).toBe("restricted");
    expect(paths).toHaveLength(count);
    expect(transcriptNotice(d.details)).toContain("restricted");
    expect(logs.join()).toContain("200");
    expect(logs.join()).not.toContain("secret");
  }
});

test("two invalid 200 player responses exhaust the retry without claiming captions are absent", async () => {
  const invalid = () => Response.json({ captions: {}, private: "secret" });
  const { paths, logs } = fixture([page, invalid, invalid]);
  expect((await run()).details.transcript?.reason).toBe("fetch-failed");
  expect(paths).toHaveLength(3);
  expect(logs.join()).toContain("invalid-player");
  expect(logs.join()).not.toContain("secret");
});

test("a playable matching video without tracks is final", async () => {
  const { paths } = fixture([page, () => Response.json({ playabilityStatus: { status: "OK" }, videoDetails: { videoId: id } })]);
  expect((await run()).details.transcript?.reason).toBe("unavailable");
  expect(paths).toHaveLength(2);
});

test("a timed text failure retries only the caption request", async () => {
  const { paths } = fixture([page, ok, () => new Response(null, { status: 503 }), speech]);
  expect((await run()).text).toContain("Hello");
  expect(paths).toEqual(["/watch", "/youtubei/v1/player", "/api/timedtext", "/api/timedtext"]);
});
