import { ADAPTER_MESSAGES } from "../failures";
import { readPublicPage } from "../metadata";
import { coverUrl, tiktokTags, tiktokTarget } from "../tiktok-page";
import type { ContentAdapter, Discovered } from "./types";

export const tiktokAdapter: ContentAdapter = {
  name: "tiktok",
  matches: url => !!tiktokTarget(new URL(url)),
  async discover(_env, input) {
    if (!tiktokTarget(new URL(input))) throw new Error(ADAPTER_MESSAGES.tiktokUnavailable);
    const { target, script, meta } = await readPublicPage(input);
    const post = tiktokPost(target, script, meta);
    if (!post) throw new Error(ADAPTER_MESSAGES.tiktokUnavailable);
    return post;
  },
};

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

function tiktokPost(target: ReturnType<typeof tiktokTarget>, script: string, meta: Record<string, string>): Discovered | null {
  if (!target || target.kind === "short") return null;
  const source = target.kind === "video" ? "tiktok-video" : "tiktok-photo";
  const tags = tiktokTags(meta);
  const scope = (() => {
    try { return JSON.parse(script)?.__DEFAULT_SCOPE__?.["webapp.video-detail"]; }
    catch { return null; }
  })();
  const item = scope?.statusCode === 0 ? scope.itemInfo?.itemStruct : null;
  if (item?.id && item.id !== target.id) return null;
  const post = item?.id === target.id ? item : null;
  const handle = text(post?.author?.uniqueId);
  const nickname = text(post?.author?.nickname);
  const author = handle ? (nickname ? `${nickname} (@${handle})` : `@${handle}`) : nickname || tags.author;
  const caption = text(post?.desc) || tags.caption;
  if (!author && !caption) return null;
  const cover = coverUrl(target.kind === "video" ? post?.video?.cover : post?.imagePost?.cover?.imageURL?.urlList?.[0]) ?? tags.image;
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
