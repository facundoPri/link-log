import { isPublicPost } from "../src/post-url";
import type { Link } from "../src/types";

export function onlyPageMetadata(markdown: string, title?: string) {
  const text = markdown.trim();
  const frontmatter = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const body = frontmatter ? text.slice(frontmatter[0].length).trim() : text;
  const heading = /^#[ \t]+(.+)$/.exec(body)?.[1];
  if (body && !heading) return false;
  const fields = frontmatter?.[1];
  if (fields) {
    if (!/^(title|description|url|image|lang|author|date|meta):/m.test(fields)) return false;
    if (!fields.split(/\r?\n/).every((line) => /^([\w-]+:(?:[ \t]|$)|[ \t]|$)/.test(line))) return false;
  }
  if (!body) return true;
  const pageTitle = fields?.match(/^title:(.*)$/m)?.[1]?.trim().replace(/^(["'])(.*)\1$/, "$2");
  return heading === title?.trim() || heading === pageTitle;
}

export async function legacyPostShell(env: Env, link: Link) {
  if (link.content_source !== "web" || !link.content_key || !isPublicPost(link.url)) return false;
  const previous = await env.CONTENT.get(link.content_key);
  return !previous || onlyPageMetadata(await previous.text(), link.title);
}

export function preservedContentStateSql(whenEmpty: "failed" | "missing"): string {
  return `CASE WHEN content_key IS NULL THEN '${whenEmpty}' WHEN content_source='preview' OR json_extract(content_details,'$.completeness')='unverified' OR coalesce(json_array_length(json_extract(content_details,'$.issues')),0)>0 THEN 'partial' ELSE 'ready' END`;
}
// Undoing a queued extraction that never finished (cancelled or interrupted): the link goes back to how it
// was, including a previous failure, whose error and reason the queued state kept.
export const restoredContentStateSql = `CASE WHEN content_key IS NULL AND content_error IS NOT NULL THEN 'failed' ELSE ${preservedContentStateSql("missing")} END`;
