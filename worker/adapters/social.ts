import { xPostId } from "../../src/post-url";
import { validateDestination } from "../metadata";
import { measured } from "../usage";
import { decodeHTML } from "entities";
import { ADAPTER_MESSAGES, LinkFailure, retryAfterMs, statusReason } from "../failures";
import { allowedMediaHost, type MediaSource } from "../media-hosts";
import type { ContentAdapter, Discovered, ExtractionJob } from "./types";
import { requireBrowserRun } from "./browser-run";

const MAX_HTML = 3_000_000;
type RawMedia = Discovered["media"][number];

async function boundedText(response: Response, max = MAX_HTML): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The post returned no HTML.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) throw new Error("The post HTML exceeds the extraction limit.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder().decode(data);
}

async function publicHtml(url: string): Promise<string> {
  let current = new URL(url);
  const signal = AbortSignal.timeout(20_000);
  for (let i = 0; i < 5; i++) {
    await validateDestination(current, signal);
    const response = await fetch(current.href, {
      redirect: "manual", signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; Linklog/0.1)", Accept: "text/html" },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw new Error("The post redirected without a destination.");
      current = new URL(location, current);
      if (current.protocol !== "https:") throw new Error("Unsafe post redirect.");
      continue;
    }
    if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) {
      await response.body?.cancel();
      const retry_after_ms = response.status === 429 ? retryAfterMs(response.headers.get("retry-after")) : undefined;
      if (retry_after_ms) throw new LinkFailure("rate_limited", { http_status: 429, retry_after_ms });
      throw new Error(`The public post is unavailable (HTTP ${response.status}).`);
    }
    return boundedText(response);
  }
  throw new Error("Too many post redirects.");
}

async function renderedHtml(env: Env, url: string, job: ExtractionJob): Promise<string> {
  requireBrowserRun(env);
  await validateDestination(new URL(url), AbortSignal.timeout(10_000));
  return measured(env, job, "browser-content", "cloudflare", "discover", async (meter) => {
    const response = await env.BROWSER.quickAction("content", { url });
    const ms = Number(response.headers.get("x-browser-ms-used"));
    if (Number.isFinite(ms) && ms > 0) meter.browser_ms = ms;
    const data = await response.json() as { success?: boolean; result?: string; errors?: { message: string }[] };
    if (!response.ok || data.success === false || typeof data.result !== "string")
      throw new Error(data.errors?.[0]?.message || `Rendered post: HTTP ${response.status}`);
    if (data.result.length > MAX_HTML) throw new Error("Rendered post HTML exceeds the extraction limit.");
    return data.result;
  });
}

function imageUrl(raw: unknown, source: MediaSource): string | null {
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password && allowedMediaHost(url.hostname, source) ? url.href : null;
  } catch { return null; }
}

function scripts(html: string, type: string): string[] {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter((m) => new RegExp(`type=["']${type.replace("+", "\\+")}["']`, "i").test(m[1] || ""))
    .map((m) => m[2] || "");
}

export function parseYoutubePost(html: string, postId: string): Discovered {
  const canonical = `https://www.youtube.com/post/${postId}`;
  for (const raw of scripts(html, "application/ld+json")) {
    let item: Record<string, unknown>;
    try { item = JSON.parse(raw) as Record<string, unknown>; } catch { continue; }
    if (item.url !== canonical || !String(item["@type"] || "").includes("DiscussionForumPosting")) continue;
    const images = Array.isArray(item.image) ? item.image : [];
    const media: RawMedia[] = images.flatMap((raw, index): RawMedia[] => {
      const url = imageUrl(raw, "youtube");
      return url ? [{ media_key: new URL(url).pathname, position: index, kind: "image", url: `${url}=s1600`, preview_url: `${url}=s800` }] : [];
    });
    const issues: string[] = [];
    if (media.length !== images.length) issues.push("Some post images had unsafe or missing URLs.");
    if (!Array.isArray(item.image)) issues.push("Image attachment metadata was unavailable.");
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!text) issues.push("The post text was unavailable.");
    return {
      source: "youtube-post", title: String(item.headline || "YouTube post"), text, media,
      details: { type: "youtube-post", completeness: issues.length ? "unverified" : "verified", issues },
    };
  }
  throw new Error(ADAPTER_MESSAGES.youtubePostMissing);
}

type AnyObject = Record<string, unknown>;
function isObject(value: unknown): value is AnyObject { return !!value && typeof value === "object" && !Array.isArray(value); }
function findInstagram(value: unknown, code: string): AnyObject | null {
  if (isObject(value)) {
    if (value.code === code && Array.isArray(value.carousel_media)) return value;
    if (value.code === code && isObject(value.if_not_gated_logged_out)) {
      const inner = value.if_not_gated_logged_out;
      if (inner.code === code) return inner;
    }
    for (const child of Object.values(value)) {
      const found = findInstagram(child, code);
      if (found) return found;
    }
  } else if (Array.isArray(value)) {
    for (const child of value) {
      const found = findInstagram(child, code);
      if (found) return found;
    }
  }
  return null;
}

function findCarouselCount(value: unknown, code: string): number | null {
  if (isObject(value)) {
    if (value.code === code && Number.isInteger(value.carousel_media_count) && Number(value.carousel_media_count) > 0)
      return Number(value.carousel_media_count);
    for (const child of Object.values(value)) {
      const count = findCarouselCount(child, code);
      if (count !== null) return count;
    }
  } else if (Array.isArray(value)) {
    for (const child of value) {
      const count = findCarouselCount(child, code);
      if (count !== null) return count;
    }
  }
  return null;
}

function instagramImageUrl(item: AnyObject): string | null {
  const versions = isObject(item.image_versions2) ? item.image_versions2.candidates : null;
  const candidates = Array.isArray(versions) ? versions : [];
  const usable = candidates.flatMap((candidate): { url: string; area: number }[] => {
    if (!isObject(candidate)) return [];
    const url = imageUrl(candidate.url, "instagram");
    const width = Number(candidate.width);
    const height = Number(candidate.height);
    return url && width > 0 && height > 0 && Math.max(width, height) <= 2048
      ? [{ url, area: width * height }] : [];
  });
  usable.sort((a, b) => b.area - a.area);
  return usable[0]?.url || imageUrl(item.display_uri, "instagram");
}

export function parseInstagram(html: string, code: string, reel: boolean): Discovered {
  let post: AnyObject | null = null;
  let expected: number | null = null;
  for (const raw of scripts(html, "application/json")) {
    if (!raw.includes(`"code":"${code}"`)) continue;
    try {
      const data = JSON.parse(raw);
      post ||= findInstagram(data, code);
      expected ||= findCarouselCount(data, code);
    } catch { /* another script */ }
    if (post && expected !== null) break;
  }
  if (!post) throw new Error(ADAPTER_MESSAGES.instagramLogin);
  const children = Array.isArray(post.carousel_media) ? post.carousel_media : [post];
  const media: RawMedia[] = [];
  const issues: string[] = [];
  for (let i = 0; i < children.length; i++) {
    const item = children[i];
    if (!isObject(item)) { issues.push(`Attachment ${i + 1} is unavailable.`); continue; }
    const kind = item.media_type === 2 ? "video" : "image";
    const preview = imageUrl(item.display_uri, "instagram") || (kind === "image" ? instagramImageUrl(item) : null);
    if (!preview) { issues.push(`Attachment ${i + 1} has no safe preview.`); continue; }
    media.push({ media_key: String(item.pk || item.id || `${code}:${i}`), position: i, kind, url: kind === "image" ? instagramImageUrl(item) || preview : preview, preview_url: preview });
  }
  const caption = isObject(post.caption) ? post.caption.text : null;
  const text = typeof caption === "string" ? caption.trim() : "";
  if (Array.isArray(post.carousel_media) && expected === null) issues.push("Carousel attachment count could not be verified.");
  if (expected !== null && expected !== children.length) issues.push(`Expected ${expected} attachments; ${children.length} were listed.`);
  if (media.length !== children.length) issues.push(`${children.length} attachments were listed; ${media.length} had accessible previews.`);
  if (!text) issues.push("The post description was unavailable.");
  return {
    source: reel ? "instagram-reel" : "instagram-post",
    title: reel ? "Instagram reel" : "Instagram post", text, media,
    details: { type: reel ? "instagram-reel" : "instagram-post", completeness: issues.length ? "unverified" : "verified", issues },
  };
}

async function discoverWithFallback(env: Env, url: string, job: ExtractionJob, parse: (html: string) => Discovered): Promise<Discovered> {
  try {
    return parse(await publicHtml(url));
  } catch (firstError) {
    // The rendered page is the same site, which asked to be left alone for a while.
    if (firstError instanceof LinkFailure && firstError.detail.retry_after_ms) throw firstError;
    try {
      return parse(await renderedHtml(env, url, job));
    } catch (error) {
      throw new Error(`${firstError instanceof Error ? firstError.message : "Public post unavailable"} Rendered retry: ${error instanceof Error ? error.message : "failed"}`);
    }
  }
}

export const youtubePostAdapter: ContentAdapter = {
  name: "youtube-post",
  matches: (url) => /^https:\/\/(?:www\.|m\.)?youtube\.com\/post\/Ug[\w-]+/.test(url),
  async discover(env, url, job) {
    const id = new URL(url).pathname.split("/")[2];
    if (!id) throw new Error("Missing YouTube post ID.");
    return discoverWithFallback(env, url, job, (html) => parseYoutubePost(html, id));
  },
};
export const instagramAdapter: ContentAdapter = {
  name: "instagram",
  matches: (url) => /^https:\/\/(?:www\.)?instagram\.com\/(?:p|reel)\/[\w-]+/.test(url),
  async discover(env, url, job) {
    const parsed = new URL(url);
    const code = parsed.pathname.split("/")[2];
    if (!code) throw new Error("Missing Instagram post ID.");
    parsed.searchParams.set("hl", "en");
    return discoverWithFallback(env, parsed.href, job, (html) => parseInstagram(html, code, parsed.pathname.startsWith("/reel/")));
  },
};

async function xJson(url: URL): Promise<AnyObject> {
  const signal = AbortSignal.timeout(15_000);
  await validateDestination(url, signal);
  const response = await fetch(url.href, { signal, redirect: "manual", headers: { Accept: "application/json" } });
  if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    throw new LinkFailure(statusReason(response.status), { http_status: response.status });
  }
  const body: unknown = JSON.parse(await boundedText(response, 1_000_000));
  if (!isObject(body)) throw new Error(ADAPTER_MESSAGES.xPostMissing);
  return body;
}

function xHandle(value: unknown): value is string {
  return typeof value === "string" && /^\w{1,15}$/.test(value);
}

function xText(post: AnyObject, issues: string[]): string {
  const note = isObject(post.note_tweet) ? post.note_tweet : null;
  const full = typeof note?.text === "string" && note.text.trim();
  const text = full || (typeof post.text === "string" && post.text.trim());
  if (!text) throw new Error(ADAPTER_MESSAGES.xTextMissing);
  if (!full && (post.truncated || post.note_tweet || /…(?:\s+https:\/\/t\.co\/\w+)*$/.test(text)))
    issues.push("Only the first part of the post text may be available.");
  if (post.article) issues.push("The linked X article was not extracted.");
  const entities = full ? note?.entity_set : post.entities;
  const links = new Map<string, string>();
  if (isObject(entities) && Array.isArray(entities.media)) {
    for (const item of entities.media)
      if (isObject(item) && typeof item.url === "string") links.set(item.url, "");
  }
  if (isObject(entities) && Array.isArray(entities.urls)) {
    for (const entry of entities.urls) {
      if (!isObject(entry) || typeof entry.url !== "string" || typeof entry.expanded_url !== "string") continue;
      const url = URL.parse(entry.expanded_url);
      if (url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
        links.set(entry.url, `[${url.hostname.replace(/^www\./, "")}](${url.href})`);
    }
  }
  const expanded = decodeHTML(text).replace(/https:\/\/t\.co\/\w+/g, (url) => links.get(url) ?? url).trim();
  return expanded || text;
}

function xPost(name: unknown, handle: unknown, text: string, media: RawMedia[], issues: string[], replyTo?: string): Discovered {
  if (typeof name !== "string" || !name.trim() || !xHandle(handle))
    throw new Error(ADAPTER_MESSAGES.xPostMissing);
  return {
    source: "x-post", title: `${name.trim()} (@${handle}) on X`, text: replyTo ? `${text}\n\n${replyTo}` : text, media,
    details: { type: "x-post", post: { textLength: text.length, hasParent: !!replyTo }, completeness: issues.length ? "unverified" : "verified", issues },
  };
}

function syndicationPost(post: AnyObject, id: string): Discovered {
  if (post.id_str !== id || !isObject(post.user)) throw new Error(ADAPTER_MESSAGES.xPostMissing);
  const issues: string[] = [];
  const text = xText(post, issues);
  let replyTo: string | undefined;
  if (post.in_reply_to_status_id_str || post.parent) {
    const parent = post.parent;
    if (isObject(parent) && typeof parent.id_str === "string" && /^\d{1,20}$/.test(parent.id_str) && parent.id_str === post.in_reply_to_status_id_str &&
        isObject(parent.user) && xHandle(parent.user.screen_name) &&
        typeof parent.text === "string" && parent.text.trim()) {
      replyTo = `Replying to @${parent.user.screen_name}: ${xText(parent, issues)}`;
    } else issues.push("The post this replies to was unavailable.");
  }
  const attachments = Array.isArray(post.mediaDetails) ? post.mediaDetails : [];
  const media: RawMedia[] = [];
  for (const [position, item] of attachments.slice(0, 20).entries()) {
    if (!isObject(item) || (item.type !== "video" && item.type !== "animated_gif" && item.type !== "photo")) continue;
    const preview = imageUrl(item.media_url_https, "x");
    if (!preview || new URL(preview).port) continue;
    const kind = item.type === "photo" ? "image" : "video";
    const url = kind === "image" ? preview.replace(/\.(?:jpg|jpeg|png|webp)$/i, "?format=jpg&name=large") : preview;
    media.push({ media_key: String(position), position, kind, url, preview_url: preview });
  }
  const photos = Array.isArray(post.photos) ? post.photos.length : 0;
  const listed = isObject(post.entities) && Array.isArray(post.entities.media) ? post.entities.media.length : 0;
  if (media.length < Math.max(attachments.length, listed) || photos > media.filter(m => m.kind === "image").length ||
      (post.video && !media.some(m => m.kind === "video")) || (post.mediaDetails !== undefined && !Array.isArray(post.mediaDetails)))
    issues.push("Some images or video previews were unavailable.");
  return xPost(post.user.name, post.user.screen_name, text, media, issues, replyTo);
}

async function oEmbedPost(id: string): Promise<Discovered> {
  const endpoint = new URL("https://publish.x.com/oembed");
  endpoint.searchParams.set("url", `https://x.com/i/status/${id}`);
  endpoint.searchParams.set("omit_script", "1");
  endpoint.searchParams.set("dnt", "true");
  const body = await xJson(endpoint);
  if (typeof body.url !== "string" || xPostId(body.url) !== id || typeof body.html !== "string") throw new Error(ADAPTER_MESSAGES.xPostMissing);
  let text = "";
  let permalink: string | null = null;
  let count = 0;
  await new HTMLRewriter()
    .on("blockquote.twitter-tweet", { element() { count++; } })
    .on("blockquote.twitter-tweet > p", { text(chunk) { text += chunk.text; } })
    .on("blockquote.twitter-tweet > p br", { element() { text += "\n"; } })
    .on("blockquote.twitter-tweet > a", { element(a) { permalink = a.getAttribute("href"); } })
    .transform(new Response(body.html)).text();
  if (count !== 1 || xPostId(permalink) !== id) throw new Error(ADAPTER_MESSAGES.xPostMissing);
  text = decodeHTML(text).trim();
  if (!text) throw new Error(ADAPTER_MESSAGES.xTextMissing);
  const handle = typeof body.author_url === "string" && body.author_url.match(/^https:\/\/(?:x|twitter)\.com\/(\w{1,15})\/?$/i)?.[1];
  if (!handle || new URL(body.url).pathname.split("/")[1]?.toLowerCase() !== handle.toLowerCase())
    throw new Error(ADAPTER_MESSAGES.xPostMissing);
  return xPost(body.author_name, handle, text, [], ["Only oEmbed text was available. The text may be truncated. Images, video previews and reply context could not be verified."]);
}

export const xAdapter: ContentAdapter = {
  name: "x",
  otherHosts: true,
  matches: (url) => !!xPostId(url),
  async discover(_env, url) {
    const id = xPostId(url);
    if (!id) throw new Error(ADAPTER_MESSAGES.xPostMissing);
    // Only the public widget parameter uses floating point. Post identity always uses the original string.
    const token = ((Number(id) / 1e15) * Math.PI).toString(36).replace(/0+|\./g, "");
    const endpoint = new URL(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=en&token=${token}`);
    try {
      return syndicationPost(await xJson(endpoint), id);
    } catch {
      return oEmbedPost(id);
    }
  },
};
