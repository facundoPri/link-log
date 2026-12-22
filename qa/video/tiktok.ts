// Reduced public page from https://www.tiktok.com/@nasa/video/7679483952507276558.
// Signed URLs are omitted. The second post is synthetic.
export const nasaVideo = "https://www.tiktok.com/@nasa/video/7679483952507276558";
export const limitedVideo = "https://www.tiktok.com/@example/video/625";
export const nasaCaption = "A pretty historic day here at NASA 🏅💫";
export const shellMarkdown = '---\ntitle: "TikTok - Make Your Day"\n---';

export function tiktokPage(detail: unknown, tags = "") {
  const data = { __DEFAULT_SCOPE__: { "webapp.video-detail": detail } };
  return `<html><head><title>TikTok - Make Your Day</title>${tags}</head><body>
    <script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify(data)}</script>
  </body></html>`;
}

export const nasaPost = {
  id: "7679483952507276558", desc: nasaCaption, author: { uniqueId: "nasa", nickname: "NASA" },
};
export const limitedPage = tiktokPage({ statusCode: 10204, itemInfo: { itemStruct: {} } },
  '<meta property="og:title" content="Watch the full video now! TikTok · Example Observatory">');

export function tiktokFixture(url: URL) {
  if (url.pathname === new URL(nasaVideo).pathname) return tiktokPage({ statusCode: 0, itemInfo: { itemStruct: nasaPost } });
  if (url.pathname === new URL(limitedVideo).pathname) return limitedPage;
  return null;
}
