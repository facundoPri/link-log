import { Hono } from "hono";
import type { Job } from "../../src/types";
import { activeBatches, batchesTouching, json, libraryReply, revalidated } from "../store";
import { assertSelectionFits, enqueue, NothingToRun, cancelJob, JobFinished, cancelDependents, cancelPrerequisites, promoteWaiting, startNext } from "../jobs";
import { fillSlots, idsOf, leaveSlots, NOT_STARTED, wakeJobs } from "../slots";
import { restoredContentStateSql } from "../content-state";
import { badRequest, ownerOf, type AppContext, type AppEnv } from "../http/context";
import { ownedBatch } from "./shared";
import { openFailures } from "../open-failures";
import { DELETED_LINK, DELETED_TAB } from "../delete-links";
import { activityErrors } from "../activity-errors";

/** What the owner reads of a job. Its provider call (`jev_call`, `jev_outcome`) and its metering stay on the server (ADR 0006). */
const JOB_COLUMNS = ["id", "batch_id", "link_id", "link_title", "status", "step", "error", "result", "created_at", "completed_at", "attempt", "max_attempts", "attempt_started_at", "attempt_budget_ms", "adapter", "reason", "preview_reason"]
  .map((column) => `j.${column}`).join(",");
/**
 * A job's title: its link's, the deleted link's kept while its batch runs, its browser capture's (each falling back to
 * its URL when the title is empty), DELETED_LINK once that was forgotten (a job with neither a link nor a browser
 * target belonged to a deleted link, 0029), or DELETED_TAB once the cron blanked its tab's receipt (a target whose
 * url is '' was forgotten, FAC-359).
 */
const JOB_TITLE = `coalesce(nullif(l.title,''),nullif(j.link_title,''),nullif(bt.title,''),l.url,nullif(bt.url,''),CASE WHEN j.id IS NOT NULL AND j.link_id IS NULL AND j.target_id IS NULL THEN '${DELETED_LINK}' WHEN bt.id IS NOT NULL THEN '${DELETED_TAB}' END) title`;
// Titles come from the owner's own link or browser capture only.
const OWNED_TITLE_JOINS =
  "LEFT JOIN links l ON l.id=j.link_id AND l.user_id=?1 LEFT JOIN browser_targets bt ON bt.id=j.target_id AND bt.request_id IN (SELECT request_id FROM browser_requests WHERE user_id=?1)";

async function submit(c: AppContext, ids: string[], kind: "extract" | "autotag" | "lens", lensId?: string, retryOf?: string, mayExtract?: (id: string) => boolean) {
  const selection = mayExtract ? { mayExtract, waitUntil: (work: Promise<void>) => c.executionCtx.waitUntil(work) } : undefined;
  const { id: batchId, skipped } = await enqueue(c.env, ownerOf(c), ids, kind, lensId, {}, retryOf, selection);
  const excluded = new Set(skipped);
  return libraryReply(c, { links: ids.filter(id => !excluded.has(id)), batches: [batchId] }, { batchId, skipped });
}

/** Batches and jobs of the signed-in owner. */
export const activityRoutes = new Hono<AppEnv>()
  .post("/batches", async (c) => {
    const env = c.env, userId = ownerOf(c), body = c.get("body");
    if (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) throw badRequest("Invalid selection.");
    if (!["extract", "autotag", "lens"].includes(String(body.kind))) throw badRequest("Invalid action.");
    if (body.kind === "lens" && typeof body.lensId !== "string") throw badRequest("Pick a lens.");
    if (body.selection !== undefined && (body.kind === "autotag" || body.kind === "lens")) await assertSelectionFits(env, userId, body.kind, body.selection);
    const mayExtract = body.kind === "autotag" && body.autoTagSelection === true ? () => body.extractFirst === true : undefined;
    return submit(c, body.ids as string[], body.kind as "extract" | "autotag" | "lens", body.lensId as string | undefined, undefined, mayExtract);
  })
  .post("/batches/:id/retry", async (c) => {
    const env = c.env, userId = ownerOf(c), body = c.get("body");
    const batch = await ownedBatch(env.DB, userId, c.req.param("id"));
    if (batch.kind !== "autotag" && batch.kind !== "lens") throw badRequest("Only auto-tag and lens runs can be retried here.");
    const only = Array.isArray(body.ids) ? new Set(body.ids) : null;
    const rows = await env.DB.prepare("SELECT link_id,prerequisite_job_id FROM jobs WHERE batch_id=? AND status='failed' AND step IS NOT 'Cancelled' AND link_id IS NOT NULL")
      .bind(batch.id).all<{ link_id: string; prerequisite_job_id: string | null }>();
    const ids = rows.results.map(r => r.link_id).filter(id => !only || only.has(id));
    if (!ids.length) throw badRequest("Nothing to retry.");
    const extracted = new Set(rows.results.filter(r => r.prerequisite_job_id).map(r => r.link_id));
    // Pre-selection batches keep their original retry contract, including retries from older clients.
    const config = JSON.parse(batch.config);
    const retrySelection = batch.kind === "autotag" && config.autoTagSelection === true;
    return submit(c, ids, batch.kind, config.lens?.id, batch.id, retrySelection ? id => extracted.has(id) : undefined);
  })
  .delete("/jobs/:id", async (c) => {
    try {
      const cancelled = await cancelJob(c.env, ownerOf(c), c.req.param("id"));
      if (!cancelled) return json({ error: "The job no longer exists." }, 404);
      return libraryReply(c, { links: cancelled.linkId ? [cancelled.linkId] : [], batches: cancelled.batches }, { from: cancelled.from, dependents: cancelled.dependents });
    } catch (error) {
      if (error instanceof JobFinished) return libraryReply(c, { links: [], batches: [] }, { error: error.message }, 409);
      throw error;
    }
  })
  .delete("/batches/:id", async (c) => {
    const env = c.env, userId = ownerOf(c);
    const batch = await ownedBatch(env.DB, userId, c.req.param("id"));
    // A running extraction that has not started to use a slot has not called its provider. Cancel it atomically
    // with queued jobs. Slot acquisition and every publication require status='running'.
    const cancellable = `(status IN ('queued','waiting') OR ${NOT_STARTED})`;
    const now = new Date().toISOString();
    const results = await env.DB.batch([
      env.DB.prepare(`UPDATE jobs SET status='failed',step='Cancelled',error='Cancelled',attempt_started_at=NULL,completed_at=? WHERE batch_id=? AND ${cancellable}`).bind(now, batch.id),
      ...(batch.kind === "autotag" ? [cancelPrerequisites(env.DB, userId, batch.id, now)] : []),
      ...(batch.kind === "extract" ? [cancelDependents(env.DB, "e.batch_id=? AND e.completed_at=?", [batch.id, now], now)] : []),
      env.DB.prepare(`UPDATE links SET content_state=${restoredContentStateSql} WHERE user_id=? AND content_state='queued' AND id IN (SELECT link_id FROM jobs WHERE batch_id=? AND step='Cancelled' AND completed_at=?) AND NOT EXISTS (SELECT 1 FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.link_id=links.id AND j.status IN ('queued','running','waiting') AND b.kind='extract')`).bind(userId, batch.id, now),
      promoteWaiting(env.DB),
      ...leaveSlots(env.DB, `job_id IN (SELECT id FROM jobs WHERE step='Cancelled' AND completed_at=? AND
        (batch_id=? OR id IN (SELECT prerequisite_job_id FROM jobs WHERE batch_id=? AND step='Cancelled' AND completed_at=?)))`, [now, batch.id, batch.id, now]),
    ]);
    if (results.at(-2)!.meta.changes) await fillSlots(env);
    // Their Workflows look, find the job cancelled and end now instead of when their wait runs out.
    await wakeJobs(env, idsOf(results.at(-1)!));
    const links = await env.DB.prepare("SELECT link_id FROM jobs WHERE batch_id=? AND step='Cancelled' AND completed_at=?").bind(batch.id, now).all<{ link_id: string | null }>();
    await startNext(env, links.results.map(r => r.link_id));
    const linkIds = [...new Set(links.results.flatMap((r) => (r.link_id ? [r.link_id] : [])))];
    return libraryReply(
      c,
      { links: linkIds, batches: [...new Set([batch.id, ...(await batchesTouching(env.DB, linkIds, now))])] },
      { cancelled: results[0]!.meta.changes, dependents: batch.kind === "extract" ? results[1]!.meta.changes : 0 },
    );
  })
  // The batches with work in flight, and the ones named in `ids` (the page's own active ones) whatever their state.
  .get("/batches", async (c) => {
    if (c.req.query("active") === undefined) throw badRequest("Ask for the active batches.");
    const named = (c.req.query("ids") ?? "").split(",").filter(Boolean);
    return revalidated(c, { batches: await activeBatches(c.env, ownerOf(c), named) });
  })
  // What Activity's Needs attention lists: the failures no later batch took, across the owner's batches.
  .get("/open-failures", async (c) => revalidated(c, await openFailures(c.env, ownerOf(c))))
  .get("/batches/:id", async (c) => {
    const env = c.env, userId = ownerOf(c);
    const batch = await ownedBatch(env.DB, userId, c.req.param("id"));
    const jobs = await env.DB.prepare(`SELECT ${JOB_COLUMNS},${JOB_TITLE},CASE WHEN j.status='waiting' THEN (SELECT b.kind FROM jobs a JOIN batches b ON b.id=a.batch_id WHERE a.link_id=j.link_id AND a.status IN ('queued','running','waiting') AND a.id<>j.id ORDER BY a.status='waiting',a.created_at LIMIT 1) END waiting_for FROM jobs j ${OWNED_TITLE_JOINS} WHERE j.batch_id=?2 ORDER BY j.created_at`)
      .bind(userId, batch.id).all<Job>();
    return revalidated(c, { jobs: await activityErrors(env.DB, userId, jobs.results) });
  });
