// Exercise the real transcript adapter, including the player response and caption download.
const titles = new Map([
  ["QAesUnknown", "A walk through the gardens"],
  ["QAesOrigina", "A tour of the observatory"],
  ["QAnoCaption", "A silent film"],
  ["QArestrict1", "The mountain walk"],
  ["QAtryAgain1", "The night sky"],
]);

export async function shortResponse(request: Request, url: URL, hit: (key: string) => Promise<number>) {
  if (url.hostname !== "www.youtube.com") return;
  if (url.pathname === "/oembed") {
    const id = new URL(url.searchParams.get("url")!).searchParams.get("v")!;
    if (titles.has(id)) return Response.json({ type: "video", title: titles.get(id) });
  }
  if (url.pathname === "/watch" && titles.has(url.searchParams.get("v")!)) {
    return new Response('"INNERTUBE_API_KEY":"qa"');
  }
  if (url.pathname === "/youtubei/v1/player" && url.searchParams.get("key") === "qa") {
    const { videoId } = await request.json() as { videoId: string };
    if (!titles.has(videoId)) return;
    if (videoId === "QArestrict1") return Response.json({ playabilityStatus: { status: "LOGIN_REQUIRED" } });
    if (videoId === "QAtryAgain1" && await hit("first player lookup") <= 2) return new Response(null, { status: 503 });
    const original = videoId === "QAesOrigina";
    const languages = videoId === "QAnoCaption" ? [] : videoId === "QAtryAgain1" ? ["en"] : original ? ["en", "es"] : ["es"];
    return Response.json({
      videoDetails: { videoId, title: titles.get(videoId) },
      playabilityStatus: { status: "OK" },
      streamingData: { adaptiveFormats: original ? [{ mimeType: "audio/mp4", url: "https://audio.example/?xtags=acont%3Doriginal%3Alang%3Des-US" }] : [] },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: languages.map(languageCode => ({
        languageCode, kind: "asr", baseUrl: "https://www.youtube.com/api/timedtext?qa=" + languageCode,
      })) } },
    });
  }
  if (url.pathname === "/api/timedtext" && url.searchParams.has("qa")) {
    return new Response(`<transcript><text start="0" dur="1">Fixture speech in ${url.searchParams.get("qa")}</text></transcript>`);
  }
}
