import { jevEndpoint } from "./config";
import { errorDetail } from "./error-detail";

export const TYPESAFE_USD_PER_M_INPUT = 0.042;
export const GEMMA_USD_PER_M_INPUT = 0.10;
export const GEMMA_USD_PER_M_OUTPUT = 0.30;
/**
 * Browser Rendering, Quick Actions (the Markdown and content calls): $0.09 per browser hour, billed on browser
 * time only. Cloudflare's pricing page (developers.cloudflare.com/browser-run/pricing, updated 2026-04-21, read
 * 2026-11-01). Always the list price, never net of the plan's 10 free hours a month: a customer is charged
 * for every call whatever our own allowance or discount (FAC-168).
 */
export const BROWSER_USD_PER_HOUR = 0.09;
/**
 * The estimate for a call cut short before it reported its units (a crash, a cancel, an abandoned attempt):
 * it may still be billed, so it costs the average of the owner's last 50 finished calls to that service, or
 * everyone's when the owner has none (FAC-168). Migration 0027 applies the same estimate to older rows.
 */
const recentAverage = (owner: string) =>
  `(SELECT avg(e) FROM (SELECT p.estimated_usd e FROM usage_events p WHERE ${owner}p.service=usage_events.service AND p.status='done' AND p.estimated_usd IS NOT NULL ORDER BY p.created_at DESC LIMIT 50))`;
export const INTERRUPTED_ERROR = "Provider call interrupted before completion";
export const INTERRUPTED_USAGE = `status='failed',error='${INTERRUPTED_ERROR}',estimated_usd=coalesce(${recentAverage("p.user_id=usage_events.user_id AND ")},${recentAverage("")})`;
/**
 * Providers with nothing to price: the test provider, and images fetched from public CDNs. Their calls
 * have no estimate, which is not a gap: no alert and no log. */
export const UNBILLED_PROVIDERS = ["fixture", "public-cdn"];
/** A stored row keeps the price known when it finished: adding a rate needs a backfill migration (0027). */
export function priceUsage(u: {
  provider: string;
  input_tokens: number | null;
  output_tokens?: number | null;
  model?: string | null;
  browser_ms?: number | null;
  /** What the endpoint multiplies TypeSafe's token price by. */
  endpoint_price?: number;
}): number | null {
  if (u.provider === "cloudflare" && u.model === "@cf/google/gemma-4-26b-a4b-it")
    return u.input_tokens !== null && u.output_tokens != null
      ? (u.input_tokens * GEMMA_USD_PER_M_INPUT + u.output_tokens * GEMMA_USD_PER_M_OUTPUT) / 1e6
      : null;
  // A Browser Rendering call is billed by the time it kept the browser, not by tokens.
  if (u.provider === "cloudflare" && !u.model && u.browser_ms != null) return (u.browser_ms / 3_600_000) * BROWSER_USD_PER_HOUR;
  return u.provider === "typesafe" && u.input_tokens !== null
    ? (u.input_tokens * TYPESAFE_USD_PER_M_INPUT * (u.endpoint_price ?? 1)) / 1e6
    : null;
}
export type Meter = {
  input_tokens?: number;
  output_tokens?: number;
  browser_ms?: number;
  model?: string;
  /** The provider refused the call without running it, so nothing was billed. */
  refused?: boolean;
};
type UsageJob = { id: string; batch_id: string; link_id: string | null };
const USAGE_COLUMNS = "id,user_id,batch_id,job_id,link_id,provider,service,operation,status,rate_snapshot,created_at";
const usageValues = (id: string, job: UsageJob, provider: string, service: string, operation: string) => [
  id, job.batch_id, job.id, job.link_id, provider, service, operation, "started",
  service === "image-ocr" ? JSON.stringify({ input_usd_per_million: GEMMA_USD_PER_M_INPUT, output_usd_per_million: GEMMA_USD_PER_M_OUTPUT }) : "{}",
  new Date().toISOString(),
];
/** The usage row of a call, inserted only when `guard` (SQL with its own params) holds. */
export const guardedUsageInsert = (env: Env, id: string, job: UsageJob, provider: string, service: string, operation: string, guard: string, params: unknown[]) =>
  env.DB.prepare(`INSERT INTO usage_events(${USAGE_COLUMNS}) SELECT ?,user_id,?,?,?,?,?,?,?,?,? FROM batches WHERE id=? AND (${guard})`)
    .bind(...usageValues(id, job, provider, service, operation), job.batch_id, ...params);
/**
 * Settles a usage row. It never throws: the call's own outcome matters more than its metering, and a failed
 * write is logged (recovery marks a row left 'started' as interrupted).
 */
export async function finishUsage(env: Env, id: string, started: number, provider: string, meter: Meter, error: string | null) {
  const cost = meter.refused ? 0 : priceUsage({
    provider,
    input_tokens: meter.input_tokens ?? null,
    output_tokens: meter.output_tokens ?? null,
    model: meter.model ?? null,
    browser_ms: meter.browser_ms ?? null,
    endpoint_price: jevEndpoint(env)?.price,
  });
  // An unpriced call is a pricing gap (a missing rate, a failure without units) to fix. Its alert comes from the stored
  // row (checkUnpriced in worker/alerts.ts), as does that of a call cut short, which never gets here.
  if (cost === null && !UNBILLED_PROVIDERS.includes(provider)) console.error(JSON.stringify({ event: "usage_unpriced", usage_id: id, provider, model: meter.model ?? null, status: error ? "failed" : "done" }));
  try {
    await env.DB.prepare(
      "UPDATE usage_events SET status=?,model=?,input_tokens=?,output_tokens=?,browser_ms=?,estimated_usd=?,duration_ms=?,error=? WHERE id=?",
    )
      .bind(
        error ? "failed" : "done",
        meter.model ?? null,
        meter.input_tokens ?? null,
        meter.output_tokens ?? null,
        meter.browser_ms ?? null,
        cost,
        Date.now() - started,
        error,
        id,
      )
      .run();
  } catch (e) {
    console.error(JSON.stringify({ event: "usage_finalize_failed", usage_id: id, provider, status: error ? "failed" : "done", input_tokens: meter.input_tokens ?? null, output_tokens: meter.output_tokens ?? null, detail: errorDetail(e) }));
  }
}
export async function measured<T>(
  env: Env,
  job: UsageJob,
  service: string,
  provider: string,
  operation: string,
  fn: (meter: Meter) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const id = crypto.randomUUID(),
    started = Date.now(),
    meter: Meter = {};
  await guardedUsageInsert(env, id, job, provider, service, operation, "1", [])
    .run();
  let error: string | null = null;
  try {
    const result = await fn(meter);
    // An attempt abandoned at its time budget stays failed even if the provider answers later.
    if (signal?.aborted) throw new Error("The attempt timed out before the provider answered.");
    return result;
  } catch (e) {
    error = e instanceof Error ? e.message : "Provider failed";
    throw e;
  } finally {
    await finishUsage(env, id, started, provider, meter, error);
  }
}
