import { TIKTOK_SHELL_TITLE, TIKTOK_PROMO, tiktokTarget } from "./tiktok-page";
import { realTitle } from "../src/metadata-text";
import { jobRunning } from "./attention";

/** Deterministic fields identified by an adapter. Never summarize arbitrary body text. */
export function displayMetadataStatement(db: D1Database, userId: string, linkId: string, jobId: string, fields: { title?: string; image?: string | null; description?: string }, url: string) {
  const title = realTitle(fields.title, new URL(url).hostname, url).slice(0, 500);
  let image: string | null = null;
  try { const candidate = new URL(fields.image || ""); if (candidate.protocol === "https:" && !candidate.username && !candidate.password) image = candidate.href; } catch {}
  const tiktok = tiktokTarget(new URL(url));
  const missingTitle = `(title_source='placeholder' OR trim(title)='' ${tiktok ? "OR (title_source IN ('metadata','legacy') AND title IN (?,?))" : ""})`;
  const generic = tiktok ? [TIKTOK_SHELL_TITLE, TIKTOK_PROMO] : [];
  return db.prepare(`UPDATE links SET
    title=CASE WHEN ${missingTitle} AND ?<>'' THEN ? ELSE title END,
    title_source=CASE WHEN ${missingTitle} AND ?<>'' THEN 'extraction' ELSE title_source END,
    description=CASE WHEN trim(description)='' ${tiktok ? "OR description IN (?,?)" : ""} THEN ? ELSE description END,
    image=coalesce(${tiktok ? "?,image" : "image,?"}) WHERE id=? AND user_id=? AND ${jobRunning}`)
    .bind(...generic, title, title, ...generic, title, ...generic, fields.description?.trim().slice(0, 1000) ?? "", image, linkId, userId, jobId);
}
