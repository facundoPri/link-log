import { IN_FLIGHT, type BrowserTab, type Commands, type LensRecord } from "@linklog/browser-protocol";
import { lensCanRead } from "./sleeping";

type ClaimResult = Commands["claim"]["result"];

/** How many of these tabs an explicit run would claim. Mirrors the extension: one already being evaluated is left alone. */
export function claimable(tabs: BrowserTab[], tabInstanceIds: string[], lensId: string, results: Record<string, Record<string, LensRecord>>, source: "dom" | "metadata") {
  const asked = new Set(tabInstanceIds);
  return tabs.filter((t) => {
    const record = results[t.tabInstanceId]?.[lensId];
    return asked.has(t.tabInstanceId) && (source === "metadata" || lensCanRead(t)) && !(record && IN_FLIGHT.includes(record.state));
  }).length;
}

/**
 * Claims and submits in rounds (per-request target limit and byte budget). With an
 * explicit set of tabs, each is claimed at most once per call: every round asks only
 * for the tabs no earlier round attempted, so a tab that already finished (and was
 * paid for) is never re-claimed by a later round of the same click. `submit` answers
 * false to end the call there.
 */
export async function claimRounds(
  claim: (tabInstanceIds: string[] | undefined) => Promise<ClaimResult>,
  submit: (claim: ClaimResult) => Promise<boolean | void>,
  {
    tabInstanceIds,
    maxRounds = 50,
    cancelled = () => false,
  }: {
    tabInstanceIds?: string[];
    maxRounds?: number;
    /** The user cancelled the run: claim nothing more. */
    cancelled?: () => boolean;
  } = {},
) {
  let remaining = tabInstanceIds;
  for (let round = 0; round < maxRounds; round++) {
    if ((remaining && !remaining.length) || cancelled()) return;
    const result = await claim(remaining);
    if (result.requestId && (await submit(result)) === false) return;
    if (!result.skipped) return;
    if (remaining) {
      const attempted = new Set(result.attempted);
      const next = remaining.filter((id) => !attempted.has(id));
      // Nothing was taken this round: stop instead of spinning.
      if (next.length === remaining.length) return;
      remaining = next;
    } else if (!result.attempted.length) return;
  }
}
