import { Hono } from "hono";
import { contentKeyBelongs, contentPrefix, getOwnedLink, json, library, libraryPatch, libraryWithoutLinks, libraryReply, linkDetails, RELOADED_LINKS, revalidated, rowShapeOf, text } from "../store";
import { libraryCounts } from "../counts";
import { decodeCursor, domainCounts, lensVerdicts, linkIds, linkPage, listQuery, pageSize, savedUrls } from "../link-list";
import { enqueue, linkIdle } from "../jobs";
import { settleAttention } from "../attention";
import { canUsePreview, readPreview, storePreview, usePreviewStatement, dropUnusedPreview } from "../preview-content";
import { addLinks } from "../links";
import { dataUseChangeOf } from "../privacy-review-simulation";
import { tagRoom } from "../quotas";
import { deleteLinkContent, deleteLinks } from "../delete-links";
import { badRequest, HttpError, notFound, ownerOf, type AppEnv } from "../http/context";
import { assertNoActiveJob, createsTags, enrich, setTags, tagLinks, tagNames, urlInput } from "./shared";

/** Library, links and their content. Every handler runs behind requireSession. */
export const linkRoutes = new Hono<AppEnv>()
  // `links=0`: the tags, lenses, batches and capabilities only, for the web app, which reads the links a page at a time.
  .get("/library", async (c) => {
    if (c.req.query("links") !== "0") return revalidated(c, await library(c.env, ownerOf(c), rowShapeOf(c)));
    const [rest, dataUse] = await Promise.all([libraryWithoutLinks(c.env, ownerOf(c)), dataUseChangeOf(c.env, ownerOf(c))]);
    return revalidated(c, { ...rest, dataUse: dataUse ?? undefined });
  })
  .get("/counts", async (c) => revalidated(c, await libraryCounts(c.env, ownerOf(c))))
  // The rows of some links, as a write's patch carries them: what the page reloads when their jobs settle.
  // Without `ids`: one page of the filtered list (worker/link-list.ts has the filters, the order and what the cursor
  // guarantees).
  .get("/links", async (c) => {
    if (c.req.query("ids") === undefined) {
      const q = listQuery(c.req.query(), ["limit", "cursor"]);
      return revalidated(c, await linkPage(c.env, ownerOf(c), q, pageSize(c.req.query("limit")), decodeCursor(c.req.query("cursor"))));
    }
    const ids = [...new Set((c.req.query("ids") ?? "").split(",").filter(Boolean))];
    if (!ids.length || ids.length > RELOADED_LINKS) throw badRequest(`Ask for between 1 and ${RELOADED_LINKS} links.`);
    return json(await libraryPatch(c.env, ownerOf(c), { links: ids }, rowShapeOf(c)));
  })
  // What "select all" picks: the filtered list's ids, in order.
  .get("/links/ids", async (c) => revalidated(c, await linkIds(c.env, ownerOf(c), listQuery(c.req.query()))))
  // The Browser view's saved badges: which of these URLs the owner saved. A read sent as a POST, with its own limit.
  .post("/links/lookup", async (c) => json({ links: await savedUrls(c.env, ownerOf(c), c.get("body")) }))
  .get("/lenses/:id/verdicts", async (c) => revalidated(c, await lensVerdicts(c.env, ownerOf(c), c.req.param("id"))))
  .get("/domains", async (c) => revalidated(c, await domainCounts(c.env, ownerOf(c))))
  // What only the link panel shows about one link, so the list does not carry it.
  .get("/links/:id/details", async (c) => {
    const details = await linkDetails(c.env, ownerOf(c), c.req.param("id"));
    if (!details) throw notFound();
    return revalidated(c, details);
  })
  .post("/import", async (c) => {
    const env = c.env, userId = ownerOf(c), body = c.get("body");
    if (
      !Array.isArray(body.urls) ||
      !body.urls.length ||
      body.urls.length > 100 ||
      body.urls.some((u) => typeof u !== "string")
    )
      throw badRequest("Import up to 100 URLs per batch.");
    // Every URL must be valid; quotas are admitted before anything is saved (see addLinks).
    const urls = [...new Set((body.urls as string[]).map(urlInput))];
    const names = tagNames(body.tags || []);
    const room = await tagRoom(env, userId, names);
    const results = await addLinks(env, userId, urls);
    // Tags picked while pasting apply to every link, new or already saved.
    const ids = results.flatMap((r) => ("id" in r ? [r.id] : []));
    const newTags = ids.length > 0 && await createsTags(env.DB, userId, names);
    await room.save(tagLinks(env.DB, userId, ids, names), { linksSaved: true });
    const imported = results.filter((r) => "created" in r && r.created).length;
    const batches = results.flatMap((r) => ("batchId" in r && r.batchId ? [r.batchId] : []));
    return libraryReply(c, { links: ids, tags: newTags, batches }, { imported, duplicates: urls.length - imported });
  })
  .post("/links", async (c) => {
    const env = c.env, userId = ownerOf(c), body = c.get("body");
    if (typeof body.url !== "string") throw badRequest("Missing link.");
    const names = tagNames(body.tags || []);
    const room = await tagRoom(env, userId, names);
    const [result] = await addLinks(env, userId, [body.url]);
    if (!result || "error" in result) throw badRequest(result?.error ?? "Invalid link.");
    const { id, created } = result;
    const newTags = await createsTags(env.DB, userId, names);
    await room.save(setTags(env.DB, userId, id, names, false), { linksSaved: true });
    return libraryReply(c, { links: [id], tags: newTags, batches: result.batchId ? [result.batchId] : [] }, { id, duplicate: !created }, created ? 201 : 200);
  })
  .post("/links/delete", async (c) => {
    const env = c.env, userId = ownerOf(c), ids = c.get("body").ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((id) => typeof id !== "string"))
      throw badRequest("Select between 1 and 100 links to delete.");
    const result = await deleteLinks(env, userId, ids as string[]);
    c.executionCtx.waitUntil(deleteLinkContent(env, userId, result.deleted));
    return libraryReply(c, { links: result.deleted, batches: result.batches }, { deleted: result.deleted, cancelled: result.cancelled });
  })
  .post("/links/:id/transcript", async (c) => {
    const env = c.env, userId = ownerOf(c), body = c.get("body");
    const language = String(body.language || "");
    if (language !== "auto" && !/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/.test(language))
      throw badRequest("Choose an available subtitle language.");
    const link = await getOwnedLink(env.DB, userId, c.req.param("id"));
    if (!link) throw notFound();
    const details = link.content_details
      ? (JSON.parse(link.content_details) as { transcript?: { tracks?: { languageCode: string }[] } })
      : {};
    if (!details.transcript?.tracks || (language !== "auto" && !details.transcript.tracks.some((track) => track.languageCode === language)))
      throw badRequest("That subtitle track is not available for this video.");
    const { id: batchId } = await enqueue(env, userId, [link.id], "extract", undefined, { track: language });
    return libraryReply(c, { links: [link.id], batches: [batchId] }, { batchId });
  })
  .put("/links/:id/related-links", async (c) => {
    const env = c.env, userId = ownerOf(c), body = c.get("body");
    const link = await getOwnedLink(env.DB, userId, c.req.param("id"));
    if (!link) throw notFound();
    if (typeof body.url !== "string" || !/^https?:\/\//i.test(body.url) || typeof body.hidden !== "boolean")
      throw new HttpError(400, "Invalid related link.");
    const url = urlInput(body.url);
    if (body.hidden)
      await env.DB.prepare("INSERT OR IGNORE INTO hidden_related_links(link_id,url,hidden_at) VALUES(?,?,?)")
        .bind(link.id, url, new Date().toISOString()).run();
    else
      await env.DB.prepare("DELETE FROM hidden_related_links WHERE link_id=? AND url=?").bind(link.id, url).run();
    return libraryReply(c, { links: [link.id] });
  })
  .get("/links/:id/versions", async (c) => {
    const { DB } = c.env;
    const link = await getOwnedLink(DB, ownerOf(c), c.req.param("id"));
    if (!link) throw notFound();
    const { results } = await DB.prepare("SELECT version,source,saved_at FROM content_versions WHERE link_id=? ORDER BY version DESC")
      .bind(link.id).all();
    return json({ versions: results });
  })
  .get("/links/:id/content", async (c) => {
    const env = c.env, userId = ownerOf(c);
    const link = await getOwnedLink(env.DB, userId, c.req.param("id"));
    if (!link) throw notFound();
    const version = c.req.query("version");
    let key = link.content_key;
    if (version !== undefined) {
      if (!/^(0|[1-9]\d*)$/.test(version) || !Number.isSafeInteger(Number(version))) throw badRequest("Invalid version.");
      if (Number(version) !== link.content_version)
        key = await env.DB.prepare("SELECT content_key FROM content_versions WHERE link_id=? AND version=?")
          .bind(link.id, Number(version)).first<string>("content_key");
    }
    const object = key && contentKeyBelongs(key, userId, link.id) ? await env.CONTENT.get(key) : null;
    if (version !== undefined && !object) throw notFound();
    return json({ markdown: object ? await object.text() : "" });
  })
  .put("/links/:id/content", async (c) => {
    const env = c.env, userId = ownerOf(c), body = c.get("body");
    const link = await getOwnedLink(env.DB, userId, c.req.param("id"));
    if (!link) throw notFound();
    await assertNoActiveJob(env.DB, link.id);
    const conflict = new HttpError(409, "The link changed or is busy. Check the latest version before saving.");
    if (body.version !== undefined && body.version !== link.content_version) throw conflict;
    const markdown = text(body.markdown, 500000);
    if (!markdown) throw badRequest("Paste the content.");
    const key = `${contentPrefix(userId, link.id)}${crypto.randomUUID()}.md`;
    await env.CONTENT.put(key, markdown, { httpMetadata: { contentType: "text/markdown; charset=utf-8" } });
    const saved = await env.DB.prepare(`UPDATE links SET content_key=?,content_version=content_version+1,content_source='manual',content_state=CASE WHEN content_state='partial' AND content_source IS NOT 'preview' THEN 'partial' ELSE 'ready' END,content_error=NULL,content_reason=NULL,content_updated_at=? WHERE id=? AND user_id=? AND content_version=? AND ${linkIdle}`)
      .bind(key, new Date().toISOString(), link.id, userId, link.content_version, link.id).run();
    if (!saved.meta.changes) {
      await env.CONTENT.delete(key);
      throw conflict;
    }
    await settleAttention(env.DB, link.id, { content: "ok" });
    return libraryReply(c, { links: [link.id] });
  })
  .delete("/links/:id/lenses/:lensId", async (c) => {
    const env = c.env, userId = ownerOf(c);
    const link = await getOwnedLink(env.DB, userId, c.req.param("id"));
    if (!link) throw notFound();
    await env.DB.prepare("DELETE FROM lens_results WHERE link_id=? AND lens_id IN (SELECT id FROM lenses WHERE id=? AND user_id=?)")
      .bind(link.id, c.req.param("lensId"), userId).run();
    return libraryReply(c, { links: [link.id] });
  })
  .post("/links/:id/retry", async (c) => {
    const env = c.env, userId = ownerOf(c);
    const link = await getOwnedLink(env.DB, userId, c.req.param("id"));
    if (!link) throw notFound();
    await assertNoActiveJob(env.DB, link.id);
    const { id: batchId } = c.get("body").step === "content"
      ? await enqueue(env, userId, [link.id], "extract", undefined, { step: "content" })
      : await enqueue(env, userId, [link.id], "preview");
    return libraryReply(c, { links: [link.id], batches: [batchId] }, { batchId });
  })
  .post("/links/:id/dismiss", async (c) => {
    const userId = ownerOf(c), id = c.req.param("id");
    if (!await getOwnedLink(c.env.DB, userId, id)) throw notFound();
    await c.env.DB.prepare("UPDATE links SET attention_kind=NULL,attention_reason=NULL,attention_at=NULL WHERE id=? AND user_id=?").bind(id, userId).run();
    return libraryReply(c, { links: [id] });
  })
  .post("/links/:id/use-preview", async (c) => {
    const env = c.env, userId = ownerOf(c), id = c.req.param("id");
    const link = await readPreview(env.DB, userId, id);
    if (!link) throw notFound();
    await assertNoActiveJob(env.DB, id);
    if (link.content_key) throw badRequest("This link already has content.");
    if (link.content_state !== "failed") throw badRequest("The content hasn't failed; extract it first.");
    if (!canUsePreview(link)) throw badRequest("There is no preview to use.");
    const key = `${contentPrefix(userId, id)}${crypto.randomUUID()}-preview.md`;
    if (!await storePreview(env, key, link, { link_id: id })) throw new Error("Could not store metadata");
    try {
      const used = await usePreviewStatement(env.DB, id, key, link, `content_state='failed' AND ${linkIdle}`, id).run();
      if (!used.meta.changes) throw badRequest("The link changed meanwhile. Try again.");
    } finally { await dropUnusedPreview(env, id, key); }
    return libraryReply(c, { links: [id] });
  })
  .patch("/links/:id", async (c) => {
    const env = c.env, userId = ownerOf(c);
    const link = await getOwnedLink(env.DB, userId, c.req.param("id"));
    if (!link) throw notFound();
    await assertNoActiveJob(env.DB, link.id);
    const names = tagNames(c.get("body").tags);
    const newTags = await createsTags(env.DB, userId, names);
    await (await tagRoom(env, userId, names)).save(setTags(env.DB, userId, link.id, names, true));
    return libraryReply(c, { links: [link.id], tags: newTags });
  })
  .delete("/links/:id", async (c) => {
    const env = c.env, userId = ownerOf(c);
    const { deleted, cancelled, batches } = await deleteLinks(env, userId, [c.req.param("id")]);
    if (!deleted.length) throw notFound();
    c.executionCtx.waitUntil(deleteLinkContent(env, userId, deleted));
    return libraryReply(c, { links: deleted, batches }, { cancelled });
  });
