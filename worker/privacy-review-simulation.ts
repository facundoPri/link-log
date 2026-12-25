// A simulation of the notice in the app about new uses of account data (FAC-176), for accounts that stay in review because
// the first privacy email didn't settle them. It sends nothing and keeps nothing: only the variable says who is in
// review, so seeing the notice, dismissing it or signing in again takes nobody out, and nobody is recorded as told.
import type { DataUseChange } from "../src/types";
import { noticeOpens, simulatedSwitch } from "./free-plan-simulation";

/** Why the first privacy email leaves an account in review: it bounced, nobody knows if it arrived, its retries ran out, or the address was verified after it. */
export const UNSETTLED = ["bounced", "unknown", "unresolved", "late"];

/**
 * What the notice says to this address, or null. `PRIVACY_REVIEW_SIMULATION` is `<first of a month>@<now>` and then
 * `,<reason>:<address>` for each account in review. The limits start that first; the new uses, 14 days before; the notice, 14
 * days before those. Null anywhere but a local or test environment, and for any address outside .test, which nobody can own.
 */
export function dataUseChange(env: Env, email: string): DataUseChange | null {
  const [times, ...accounts] = env.PRIVACY_REVIEW_SIMULATION?.split(",") ?? [];
  const simulated = simulatedSwitch(env, times ?? "");
  if (!simulated || !email.endsWith(".test") || !UNSETTLED.some((why) => accounts.includes(`${why}:${email}`))) return null;
  const { start, now } = simulated, uses = noticeOpens(start);
  if (now < noticeOpens(uses)) return null;
  const moment = (at: number) => ({ at: new Date(at).toISOString(), past: now >= at });
  return { uses: moment(uses), limits: moment(start) };
}

/** The same for a signed-in account. Without the simulation it reads nothing. */
export async function dataUseChangeOf(env: Env, userId: string) {
  if (!simulatedSwitch(env, env.PRIVACY_REVIEW_SIMULATION?.split(",")[0] ?? "")) return null;
  const user = await env.DB.prepare('SELECT email FROM "user" WHERE id=?').bind(userId).first<{ email: string }>();
  return user && dataUseChange(env, user.email);
}
