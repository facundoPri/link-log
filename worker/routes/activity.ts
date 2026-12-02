import { Hono } from "hono";
import type { Job, JobUsage, UsageEvent } from "../../src/types";
import { activeBatches, batchesTouching, json, libraryReply, revalidated } from "../store";
import { enqueue, NothingToRun, cancelJob, JobFinished, cancelDependents, promoteWaiting, startNext } from "../jobs";
import { restoredContentStateSql } from "../content-state";
import { AI_UNKNOWN_COST_CALLS, AI_USD, OCR_USAGE_COLUMNS } from "../usage";
import { badRequest, ownerOf, type AppEnv } from "../http/context";
import { ownedBatch } from "./shared";
import { DELETED_LINK, DELETED_TAB } from "../delete-links";

type JobUsageRow = {
  job_id: string;
  input_tokens: number | null;
  output_tokens: number | null;
  browser_ms: number | null;
  duration_ms: number | null;
  model: string | null;
  usd: number | null;
  unknown_cost_calls: number;
  ocr_images: number;
  ocr_input_tokens: number | null;
  ocr_output_tokens: number | null;
  ocr_model: string | null;
};
type UsageTotalsRow = {
  input_tokens: number | null;
  output_tokens: number | null;
  browser_ms: number | null;
  calls: number;
  usd: number | null;
  unknown_cost_calls: number;
};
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

/** Batches, jobs and usage of the signed-in owner. */
export const activityRoutes = new Hono<AppEnv>()
  .post("/batches", async (c) => {
    const env = c.env, userId = ownerOf(c), body = c.get("body");
    if (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) throw badRequest("Invalid selection.");
    if (!["extract", "autotag", "lens"].includes(String(body.kind))) throw badRequest("Invalid action.");
    if (body.kind === "lens" && typeof body.lensId !== "string") throw badRequest("Pick a lens.");
    const { id: batchId, skipped } = await enqueue(env, userId, body.ids as string[], body.kind as "extract" | "autotag" | "lens", body.lensId as string | undefined);
    const queued = (body.ids as string[]).filter((id) => !skipped.includes(id));
    return libraryReply(c, { links: queued, batches: [batchId] }, { batchId, skipped });
  })
  .post("/batches/:id/retry", async (c) => {
    const env = c.env, userId = ownerOf(c), body = c.get("body");
    const batch = await ownedBatch(env.DB, userId, c.req.param("id"));
    if (batch.kind !== "autotag" && batch.kind !== "lens") throw badRequest("Only auto-tag and lens runs can be retried here.");
    const only = Array.isArray(body.ids) ? body.ids : null;
    const rows = await env.DB.prepare("SELECT DISTINCT link_id FROM jobs WHERE batch_id=? AND status='failed' AND step<>'Cancelled' AND link_id IS NOT NULL").bind(batch.id).all<{ link_id: string }>();
    const ids = rows.results.map(r => r.link_id).filter(id => !only || only.includes(id));
    if (!ids.length) throw badRequest("Nothing to retry.");
    const { id: batchId, skipped } = await enqueue(env, userId, ids, batch.kind, JSON.parse(batch.config).lens?.id, {}, batch.id);
    return libraryReply(c, { links: ids.filter((id) => !skipped.includes(id)), batches: [batchId] }, { batchId, skipped });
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
    // A running extraction waiting for capacity has not called its provider. Cancel it atomically
    // with queued jobs. Slot acquisition and every publication require status='running'.
    const cancellable = "(status IN ('queued','waiting') OR (status='running' AND step='Waiting for Browser slot' AND NOT EXISTS (SELECT 1 FROM provider_leases WHERE job_id=jobs.id)))";
    const now = new Date().toISOString();
    const results = await env.DB.batch([
      env.DB.prepare(`UPDATE jobs SET status='failed',step='Cancelled',error='Cancelled',attempt_started_at=NULL,completed_at=? WHERE batch_id=? AND ${cancellable}`).bind(now, batch.id),
      ...(batch.kind === "extract" ? [cancelDependents(env.DB, "e.batch_id=? AND e.completed_at=?", [batch.id, now], now)] : []),
      env.DB.prepare(`UPDATE links SET content_state=${restoredContentStateSql} WHERE user_id=? AND content_state='queued' AND id IN (SELECT link_id FROM jobs WHERE batch_id=? AND step='Cancelled' AND completed_at=?) AND NOT EXISTS (SELECT 1 FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.link_id=links.id AND j.status IN ('queued','running','waiting') AND b.kind='extract')`).bind(userId, batch.id, now),
      promoteWaiting(env.DB),
    ]);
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
  .get("/batches/:id", async (c) => {
    const env = c.env, userId = ownerOf(c);
    const batch = await ownedBatch(env.DB, userId, c.req.param("id"));
    const [jobs, usage] = await Promise.all([
      env.DB.prepare(`SELECT j.*,${JOB_TITLE},CASE WHEN j.status='waiting' THEN (SELECT b.kind FROM jobs a JOIN batches b ON b.id=a.batch_id WHERE a.link_id=j.link_id AND a.status IN ('queued','running','waiting') AND a.id<>j.id ORDER BY a.status='waiting',a.created_at LIMIT 1) END waiting_for FROM jobs j ${OWNED_TITLE_JOINS} WHERE j.batch_id=?2 ORDER BY j.created_at`)
        .bind(userId, batch.id).all<Job>(),
      env.DB.prepare(
        `SELECT job_id,sum(input_tokens) input_tokens,sum(output_tokens) output_tokens,sum(browser_ms) browser_ms,sum(duration_ms) duration_ms,max(model) model,${AI_USD} usd,${AI_UNKNOWN_COST_CALLS} unknown_cost_calls,${OCR_USAGE_COLUMNS} FROM usage_events WHERE user_id=? AND batch_id=? AND status IN ('done','failed') GROUP BY job_id`,
      ).bind(userId, batch.id).all<JobUsageRow>(),
    ]);
    const byJob = new Map<string, JobUsage>();
    for (const row of usage.results) {
      let u = byJob.get(row.job_id);
      if (!u)
        byJob.set(row.job_id, (u = { input_tokens: 0, output_tokens: 0, browser_ms: 0, duration_ms: 0, model: row.model, usd: null, unknown_cost_calls: 0, ocr: null }));
      u.input_tokens += row.input_tokens ?? 0;
      u.output_tokens += row.output_tokens ?? 0;
      u.browser_ms += row.browser_ms ?? 0;
      u.duration_ms += row.duration_ms ?? 0;
      u.model ??= row.model;
      if (row.usd !== null) u.usd = (u.usd ?? 0) + row.usd;
      u.unknown_cost_calls += row.unknown_cost_calls;
      if (row.ocr_images)
        u.ocr = {
          images: row.ocr_images,
          input_tokens: row.ocr_input_tokens ?? 0,
          output_tokens: row.ocr_output_tokens ?? 0,
          model: row.ocr_model,
        };
    }
    return revalidated(c, { jobs: jobs.results.map((j) => ({ ...j, usage: byJob.get(j.id) ?? null })) });
  })
  .get("/usage", async (c) => {
    const env = c.env, userId = ownerOf(c);
    const [events, grouped] = await Promise.all([
      env.DB.prepare(
        `SELECT u.id,u.batch_id,u.job_id,u.link_id,u.provider,u.service,u.model,u.operation,u.status,u.input_tokens,u.output_tokens,u.browser_ms,u.estimated_usd,u.rate_snapshot,u.created_at,u.duration_ms,u.error,${JOB_TITLE} FROM usage_events u LEFT JOIN jobs j ON j.id=u.job_id ${OWNED_TITLE_JOINS.replace("l.id=j.link_id", "l.id=u.link_id")} WHERE u.user_id=?1 ORDER BY u.created_at DESC LIMIT 1000`,
      ).bind(userId).all<UsageEvent>(),
      env.DB.prepare(
        `SELECT sum(input_tokens) input_tokens,sum(output_tokens) output_tokens,sum(browser_ms) browser_ms,count(*) calls,${AI_USD} usd,${AI_UNKNOWN_COST_CALLS} unknown_cost_calls FROM usage_events WHERE user_id=? AND status IN ('done','failed')`,
      ).bind(userId).all<UsageTotalsRow>(),
    ]);
    const totals = { usd: null as number | null, input_tokens: 0, output_tokens: 0, browser_ms: 0, calls: 0, unknown_cost_calls: 0 };
    for (const row of grouped.results) {
      totals.input_tokens += row.input_tokens ?? 0;
      totals.output_tokens += row.output_tokens ?? 0;
      totals.browser_ms += row.browser_ms ?? 0;
      totals.calls += row.calls;
      totals.unknown_cost_calls += row.unknown_cost_calls ?? 0;
      if (row.usd !== null) totals.usd = (totals.usd ?? 0) + row.usd;
    }
    return json({
      // Only an AI call shows its dollars; a rendering, OCR or fetch call keeps its units and no amount.
      events: events.results.map((e) => {
        const amount = e.service === "jev" ? e.estimated_usd : null;
        return { ...e, estimated_usd: amount, usd: e.status === "done" || e.status === "failed" ? amount : null };
      }),
      totals,
    });
  });
