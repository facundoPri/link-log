// Fixed-window counters in D1. One UPSERT decides and increments atomically, so concurrent
// requests in different isolates cannot all pass a stale read.
export type Limit = { window: number; max: number };

/** Which quota ran out; clients back off per quota. */
export type QuotaCode = "links" | "writes" | "transcripts" | "lookups" | "feedback" | "mcp";

/** Seconds until the fixed window containing `now` resets (at least 1, for a Retry-After header). */
const retryAfter = (limit: Limit, now = Date.now()) =>
  Math.max(1, Math.ceil((Math.floor(now / 1000 / limit.window) + 1) * limit.window - now / 1000));

export const LIMITS = {
  /** Auth emails per recipient address (hashed key). */
  emailPerRecipient: { window: 3600, max: 5 },
  /** Links a user may create (single add + import) per hour. */
  linksPerUser: { window: 3600, max: 500 },
  /** Writes per user per minute across the private and public API. */
  writesPerUser: { window: 60, max: 120 },
  /** Saved-URL lookups (`POST /api/links/lookup`, a read) per user per minute, instead of the write quota. */
  lookupsPerUser: { window: 60, max: 60 },
  /** Requests to the MCP server per user per minute, searches included. Saving also counts as a write. */
  mcpPerUser: { window: 60, max: 120 },
  /** YouTube transcripts Browser may fetch for a user per hour. Only a cache miss asks YouTube, so only a miss counts. */
  youtubeTranscriptsPerUser: { window: 3600, max: 60 },
  /** Times a user may start adding Linklog to Slack per hour. */
  slackInstallsPerUser: { window: 3600, max: 20 },
  /** Attempts to delete one's own account per minute, instead of the write quota: a busy integration never blocks it. */
  accountDeletesPerUser: { window: 60, max: 10 },
  /** Feedback reports a user may send per hour. */
  feedbackPerUser: { window: 3600, max: 5 },
  /** Public issues authors may open from their feedback per day: each user, and everyone together. An operator's don't count. */
  feedbackIssuesPerUser: { window: 86_400, max: 3 },
  feedbackIssues: { window: 86_400, max: 20 },
} satisfies Record<string, Limit>;

/** Auth emails to everyone per UTC day. The maximum is configuration (`AUTH_EMAIL_DAILY_LIMIT`). */
export const emailsPerDay = (max: number) => ({ key: "email:day", limit: { window: 86_400, max } satisfies Limit });

export async function consume(db: D1Database, key: string, limit: Limit, cost = 1, now = Date.now()) {
  if (cost > limit.max) return false;
  const windowStart = Math.floor(now / 1000 / limit.window) * limit.window;
  const row = await db
    .prepare(
      `INSERT INTO app_rate_limits(key,window_start,count) VALUES(?,?,?)
       ON CONFLICT(key) DO UPDATE SET
         count=CASE WHEN app_rate_limits.window_start=excluded.window_start THEN app_rate_limits.count+excluded.count ELSE excluded.count END,
         window_start=excluded.window_start
       WHERE app_rate_limits.window_start<>excluded.window_start OR app_rate_limits.count+excluded.count<=?
       RETURNING count`,
    )
    .bind(key, windowStart, cost, limit.max)
    .first<{ count: number }>();
  return row !== null;
}

/** What a key has taken from a quota in the current window, and when that window ends. Read-only. */
export async function windowUsage(db: D1Database, key: string, limit: Limit, now = Date.now()) {
  const windowStart = Math.floor(now / 1000 / limit.window) * limit.window;
  const row = await db.prepare("SELECT count FROM app_rate_limits WHERE key=? AND window_start=?").bind(key, windowStart).first<{ count: number }>();
  return { used: row?.count ?? 0, max: limit.max, windowSeconds: limit.window, resetsAt: new Date((windowStart + limit.window) * 1000).toISOString() };
}

/** Quota taken up front for an operation; `release` gives back what it did not use. */
export type Charge = {
  /** Gives back `cost` from every quota (default: everything taken). */
  release(cost?: number): Promise<void>;
};

/**
 * Takes every quota or none (earlier ones are given back if a later one is exhausted). The
 * refund targets the same fixed window, so a rollover never inflates the next window.
 */
async function tryCharge(db: D1Database, items: { key: string; limit: Limit; cost: number; code?: QuotaCode }[], now = Date.now()): Promise<{ charge: Charge } | { exhausted: { code?: QuotaCode; retryAfter: number } }> {
  const taken: typeof items = [];
  const release = async (cost?: number) => {
    for (const item of taken) {
      const wanted = cost ?? item.cost;
      const amount = Math.min(wanted, item.cost);
      if (amount <= 0) continue;
      const windowStart = Math.floor(now / 1000 / item.limit.window) * item.limit.window;
      await db
        .prepare("UPDATE app_rate_limits SET count=max(count-?,0) WHERE key=? AND window_start=?")
        .bind(amount, item.key, windowStart)
        .run();
    }
  };
  for (const item of items) {
    if (item.cost <= 0) continue;
    if (!(await consume(db, item.key, item.limit, item.cost, now))) {
      await release();
      return { exhausted: { code: item.code, retryAfter: retryAfter(item.limit, now) } };
    }
    taken.push(item);
  }
  return { charge: { release } };
}

/** Like `tryCharge`, but a refusal throws the 429 (`LimitError`) naming the exhausted quota. */
export async function chargeOrThrow(db: D1Database, items: { key: string; limit: Limit; cost: number; code?: QuotaCode }[], message?: string, now = Date.now()) {
  const result = await tryCharge(db, items, now);
  if ("exhausted" in result) throw new LimitError(message, result.exhausted.code, result.exhausted.retryAfter);
  return result.charge;
}

/** Like `tryCharge`, for callers that only need to know whether the quotas were taken. */
export async function charge(db: D1Database, items: { key: string; limit: Limit; cost: number }[], now = Date.now()) {
  const result = await tryCharge(db, items, now);
  return "charge" in result ? result.charge : null;
}

export async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A quota refused the request: answers 429 with the quota's `code` and a `Retry-After` header. */
export class LimitError extends Error {
  constructor(
    message = "Too many requests. Try again later.",
    readonly code?: QuotaCode,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}
