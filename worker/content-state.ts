import { tiktokTarget } from "../src/post-url";
import type { Link } from "../src/types";
import { TIKTOK_SHELL_TITLE } from "./tiktok-page";

export async function legacyTikTokShell(env: Env, link: Link) {
  if (link.content_source !== "web" || !link.content_key || !tiktokTarget(new URL(link.url))) return false;
  const previous = await env.CONTENT.get(link.content_key);
  return !previous || (await previous.text()).trim() === `---\ntitle: "${TIKTOK_SHELL_TITLE}"\n---`;
}

export function preservedContentStateSql(whenEmpty: "failed" | "missing"): string {
  return `CASE WHEN content_key IS NULL THEN '${whenEmpty}' WHEN content_source='preview' OR json_extract(content_details,'$.completeness')='unverified' OR coalesce(json_array_length(json_extract(content_details,'$.issues')),0)>0 THEN 'partial' ELSE 'ready' END`;
}
// Undoing a queued extraction that never finished (cancelled or interrupted): the link goes back to how it
// was, including a previous failure, whose error and reason the queued state kept.
export const restoredContentStateSql = `CASE WHEN content_key IS NULL AND content_error IS NOT NULL THEN 'failed' ELSE ${preservedContentStateSql("missing")} END`;
