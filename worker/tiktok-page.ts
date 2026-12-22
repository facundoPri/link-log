import { decodeHTML } from "entities";
import { allowedMediaHost } from "./media-hosts";
import type { Discovered } from "./adapters/types";

export const TIKTOK_SHELL_TITLE = "TikTok - Make Your Day";
export const TIKTOK_PROMO = "Visit TikTok to discover videos!";

export function tiktokTarget(url: URL) {
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  if (/^(vm|vt)\.tiktok\.com$/.test(url.hostname) && /^\/[\w-]+\/?$/.test(url.pathname))
    return { kind: "short" as const };
  if (!/^(?:(?:www|m)\.)?tiktok\.com$/.test(url.hostname)) return null;
  if (/^\/t\/[\w-]+\/?$/.test(url.pathname)) return { kind: "short" as const };
  const match = /^\/@[\w.]+\/(video|photo)\/(\d+)\/?$/.exec(url.pathname);
  return match ? { kind: match[1] === "photo" ? "photo" as const : "video" as const, id: match[2]! } : null;
}

function coverUrl(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 8192 || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  return url.protocol === "https:" && !url.port && !url.username && !url.password && allowedMediaHost(url.hostname, "tiktok")
    ? url.href : null;
}

function tiktokTags(meta: Record<string, string>) {
  const title = decodeHTML(meta["og:title"] ?? "").trim();
  const author = /^(?:Watch the full video now!\s*)?TikTok\s*·\s*(.+)$/i.exec(title)?.[1]?.trim();
  const description = decodeHTML(meta["og:description"] ?? "").trim();
  return {
    author,
    caption: author && !["TikTok", TIKTOK_SHELL_TITLE, TIKTOK_PROMO].includes(description) ? description : "",
    image: author ? coverUrl(decodeHTML(meta["og:image"] ?? "")) : null,
  };
}

function photoCover(urls: unknown) {
  if (Array.isArray(urls)) for (const url of urls) {
    const cover = coverUrl(url);
    if (cover) return cover;
  }
  return null;
}

function videoDetail(script: string) {
  try { return JSON.parse(script)?.__DEFAULT_SCOPE__?.["webapp.video-detail"]; }
  catch { return null; }
}

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

export function tiktokPost(target: ReturnType<typeof tiktokTarget>, script: string, meta: Record<string, string>): Discovered | null {
  if (!target || target.kind === "short") return null;
  const source = target.kind === "video" ? "tiktok-video" : "tiktok-photo";
  const tags = tiktokTags(meta);
  const scope = videoDetail(script);
  const item = scope?.statusCode === 0 ? scope.itemInfo?.itemStruct : null;
  if (item?.id && item.id !== target.id) return null;
  const post = item?.id === target.id ? item : null;
  const handle = text(post?.author?.uniqueId);
  const nickname = text(post?.author?.nickname);
  const author = handle ? (nickname ? `${nickname} (@${handle})` : `@${handle}`) : nickname || tags.author;
  const caption = post ? text(post.desc) : tags.caption;
  if (!author && !caption) return null;
  const photos = post?.imagePost;
  const still = target.kind === "video" ? coverUrl(post?.video?.cover)
    : photoCover(photos?.cover?.imageURL?.urlList) ?? photoCover(photos?.images?.[0]?.imageURL?.urlList);
  const cover = still ?? tags.image;
  const issues: string[] = [];
  if (!caption) issues.push("The caption was not available on the public TikTok page.");
  if (!author) issues.push("The author was not available on the public TikTok page.");
  if (!post && caption) issues.push("Only the public TikTok preview was available.");
  return {
    source, text: caption, title: author ? `${author} on TikTok` : caption.slice(0, 100),
    media: cover ? [{ media_key: target.id, position: 0, kind: target.kind === "video" ? "video" : "image", url: cover, preview_url: cover }] : [],
    details: { type: source, completeness: issues.length ? "unverified" : "verified", issues },
  };
}
