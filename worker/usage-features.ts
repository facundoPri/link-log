import type { FeatureUsage } from "../src/types";

// What a user does with each feature, as runs. One definition per feature says which batch kinds and metered
// services belong to it and how its runs are counted; Settings and the operators' report read them.
// Nothing here is capped: a plan's limits have their own rules for what counts, in worker/quotas.ts.
//
// `jobs` and `batches` give the runs. Usage rows (`usage_events`) carry the tokens, browser time and estimated cost of
// every provider call; those go to the operators' report only (worker/ops/usage.ts, ADR 0006).
export type UsageFeatureKey = "extract" | "content" | "lens" | "autotag" | "ocr" | "autogroup";

type FeatureDefinition = {
  key: UsageFeatureKey;
  label: string;
  /**
   * Batch kinds whose jobs are this feature's runs (a Link extracted, tagged or evaluated). They also
   * narrow the services below to calls made for those kinds. Without kinds, each call to a service of
   * the feature is a run (a browser render, an image read).
   */
  kinds: readonly string[];
  /** `usage_events.service` values whose calls belong to the feature. */
  services: readonly string[];
};

export const USAGE_FEATURES: readonly FeatureDefinition[] = [
  // The preview is read with a plain fetch and has no metered call: it is counted as runs only. A retry
  // ("Retry preview", re-extraction) is another run.
  { key: "extract", label: "Extract (preview)", kinds: ["extract", "preview"], services: [] },
  // Browser Rendering Markdown / rendered HTML. Every call counts, automatic retries included.
  { key: "content", label: "Content (browser)", kinds: [], services: ["browser-markdown", "browser-content"] },
  // Lens runs on saved Links and on open tabs.
  { key: "lens", label: "Lenses", kinds: ["lens", "browser-lens"], services: ["jev"] },
  // One run is one Link autotagged.
  { key: "autotag", label: "Autotag", kinds: ["autotag"], services: ["jev"] },
  // Images read with the vision model.
  { key: "ocr", label: "OCR (images)", kinds: [], services: ["image-ocr"] },
  { key: "autogroup", label: "Autogroup (tabs)", kinds: ["browser-autogroup"], services: ["jev"] },
];

/** Metered services that cost nothing and belong to no feature (images are fetched from public CDNs). */
export const FREE_SERVICES = ["image-fetch"];

/** Where a call to a service no feature claims is counted. */
export const OTHER = { key: "other", label: "Other" } as const;

export const featureOf = (kind: string | null, service: string) =>
  USAGE_FEATURES.find((f) => f.services.includes(service) && (!f.kinds.length || (kind !== null && f.kinds.includes(kind))));

type EventRow = { kind: string | null; service: string; calls: number };
type RunRow = { kind: string; n: number };

/** The owner's runs in [start, end), per feature. Finished calls only: a call still under way is not a run yet. */
export async function monthUsage(db: D1Database, userId: string, start: string, end: string): Promise<FeatureUsage[]> {
  const [events, jobs] = await Promise.all([
    db
      .prepare(
        `SELECT b.kind,u.service,count(*) calls FROM usage_events u LEFT JOIN batches b ON b.id=u.batch_id
         WHERE u.user_id=? AND u.status IN ('done','failed') AND u.created_at>=? AND u.created_at<?
         GROUP BY b.kind,u.service`,
      )
      .bind(userId, start, end)
      .all<EventRow>(),
    // A job that ran: running or done, or failed for any reason but cancelled while it waited.
    db
      .prepare(
        `SELECT b.kind,count(*) n FROM jobs j JOIN batches b ON b.id=j.batch_id
         WHERE b.user_id=? AND j.created_at>=? AND j.created_at<?
           AND (j.status IN ('running','done') OR (j.status='failed' AND j.step IS NOT 'Cancelled'))
         GROUP BY b.kind`,
      )
      .bind(userId, start, end)
      .all<RunRow>(),
  ]);
  const rows = new Map<string, FeatureUsage>(USAGE_FEATURES.map(({ key, label }) => [key, { key, label, runs: 0 }]));
  const other: FeatureUsage = { ...OTHER, runs: 0 };
  for (const f of USAGE_FEATURES) if (f.kinds.length) rows.get(f.key)!.runs = jobs.results.filter((r) => f.kinds.includes(r.kind)).reduce((sum, r) => sum + r.n, 0);
  for (const e of events.results) {
    if (FREE_SERVICES.includes(e.service)) continue;
    const def = featureOf(e.kind, e.service);
    if (!def?.kinds.length) (def ? rows.get(def.key)! : other).runs += e.calls;
  }
  return [...rows.values(), ...(other.runs ? [other] : [])];
}
