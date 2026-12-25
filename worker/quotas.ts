// What an account used of its plan's limits, and the refusal when something does not fit (ADR 0013).
//
// There is no counter. A job that counts carries its month and limit in `jobs.quota_key`, and what is used is how many
// jobs carry it. So a queued job already holds its unit, and one that fails or is cancelled gives it back by being
// failed, whoever ended it: nothing here has to run. A saved link counts whatever happens to its extraction or to the
// link, because the job outlives both (ADR 0003). Deleting jobs would give quota back.
//
// Whatever is about to count is written first and checked last, in the same D1 transaction (`overLimit`), so requests at
// the same time can't pass a limit together.
import type { PlanLimit, PlanLimitKey, PlanUsage } from "../src/types";
import { HttpError } from "./http/context";
import type { BatchKind } from "./job-routing";
import { PLANS, planAt, planLimitsOn, type Meter, type Period, type PlanId, type PlanRow } from "./plans";

/** An account's plan and current month. */
export type Quota = { userId: string; plan: PlanId; period: Period };

/** Null while plan limits are off: the caller then counts and refuses nothing. */
export async function quotaOf(env: Env, userId: string, now = Date.now()): Promise<Quota | null> {
  if (!planLimitsOn(env)) return null;
  const row = await env.DB.prepare("SELECT plan,started_at,ends_at FROM user_plans WHERE user_id=?").bind(userId).first<PlanRow>();
  const { id, period } = planAt(row, now);
  return { userId, plan: id, period };
}

/**
 * The limit a run of this kind uses, if any. `extract` is not here: a link counts when it is saved, not when it is read.
 * A tab Autogroup asks about is one lens evaluation: it is the same call, with the groups as options.
 */
export const METER_OF: Partial<Record<BatchKind, Meter>> = { autotag: "autotags", lens: "lenses", "browser-lens": "lenses", "browser-autogroup": "lenses" };

export const meterKey = (userId: string, meter: Meter, period: Period) => `${userId}:${meter}:${new Date(period.start).toISOString()}`;
/** The `jobs.quota_key` of a job that counts against `meter`. Null: it counts against nothing. */
export const quotaKey = (quota: Quota | null, meter: Meter | undefined) => (quota && meter ? meterKey(quota.userId, meter, quota.period) : null);

const USED: Record<Meter, string> = {
  links: "(SELECT count(*) FROM jobs WHERE quota_key=?)",
  autotags: "(SELECT count(*) FROM jobs WHERE quota_key=? AND status<>'failed')",
  lenses: "(SELECT count(*) FROM jobs WHERE quota_key=? AND status<>'failed')",
};
const SAVED = "(SELECT count(*) FROM links WHERE user_id=?)";
const TAGS = "(SELECT count(*) FROM tags WHERE user_id=?)";

/**
 * The last statement of the transaction that inserts a batch's jobs. When they pass the limit it breaks a NOT NULL
 * constraint on purpose, the only way a D1 batch can undo itself. A batch that inserted no counted job never fails.
 * The `+` keeps SQLite on the batch's own index: by `quota_key` it would walk the whole month again.
 */
export function overLimit(db: D1Database, quota: Quota, meter: Meter, batchId: string) {
  const { monthly, savedLinks } = PLANS[quota.plan], key = quotaKey(quota, meter)!;
  return db
    .prepare(`UPDATE jobs SET status=NULL WHERE batch_id=? AND +quota_key=? AND (${USED[meter]}>?${meter === "links" ? ` OR ${SAVED}>?` : ""})`)
    .bind(batchId, key, key, monthly[meter], ...(meter === "links" ? [quota.userId, savedLinks] : []));
}
const undone = (error: unknown) => /NOT NULL constraint failed: (jobs\.status|tags\.name)/.test(String(error));

/** What to throw when that transaction failed: the refusal if `overLimit` undid it, or else the error itself. */
export async function refusal(env: Env, error: unknown, quota: Quota | null, meter: Meter | undefined, needed: number) {
  if (!quota || !meter || !undone(error)) return error;
  const usage = await usageOf(env.DB, quota);
  const full = meter === "links" && usage.links.used + needed <= usage.links.max;
  return new PlanLimitError(quota, full ? "saved" : meter, usage[full ? "saved" : meter].used, needed);
}

/** Refuses `needed` units that don't fit, for work that starts in more than one request. */
export async function assertRoom(env: Env, quota: Quota, meter: Meter, needed: number) {
  const { used, max } = (await usageOf(env.DB, quota))[meter];
  if (used + needed > max) throw new PlanLimitError(quota, meter, used, needed);
}

type Amount = { used: number; max: number };
async function usageOf(db: D1Database, quota: Quota): Promise<Record<PlanLimitKey, Amount>> {
  const { userId, plan } = quota, { monthly, savedLinks, tags } = PLANS[plan];
  const used = await db
    .prepare(`SELECT ${USED.links} links,${SAVED} saved,${USED.autotags} autotags,${USED.lenses} lenses,${TAGS} tags`)
    .bind(quotaKey(quota, "links"), userId, quotaKey(quota, "autotags"), quotaKey(quota, "lenses"), userId)
    .first<Record<PlanLimitKey, number>>();
  return {
    links: { used: used!.links, max: monthly.links },
    saved: { used: used!.saved, max: savedLinks },
    autotags: { used: used!.autotags, max: monthly.autotags },
    lenses: { used: used!.lenses, max: monthly.lenses },
    tags: { used: used!.tags, max: tags },
  };
}

/** What Settings > Usage shows of the plan. Undefined while plan limits are off. */
export async function planUsage(env: Env, userId: string): Promise<PlanUsage | undefined> {
  const quota = await quotaOf(env, userId);
  if (!quota) return undefined;
  const usage = await usageOf(env.DB, quota);
  const limits = (["links", "saved", "autotags", "lenses", "tags"] as const).map((meter) => ({ meter, ...usage[meter] }));
  return { id: quota.plan, name: PLANS[quota.plan].name, resetsAt: new Date(quota.period.end).toISOString(), limits };
}

/** An auto-tag evaluates every tag, so it runs only with as many as the plan allows (they may be left from a larger one). */
export function assertTagsToRun(quota: Quota, tags: number) {
  const { tags: max } = PLANS[quota.plan];
  if (tags > max) throw new PlanLimitError(quota, "tags", tags, tags - max, `Your plan auto-tags with up to ${max} tags and you have ${tags}. Delete some, then run it again. Nothing was started.`);
}

/**
 * Checks, before anything else is saved, that the plan has room for the names that are not tags yet. `save` then runs
 * the statements that create them, and undoes them if other tags took the room meanwhile. `linksSaved`: the links they
 * came with are already in the library by then, and the refusal has to say so.
 */
export async function tagRoom(env: Env, userId: string, names: string[]) {
  const quota = names.length ? await quotaOf(env, userId) : null;
  if (!quota) return { save: async (statements: D1PreparedStatement[], _options?: { linksSaved?: boolean }) => void (statements.length && (await env.DB.batch(statements))) };
  const { tags: max } = PLANS[quota.plan], list = JSON.stringify(names);
  const read = async () =>
    (await env.DB.prepare(`SELECT ${TAGS} used,(SELECT count(*) FROM tags WHERE user_id=? AND name IN (SELECT value FROM json_each(?))) known`)
      .bind(userId, userId, list).first<{ used: number; known: number }>())!;
  const { used, known } = await read();
  const created = names.length - known;
  if (created && used + created > max) throw new PlanLimitError(quota, "tags", used, created);
  return {
    save: async (statements: D1PreparedStatement[], { linksSaved = false } = {}) => {
      if (!statements.length) return;
      const guard = env.DB.prepare(`UPDATE tags SET name=NULL WHERE user_id=? AND name IN (SELECT value FROM json_each(?)) AND ${TAGS}>?`).bind(userId, list, userId, max);
      try {
        await env.DB.batch(created ? [...statements, guard] : statements);
      } catch (error) {
        if (!undone(error)) throw error;
        const { used } = await read();
        throw new PlanLimitError(quota, "tags", used, created, linksSaved ? `The links were saved, but not these tags: your plan keeps up to ${max} tags and this would make ${used + created}.` : undefined);
      }
    },
  };
}

const when = new Intl.DateTimeFormat("en", { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });
const num = (n: number) => n.toLocaleString("en");
const count = (n: number, one: string) => `${num(n)} ${n === 1 ? one : `${one}s`}`;
const UNIT = { links: "new link", autotags: "auto-tag", lenses: "lens evaluation" };

function explain(key: PlanLimitKey, { max, left, needed }: PlanLimit, resets: string) {
  if (key === "tags") return `Your plan keeps up to ${max} tags and this would make ${max - left + needed}. Delete some first. Nothing was saved.`;
  if (key === "saved")
    return left
      ? `Your library has room for ${count(left, "more link")} on your plan and this adds ${num(needed)}. Nothing was saved.`
      : `Your library is full: your plan keeps up to ${num(max)} links. Delete some to save new ones. Nothing was saved.`;
  const nothing = key === "links" ? "Nothing was saved." : "Nothing was started.";
  return left
    ? `Your plan has ${count(left, UNIT[key])} left until ${resets} and this needs ${num(needed)}. ${nothing}`
    : `You have used the ${count(max, UNIT[key])} your plan has for this month. The next ones come on ${resets}. ${nothing}`;
}

/** A plan limit refused the request: 403, with the numbers a client needs to say it its own way. */
export class PlanLimitError extends HttpError {
  readonly limit: PlanLimit;
  constructor(quota: Quota, meter: PlanLimitKey, used: number, needed: number, message?: string) {
    const { monthly, savedLinks, tags } = PLANS[quota.plan];
    const max = meter === "saved" ? savedLinks : meter === "tags" ? tags : monthly[meter];
    // Only a month starts over; a full library or too many tags wait for the user.
    const resetsAt = meter === "saved" || meter === "tags" ? null : new Date(quota.period.end).toISOString();
    const limit = { meter, max, left: Math.max(0, max - used), needed, resetsAt };
    super(403, message ?? explain(meter, limit, `${when.format(quota.period.end)} UTC`), "plan-limit");
    this.limit = limit;
  }
}
