#!/usr/bin/env bun
// free-plan-simulation (FAC-176): prints what would happen, and when, if the Free plan's limits started on the first of a
// month: the limits email 14 days before, and the notice on the sign-up form from then on. Made-up accounts and dates.
//
//   bun scripts/free-plan-simulation.ts [YYYY-MM]     (2031-03 by default)
//
// It sends nothing, schedules nothing and reads no database: it only does sums. To see the form itself, start a local
// instance at a moment of it (.agents/skills/verify-linklog/journeys/free-plan-notice.ts).
import { freePlanNotice, noticeOpens } from "../worker/free-plan-simulation";

const MINUTE = 60_000, DAY = 86_400_000;
/** Unix milliseconds: when the form they signed up on was opened, when the account was made, and when its address was verified. */
type Account = { id: string; form: number; created: number; verified: number | null };

export function madeUpAccounts(start: number): Account[] {
  const opens = noticeOpens(start);
  const signUp = (id: string, form: number, verified: number | null, created = form + MINUTE): Account => ({ id, form, created, verified });
  return [
    signUp("verified before", opens - 30 * DAY, opens - 29 * DAY),
    signUp("verified at that moment", opens - DAY, opens),
    signUp("verified in the window", opens - DAY, opens + DAY),
    signUp("verified after the 1st", opens - DAY, start + DAY),
    signUp("never verified", opens - DAY, null),
    signUp("form open across the moment", opens - MINUTE, opens + 2 * MINUTE, opens + MINUTE),
    signUp("new at that moment", opens, opens + 2 * MINUTE),
    signUp("new in the window", opens + 7 * DAY, opens + 7 * DAY + 2 * MINUTE),
    signUp("new in the window, verified after the 1st", start - DAY, start + DAY),
    signUp("new on the 1st", start, start + 2 * MINUTE),
  ];
}

/**
 * Which notice an account had. Verifying an address tells nobody anything: it only puts the account on the email's list, if
 * it was done by the time the email is due. `form` assumes that the form opened in the window got the server's answer and
 * that whoever was there read it: nothing proves either.
 */
export function notices({ form, verified }: Account, start: number) {
  const opens = noticeOpens(start);
  return { email: verified !== null && verified <= opens, form: form >= opens };
}

/** What the simulation says at each moment that matters. */
export function timeline(start: number) {
  const opens = noticeOpens(start), first = new Date(start);
  const moments = { "just before": opens - 1, "14 days before": opens, "in the window": opens + 7 * DAY, "last moment": start - 1, "day 1": start, "the next month": Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 1) };
  return Object.entries(moments).map(([moment, now]) => {
    const clock = new Date(now).toISOString();
    const notice = freePlanNotice({ APP_ENV: "local", FREE_PLAN_SIMULATION: `${first.toISOString()}@${clock}` } as Env);
    return {
      moment,
      clock,
      "limits email": now < opens ? "not yet" : now === opens ? "due now" : "was due",
      "sign-up form": notice ? `${notice.started ? "since" : "from"} ${notice.startsAt.slice(0, 10)}` : "says nothing",
      "Free limits": now < start ? "none" : "would apply",
    };
  });
}

if (import.meta.main) {
  const month = process.argv[2] ?? "2031-03";
  const start = Date.parse(`${month}-01T00:00:00Z`);
  if (!/^\d{4}-\d{2}$/.test(month) || Number.isNaN(start)) {
    console.error("Usage: bun scripts/free-plan-simulation.ts [YYYY-MM]");
    process.exit(2);
  }
  console.log("Simulation: made-up dates and accounts. No email is sent and no limit is turned on.\n");
  console.table(timeline(start));
  console.table(
    madeUpAccounts(start).map((account) => {
      const { email, form } = notices(account, start);
      return { account: account.id, "on the email's list": email ? "yes" : "no", "form opened from then on": form ? "yes" : "no", result: email || form ? "had a notice" : "NONE: undecided" };
    }),
  );
}
