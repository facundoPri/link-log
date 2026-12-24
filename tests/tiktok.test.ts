import { afterEach, expect, test } from "bun:test";
import { fakes, resetClock, setup, tick } from "./worker-harness";
import { adapterFor } from "../worker/adapters";
import { allowedMediaHost } from "../worker/media-hosts";
import { limitedPage, limitedVideo, nasaCaption, nasaPost, nasaVideo, shellMarkdown, tiktokPage } from "../qa/video/tiktok";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  resetClock();
});

const short = "https://vt.tiktok.com/TT625/";
const cover = "https://p16-common-sign.tiktokcdn.com/cover.jpg?x=1&y=2";
const page = (fields = {}) => tiktokPage({ statusCode: 0, itemInfo: { itemStruct: { ...nasaPost, video: { cover }, ...fields } } });

async function save(url: string, html: string, redirect?: string, privateHost?: string) {
  const s = await setup();
  resetClock(); // Restore the actual preview and adapter registry.
  tick(0);
  const requests: string[] = [];
  const response = { html };
  globalThis.fetch = (async (input, init) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    if (u.hostname === "cloudflare-dns.com") return Response.json({ Answer: [{ type: 1, data: u.searchParams.get("name") === privateHost ? "127.0.0.1" : "93.184.215.14" }] });
    requests.push(req.url);
    if (req.redirect !== "manual") throw Error("Automatic redirects");
    if (redirect && req.url === url) return Response.redirect(redirect);
    if (req.url === cover) return new Response(new Uint8Array([255, 216, 255]), { headers: { "content-type": "image/jpeg" } });
    return new Response(response.html, { headers: { "content-type": "text/html" } });
  }) as typeof fetch;
  Object.assign(s.env, { AI: { run: async () => ({ choices: [{ message: { content: "[[NO_VISIBLE_TEXT]]" } }] }) } });
  fakes.browser = () => Response.json({ success: true, result: shellMarkdown });
  const { id } = (await s.api("/links", "POST", { url })).data;
  await s.runQueued();
  const link = () => s.db.query("SELECT * FROM links WHERE id=?").get(id) as Record<string, unknown>;
  const content = async () => (await s.api(`/links/${id}/content`)).data.markdown;
  return { ...s, id, link, content, requests, response };
}

test("TT625 short link saves the exact public post, author, caption and still preview", async () => {
  const s = await save(short, page(), nasaVideo);
  expect(s.link()).toMatchObject({ url: nasaVideo, title: "NASA (@nasa) on TikTok", description: nasaCaption, image: cover,
    content_state: "ready", content_source: "tiktok-video" });
  expect(await s.content()).toContain(nasaCaption);
  expect(s.db.query("SELECT adapter FROM jobs").get()).toEqual({ adapter: "tiktok" });
  expect(s.db.query("SELECT kind,ocr_state FROM media_items").get()).toEqual({ kind: "video", ocr_state: "no_text" });
  expect(fakes.calls.browser).toBe(0);
});

test("FAC-638: what the image reader's provider says about its account stays in the usage row, never in the link", async () => {
  const s = await save(limitedVideo, limitedPage.replace("</head>", `<meta property="og:image" content="${cover}"></head>`));
  const refusal = "4006: you have used up your daily free allocation of 10,000 neurons, please upgrade to a paid plan";
  Object.assign(s.env, { AI: { run: async () => { throw new Error(refusal); } } });
  s.db.query("UPDATE media_items SET ocr_state='failed'").run();
  expect((await s.api(`/links/${s.id}/retry`, "POST", { step: "content" })).status).toBe(200);
  await s.runQueued();
  expect(s.db.query("SELECT ocr_state,ocr_error FROM media_items").get()).toEqual({ ocr_state: "failed", ocr_error: "The image reader is unavailable right now. Try again later." });
  expect(JSON.stringify([await s.content(), s.link(), (await s.api(`/links/${s.id}/details`)).data])).not.toContain("neurons");
  expect(s.db.query("SELECT error FROM usage_events WHERE service='image-ocr' AND status='failed'").get()).toEqual({ error: refusal });
});

test.each(["extraction", "metadata"])("TT625 retry replaces the old %s shell title and Markdown without resolving the short URL again", async (source) => {
  const s = await save(short, page(), nasaVideo);
  const key = s.link().content_key as string;
  s.r2.set(key, shellMarkdown);
  s.db.query("UPDATE links SET title='TikTok - Make Your Day',title_source=?,description='Visit TikTok to discover videos!',image='https://p.tiktokcdn.com/old',content_details=NULL,content_source='web',content_state='ready' WHERE id=?").run(source, s.id);
  s.requests.length = 0;
  expect((await s.api(`/links/${s.id}/retry`, "POST", { step: "content" })).status).toBe(200);
  await s.runQueued();
  expect(s.requests).not.toContain(short);
  expect(s.link()).toMatchObject({ title: "NASA (@nasa) on TikTok", description: nasaCaption, image: cover, content_source: "tiktok-video" });
  expect(await s.content()).toContain(nasaCaption);
});

test("TT625 restricted post uses only public author and safe cover, with a clear partial note", async () => {
  const s = await save(limitedVideo, limitedPage.replace("</head>", `<meta property="og:image" content="${cover}"></head>`));
  expect(s.link()).toMatchObject({ content_state: "partial", image: cover, description: "" });
  expect(await s.content()).toContain("Example Observatory");
  expect(await s.content()).toContain("caption");
  expect(fakes.calls.browser).toBe(0);
});

for (const [name, html] of [
  ["generic photo", tiktokPage(undefined, '<meta property="og:title" content="Visit TikTok to discover videos!"><meta name="description" content="TikTok - Make Your Day">')],
  ["restricted video", tiktokPage({ statusCode: 10204, itemInfo: { itemStruct: nasaPost } })],
  ["different video", page({ id: "123" })],
  ["invalid data", tiktokPage(null).replace('{"__DEFAULT_SCOPE__"', '{bad')],
] as const) {
  test(`TT625 ${name} cannot become ready or contribute generic preview text`, async () => {
    const s = await save(name.includes("photo") ? nasaVideo.replace("/video/", "/photo/") : nasaVideo, html);
    expect(s.link()).toMatchObject({ content_state: "failed", content_key: null, content_error: expect.stringContaining("TikTok") });
    expect(fakes.calls.browser).toBe(0);
  });
}

test("TT625 a photo with a caption keeps its image and never uses video media", async () => {
  const s = await save(nasaVideo.replace("/video/", "/photo/"), page({ video: undefined, imagePost: { cover: { imageURL: { urlList: ["https://example.test/bad.jpg", cover] } } } }));
  expect(s.link()).toMatchObject({ content_source: "tiktok-photo", image: cover, description: nasaCaption });
  expect(s.db.query("SELECT kind FROM media_items").get()).toEqual({ kind: "image" });
});

test("TT625 limits page and media hosts to their platform", async () => {
  expect(adapterFor(nasaVideo.replace("www.", "m.")).name).toBe("tiktok");
  expect(adapterFor("https://vm.tiktok.com/TT625/").name).toBe("tiktok");
  expect(adapterFor(nasaVideo.replace(".com/", ".com.example/")).name).toBe("web");
  expect(adapterFor("https://www.tiktok.com/@nasa").name).toBe("web");
  for (const host of ["img.tiktokcdn-us.com", "p.ibyteimg.com", "p.tiktokcdn.com"]) {
    expect(allowedMediaHost(host)).toBe(true);
    expect(allowedMediaHost(host, "x")).toBe(false);
  }
  const s = await save(nasaVideo, page({ video: { cover: "https://p.tiktokcdn.com.example/a" } }));
  expect(s.link().image).toBeNull();
  expect(s.requests.every(req => req === nasaVideo)).toBe(true);
});

test("TT625 refuses a short link redirect away from public TikTok posts before fetching it", async () => {
  for (const target of ["https://www.tiktok.com/", "https://www.tiktok.com.example/@example/video/625",
    "http://www.tiktok.com/@example/video/625", "https://127.0.0.1/private", "https://www.tiktok.com:80/@example/video/625"]) {
    const s = await save(short, page(), target);
    expect(s.requests).not.toContain(target);
    expect(s.link().content_state).toBe("failed");
    expect(fakes.calls.browser).toBe(0);
  }
});

test("TT625 a still-restricted retry cannot restore a known empty web shell to ready", async () => {
  const s = await save(limitedVideo, tiktokPage({ statusCode: 10204 }));
  s.r2.set("old.md", shellMarkdown);
  s.db.query("UPDATE links SET title='TikTok - Make Your Day',title_source='metadata',content_key='old.md',content_source='web',content_state='ready' WHERE id=?").run(s.id);
  await s.api(`/links/${s.id}/retry`, "POST", { step: "content" });
  await s.runQueued();
  expect(s.link()).toMatchObject({ content_state: "partial", content_error: expect.stringContaining("TikTok") });
});

test("TT625 a restricted retry keeps the previous real caption, cover and media", async () => {
  const s = await save(nasaVideo, page());
  s.response.html = limitedPage;
  await s.api(`/links/${s.id}/retry`, "POST", { step: "content" });
  await s.runQueued();
  expect(await s.content()).toContain(nasaCaption);
  expect(s.link()).toMatchObject({ content_error: expect.stringContaining("TikTok"), image: cover });
  expect(s.db.query("SELECT url FROM media_items").get()).toEqual({ url: cover });
});

test("TT625 a post without caption does not promote generic Open Graph text", async () => {
  const html = page({ desc: "" }).replace("</head>", '<meta property="og:title" content="TikTok · NASA"><meta property="og:description" content="Watch more videos"></head>');
  const s = await save(nasaVideo, html);
  expect(s.link()).toMatchObject({ content_state: "partial", description: "" });
  expect(await s.content()).not.toContain("Watch more videos");
});

test("TT625 a redirect may correct the post type but never change the post ID", async () => {
  const photo = nasaVideo.replace("/video/", "/photo/");
  const s = await save(nasaVideo, page(), photo);
  expect(s.link()).toMatchObject({ url: photo, content_source: "tiktok-photo" });
  const other = await save(nasaVideo, limitedPage, limitedVideo);
  expect(other.requests).not.toContain(limitedVideo);
  expect(other.link().content_state).toBe("failed");
});

test("TT625 checks public DNS at the redirected destination and at the initial host", async () => {
  const redirected = await save(short, page(), nasaVideo, "www.tiktok.com");
  expect(redirected.requests).not.toContain(nasaVideo);
  expect(redirected.link().content_state).toBe("failed");
  const direct = await save(nasaVideo, page(), undefined, "www.tiktok.com");
  expect(direct.requests).toEqual([]);
  expect(direct.link().content_state).toBe("failed");
});

test("TT625 a full refresh keeps a useful post when the public page falls back to Open Graph", async () => {
  const s = await save(nasaVideo, page());
  const previous = s.link();
  s.response.html = limitedPage.replace("</head>", '<meta property="og:description" content="Short teaser"></head>');
  await s.api("/batches", "POST", { kind: "extract", ids: [s.id] });
  await s.runQueued();
  expect(s.link()).toMatchObject({
    title: previous.title, description: nasaCaption, image: cover, content_key: previous.content_key,
    content_state: "ready", content_error: expect.stringContaining("TikTok"),
  });
  expect(s.db.query("SELECT url FROM media_items").get()).toEqual({ url: cover });
});

test("TT625 a caption without its previous cover cannot delete the media on retry", async () => {
  const s = await save(nasaVideo, page());
  s.response.html = page({ video: {} });
  await s.api(`/links/${s.id}/retry`, "POST", { step: "content" });
  await s.runQueued();
  expect(s.db.query("SELECT url FROM media_items").get()).toEqual({ url: cover });
  expect(await s.content()).toContain(nasaCaption);
});

test("TT625 a recovered caption can reuse a saved cover", async () => {
  const s = await save(nasaVideo, page({ desc: "" }));
  s.response.html = page({ video: {} });
  await s.api(`/links/${s.id}/retry`, "POST", { step: "content" });
  await s.runQueued();
  expect(await s.content()).toContain(nasaCaption);
  expect(s.db.query("SELECT url FROM media_items").get()).toEqual({ url: cover });
});

test("TT625 a failed replacement image cannot erase prior OCR or the saved cover", async () => {
  const s = await save(nasaVideo, page());
  const key = s.link().content_key as string;
  s.r2.set(key, "NASA caption and earlier OCR");
  s.db.run("UPDATE media_items SET ocr_state='done',ocr_text='earlier OCR'");
  s.response.html = page({ video: { cover: "https://p.tiktokcdn.com/new.jpg" } });
  await s.api("/batches", "POST", { kind: "extract", ids: [s.id] });
  await s.runQueued();
  expect(await s.content()).toContain("earlier OCR");
  expect(s.link().image).toBe(cover);
  expect(s.db.query("SELECT url,ocr_text FROM media_items").get()).toEqual({ url: cover, ocr_text: "earlier OCR" });
});
