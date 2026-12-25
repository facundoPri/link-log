import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { browserHandlers, handlers, type Pool } from "./handlers";
import { loadTarget } from "./handlers/browser";
import { legacyPostShell, preservedContentStateSql } from "./content-state";
import { accountStop, contentMissing, promoteWaiting, startNext, type Config, type JobRow } from "./jobs";
import type { Link } from "../src/types";

import { sendNotices } from "./alert-notices";
import { jobFailureAlert } from "./alerts";
import { SLOT_EVENT, SLOT_RECHECK, releaseSlot, takeSlot } from "./slots";
import { contentPrefix } from "./store";
import { contentFailureAttentionSql } from "./attention";
import { canUsePreview, dropUnusedPreview, readPreview, storePreview, usePreviewStatement } from "./preview-content";
import { adapterMessage, classify, logResidualFailure, LinkFailure } from "./failures";
import { JevFailure } from "./ai/jev";
import { INTERRUPTED_USAGE } from "./usage";
import { logJevBatchProgress, logJevJobStarted } from "./jev-metrics";
import { parseBatchKind, type BatchKind } from "./job-routing";

export type LoadedJob = JobRow & { kind: BatchKind; config: string; user_id: string };
/**
 * Resolves the job owner from the persisted batch and loads its link or browser capture only for
 * that owner. Exported for tests: a job whose target belongs to someone else, or whose batch has
 * no owner, never runs.
 */
export async function loadOwnedJob(db: D1Database, jobId: string) {
  const row = await db.prepare(
    "SELECT j.*,b.kind,b.config,b.user_id FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE j.id=?",
  )
    .bind(jobId)
    .first<JobRow & { kind: string; config: string; user_id: string | null }>();
  if (!row) throw new Error("The job no longer exists.");
  if (!row.user_id) throw new Error("The job has no owner.");
  if (row.status !== "queued")
    throw new Error("The job was cancelled before it started.");
  // A job targets either a saved link or a browser capture, never both.
  const link = row.link_id
    ? await db.prepare("SELECT * FROM links WHERE id=? AND user_id=?")
        .bind(row.link_id, row.user_id)
        .first<Link>()
    : null;
  const target = row.target_id ? await loadTarget(db, row.target_id, row.user_id) : null;
  if (!link && !target)
    throw new Error(row.target_id ? "The browser capture no longer exists." : "The link no longer exists.");
  const job: LoadedJob = { ...row, user_id: row.user_id, kind: parseBatchKind(row.kind) };
  return { job, link, target };
}


export class LinkWorkflow extends WorkflowEntrypoint<Env, { id: string }> {
  override async run(event: WorkflowEvent<{ id: string }>, step: WorkflowStep) {
    const env = this.env;
    const data = await step.do("load-job", async () => {
      const { job: row, link, target } = await loadOwnedJob(env.DB, event.payload.id);
      const started = await env.DB.prepare(
        "UPDATE jobs SET status='running',step='Preparing content' WHERE id=? AND status='queued'",
      )
        .bind(row.id)
        .run();
      // Cancelled between the read and the start.
      if (!started.meta.changes) throw new Error("The job was cancelled before it started.");
      logJevJobStarted(row);
      return { job: row, link, target };
    });
    const { job, link, target } = data;
    const progress: { preview?: "ok" | "failed" } = {};
    let stoppedLinks: (string | null)[] = [];
    let failed = false;
    let pool: Pool | null = null;
    // The step names differ from the ones of the Workflows that polled for a slot, so one of those that continues on
    // this code looks for itself instead of reading an old answer.
    const acquire = async (wanted: Pool | null) => {
      if (!wanted) return;
      pool = wanted;
      for (let look = 0; ; look++) {
        const slot = await step.do(`take-slot-${look}`, () => takeSlot(env, wanted, job.id));
        if (slot === "held") return;
        if (slot === "gone") throw new Error("The job is no longer running.");
        try {
          // An event sent before this line is kept until it gets here, so a slot freed since the look is not missed.
          await step.waitForEvent(`slot-ready-${look}`, { type: SLOT_EVENT, timeout: SLOT_RECHECK });
        } catch {
          // The wait ran out. If it failed at once instead, this keeps the next look from coming in a tight loop.
          await step.sleep(`slot-recheck-${look}`, "2 seconds");
        }
      }
    };
    try {
      const config = JSON.parse(job.config) as Config;
      if (target) {
        const handler = browserHandlers[job.kind];
        if (!handler) throw new Error(`No handler for job kind "${job.kind}".`);
        const ctx = { env, step, job, target, config };
        await acquire(handler.pool(ctx));
        await handler.run(ctx);
      } else {
        const handler = handlers[job.kind];
        if (!handler) throw new Error(`No handler for job kind "${job.kind}".`);
        const ctx = { env, step, job, link: link!, config, progress };
        const wanted = handler.pool(ctx);
        // Jev that waited for an extraction which ended without content fails here, free: no slot, no provider
        // call, no Needs attention, and no extraction started on its behalf.
        if (wanted === "jev" && !link!.content_key) throw new Error(contentMissing);
        await acquire(wanted);
        await handler.run(ctx);
      }
      await step.do("complete", async () => {
        await env.DB.prepare(`UPDATE usage_events SET ${INTERRUPTED_USAGE},duration_ms=?-strftime('%s',created_at)*1000 WHERE job_id=? AND status='started'`)
          .bind(Date.now(), job.id).run();
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE jobs SET status='done',step='Done',completed_at=? WHERE id=? AND status='running'",
          ).bind(new Date().toISOString(), job.id),
          ...(job.link_id ? [promoteWaiting(env.DB, job.link_id)] : []),
        ]);
        await logJevBatchProgress(env, job);
      });
    } catch (error) {
      failed = true;
      stoppedLinks = await step.do("record-failure", { retries: { limit: 5, delay: "2 seconds", backoff: "exponential" } }, async () => {
        await env.DB.prepare(`UPDATE usage_events SET ${INTERRUPTED_USAGE} WHERE job_id=? AND status='started'`).bind(job.id).run();
        const raw = error instanceof Error ? error.message : "Could not process";
        // Extraction shows a plain reason, or an adapter message written for users; raw detail goes to the logs.
        const failure = (job.kind === "extract" || job.kind === "preview") && link ? classify(error) : null;
        if (failure && !(error instanceof LinkFailure))
          await logResidualFailure(env, failure, { link_id: link!.id, job_id: job.id, url: link!.url });
        const jev = error instanceof JevFailure ? error : null;
        const reason = failure?.reason ?? jev?.reason ?? null;
        const message = failure ? (adapterMessage(raw) ?? failure.message) : raw;
        // One transaction: the job's terminal status, the link's failure and its Needs attention. Every write is
        // guarded by the job still running, so a repeated callback finishes an unfinished settlement while a
        // cancelled or interrupted job (already settled elsewhere) is left alone.
        const running = "EXISTS (SELECT 1 FROM jobs WHERE id=? AND status='running')";
        const statements: D1PreparedStatement[] = [];
        // A final content failure with no valid content uses genuine title/description metadata automatically.
        // The text is stored first under this job's key; it only becomes the content if the same transaction
        // still finds the job running and the row without content and with that same metadata.
        // Anything that ends extraction for good without content (a login wall too) settles here.
        const fallbackKey = `${contentPrefix(job.user_id, link?.id ?? "")}${job.id}-preview.md`;
        let usedPreview = false;
        // The preview axis is owned by save-preview: a preview that never ran stays neutral.
        if (job.kind === "extract" && link) {
          const set = contentFailureAttentionSql(reason, progress.preview === "ok");
          const previousState = await legacyPostShell(env, link).catch(() => true)
            ? "'partial'" : preservedContentStateSql("failed");
          statements.push(env.DB.prepare(
            `UPDATE links SET content_state=${previousState},content_error=?,content_reason=?,${set.sql} WHERE id=? AND ${running}`,
          ).bind(message, reason, ...set.params, link!.id, job.id));
          const preview = await readPreview(env.DB, job.user_id, link.id);
          // The fallback is optional: if its text can't be stored, the original failure still settles as usual.
          if (preview && canUsePreview(preview) && await storePreview(env, fallbackKey, preview, { link_id: link.id, job_id: job.id })) {
            statements.push(usePreviewStatement(env.DB, link.id, fallbackKey, preview, running, job.id));
            usedPreview = true;
          }
        }
        // Activity keeps the original failure; the step notes when the preview was used instead.
        // Jev, lens and browser failures never put a link in Needs attention.
        const failedStep = job.kind === "extract" || job.kind === "preview" ? "'Needs attention'" : "'Failed'";
        const now = new Date().toISOString();
        statements.push(...jobFailureAlert(env.DB, { id: job.id, from: ["running"], reason, message, now }), env.DB.prepare(
          `UPDATE jobs SET status='failed',step=${usedPreview ? `CASE WHEN EXISTS (SELECT 1 FROM links WHERE id=? AND content_key=?) THEN 'Used the preview' ELSE ${failedStep} END` : failedStep},error=?,reason=?,completed_at=? WHERE id=? AND status='running'`,
        ).bind(...(usedPreview ? [link!.id, fallbackKey] : []), message, reason, now, job.id));
        // The link's next waiting job starts in the same transaction that settles this one.
        if (job.link_id) statements.push(promoteWaiting(env.DB, job.link_id));
        // Jev refused the account: the rest of the batch would fail the same way, so it stops without calling.
        // Running jobs see this job's reason before they send (see judge).
        let stopped: (string | null)[] = [];
        if (jev?.reason === "account") {
          const stop = await accountStop({ db: env.DB, job, now, httpStatus: jev.detail.http_status ?? null });
          stopped = stop.links;
          statements.push(...stop.statements);
        }
        try {
          await env.DB.batch(statements);
        } finally {
          if (usedPreview) await dropUnusedPreview(env, link!.id, fallbackKey);
        }
        await logJevBatchProgress(env, job);
        return stopped;
      });
    } finally {
      const used = pool;
      if (used) await step.do("release-provider-slot", () => releaseSlot(env, used, job.id));
      const next = [job.link_id, ...stoppedLinks];
      if (next.some(Boolean)) await step.do("start-next", () => startNext(env, next));
      // Last, so a slow destination holds neither the slot nor the link's next job.
      if (failed) await step.do("alert-notices", () => sendNotices(env));
    }
  }
}
