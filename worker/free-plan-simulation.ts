// A simulation of the move to the Free plan's limits (FAC-176): when people would be told, and what the sign-up form
// would say. It turns no limit on, sends nothing and reads no account. The whole timeline: scripts/free-plan-simulation.ts.
import { isLocalEnv, type AppEnv } from "./config";
import { PLANS, type Meter } from "./plans";

/** The first day of a month, when the limits would start, and the simulated clock. Unix milliseconds. */
type Switch = { start: number; now: number };

/** `<first of a month>@<now>`, both as 2031-03-01T00:00:00Z. Null anywhere but a local or test environment, whatever its configuration, as payments are. */
export function simulatedSwitch(env: Env, value = env.FREE_PLAN_SIMULATION): Switch | null {
  if (!isLocalEnv(String(env.APP_ENV ?? "") as AppEnv)) return null;
  const parts = value?.split("@") ?? [];
  const [start, now] = parts.map(Date.parse);
  if (parts.length !== 2 || !start || !now) return null;
  const first = new Date(start);
  return start === Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), 1) ? { start, now } : null;
}

/** When people are told of something: 14 days before it starts, to the millisecond. */
export const noticeOpens = (start: number) => start - 14 * 86_400_000;

/** What the sign-up form says about the Free plan, or null until the notice opens. */
export type FreePlanNotice = { startsAt: string; started: boolean; limits: Record<Meter | "savedLinks" | "tags", number> };
export function freePlanNotice(env: Env): FreePlanNotice | null {
  const simulated = simulatedSwitch(env);
  if (!simulated || simulated.now < noticeOpens(simulated.start)) return null;
  const { monthly, savedLinks, tags } = PLANS.free;
  return { startsAt: new Date(simulated.start).toISOString(), started: simulated.now >= simulated.start, limits: { ...monthly, savedLinks, tags } };
}
