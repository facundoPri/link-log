import { decodeHTML } from "entities";
import { allowedMediaHost } from "./media-hosts";
import type { Link } from "../src/types";

export function tiktokTarget(url: URL) {
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  if (/^(vm|vt)\.tiktok\.com$/.test(url.hostname) && /^\/[\w-]+\/?$/.test(url.pathname))
    return { kind: "short" as const };
  if (!/^(?:(?:www|m)\.)?tiktok\.com$/.test(url.hostname)) return null;
  if (/^\/t\/[\w-]+\/?$/.test(url.pathname)) return { kind: "short" as const };
  const match = /^\/@[\w.]+\/(video|photo)\/(\d+)\/?$/.exec(url.pathname);
  return match ? { kind: match[1] === "photo" ? "photo" as const : "video" as const, id: match[2]! } : null;
}

export function coverUrl(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 8192 || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  return url.protocol === "https:" && !url.port && !url.username && !url.password && allowedMediaHost(url.hostname, "tiktok")
    ? url.href : null;
}

export function tiktokTags(meta: Record<string, string>) {
  const title = decodeHTML(meta["og:title"] ?? "").trim();
  const author = /^(?:Watch the full video now!\s*)?TikTok\s*·\s*(.+)$/i.exec(title)?.[1]?.trim();
  const description = decodeHTML(meta["og:description"] ?? "").trim();
  return {
    author,
    caption: author && !/^(?:TikTok(?:\s*[-–]\s*Make Your Day)?|Visit TikTok to discover videos!?)$/i.test(description) ? description : "",
    image: author ? coverUrl(decodeHTML(meta["og:image"] ?? "")) : null,
  };
}

export async function legacyTikTokShell(env: Env, link: Link) {
  if (link.content_source !== "web" || !link.content_key || !tiktokTarget(new URL(link.url))) return false;
  const previous = await env.CONTENT.get(link.content_key);
  return previous && (await previous.text()).trim() === '---\ntitle: "TikTok - Make Your Day"\n---';
}
