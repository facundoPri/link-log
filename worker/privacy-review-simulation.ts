// A simulation of the notice in the app about new uses of account data (FAC-176), for accounts that stay in review because
// the first privacy email didn't settle them. It sends nothing and keeps nothing: only the variable says who is in
// review, so seeing the notice, dismissing it or signing in again takes nobody out, and nobody is recorded as told.
import type { DataUseChange } from "../src/types";
import { noticeOpens, simulatedSwitch } from "./free-plan-simulation";

/** What leaves an account in review after the first privacy email: it bounced, nobody knows if it arrived, or its retries ran out. */
export const UNSETTLED = ["bounced", "unknown", "unresolved"];

/**
 * What the notice says to this address, or null. `PRIVACY_REVIEW_SIMULATION` is `<first of a month>@<now>` and then
 * `,<address>=<what happened>` for each account made before the first privacy email: one of UNSETTLED, or when it verified its
 * address. Verified after that email, it wasn't on its list and stays in review, whether the new uses have started or not.
 * The limits start that first; the new uses, 14 days before; the first email and this notice, 14 days before those. Null
 * anywhere but a local or test environment, and for any address that isn't .test, a domain nobody can own.
 */
export function dataUseChange(env: Env, email: string): DataUseChange | null {
  const [times, ...accounts] = env.PRIVACY_REVIEW_SIMULATION?.split(",") ?? [];
  const simulated = simulatedSwitch(env, times ?? "");
  const happened = accounts.map((account) => account.split("=")).find(([address]) => address === email)?.[1];
  if (!simulated || !happened || !email.endsWith(".test")) return null;
  const { start, now } = simulated, uses = noticeOpens(start), first = noticeOpens(uses);
  if (now < first || !(UNSETTLED.includes(happened) || Date.parse(happened) > first)) return null;
  const moment = (at: number) => ({ at: new Date(at).toISOString(), past: now >= at });
  return { uses: moment(uses), limits: moment(start) };
}

/** The same for a signed-in account. Without the simulation it reads nothing. */
export async function dataUseChangeOf(env: Env, userId: string) {
  if (!simulatedSwitch(env, env.PRIVACY_REVIEW_SIMULATION?.split(",")[0] ?? "")) return null;
  const user = await env.DB.prepare('SELECT email FROM "user" WHERE id=?').bind(userId).first<{ email: string }>();
  return user && dataUseChange(env, user.email);
}
