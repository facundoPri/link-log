import { useCallback, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../api";
import { authClient } from "../../auth-client";
import { usageSummaryKey } from "../../entities";
import { backFromPaying, forgetPaying } from "../../lib/back-from-paying";
import { isOwed, subscriptionView, waitingFor } from "../../lib/subscription";
import type { Payments } from "../../types";

/**
 * That this tab asked to cancel, and for which account, kept across a reload. It only makes the page wait: nothing here
 * is sent to the server. A payment needs no such mark: the server knows which page the account has open.
 */
const ASKED = "linklog.subscription-asked";
function readCancelling(userId: string | undefined) {
  try {
    return !!userId && sessionStorage.getItem(ASKED) === `cancel:${userId}`;
  } catch {
    return false;
  }
}
function keepCancelling(cancelling: boolean, userId: string | undefined) {
  try {
    if (cancelling && userId) sessionStorage.setItem(ASKED, `cancel:${userId}`);
    else sessionStorage.removeItem(ASKED);
  } catch {}
}

/** How often to look during the first minute, and after it. `ASK_MS`: how often to have the provider asked in that minute. */
const SOON_MS = 3000, LATER_MS = 30_000, LATE_MS = 60_000, ASK_MS = 10_000, DAY_MS = 86_400_000;

/**
 * Waits for the signed event that confirms a payment, a cancellation or a change of how often it is paid. `late`: a minute went by without it. It also asks
 * the server to look at the payment page left open, or at the subscription that ended, when the block shows and when the user wants: `checking`, `failed`,
 * or `unchanged` when the user asked and there was no news. `stuck`: they asked about the end, and looking again didn't confirm it.
 */
export function useConfirmation(payments: Payments) {
  const client = useQueryClient();
  const userId = authClient.useSession().data?.user.id;
  const [cancelling, setCancelling] = useState(() => readCancelling(userId));
  const [late, setLate] = useState(false);
  /** How many times the user asked to look again: each starts the minute over. */
  const [looks, setLooks] = useState(0);
  const [askedEnd, setAskedEnd] = useState(false);
  const [payingUntil, setPayingUntil] = useState(() => backFromPaying());
  const view = subscriptionView(payments, !!payingUntil, cancelling);
  /** The provider still says that the page the browser came back from paying can be paid. */
  const behind = !!payingUntil && view.confirming && !!payments.checkout?.open;
  const waiting = waitingFor(cancelling, view), unsettled = view.confirming || !!view.resume || view.settling;
  const owed = isOwed(payments);
  /** The signed end arrived, and the provider has to be asked whether it charged for more. */
  const settling = !!payments.settling;
  // The signed end can come hours after the plan's: asking the provider then has a minute of its own.
  const awaited = settling ? "settling" : waiting;
  const [waited, setWaited] = useState(awaited);
  if (awaited !== waited) {
    setWaited(awaited);
    setLate(false);
  }
  // Nothing is on its way.
  if (payingUntil && !view.confirming) setPayingUntil(0);
  useEffect(() => {
    if (!payingUntil) forgetPaying();
  }, [payingUntil]);
  // It arrived, whichever way it went.
  if (cancelling && waiting !== "cancel") setCancelling(false);
  useEffect(() => {
    if (!cancelling) keepCancelling(false, userId);
  }, [cancelling, userId]);

  const refresh = useCallback(() => client.invalidateQueries({ queryKey: usageSummaryKey }), [client]);
  useEffect(() => {
    if (!waiting && !unsettled && !owed) return;
    // Also when a payment page left open is all there is to see: having the provider asked has to end.
    const soon = awaited && !late;
    // A slow answer is left to arrive: starting over each time would never get one.
    const poll = setInterval(() => void client.invalidateQueries({ queryKey: usageSummaryKey }, { cancelRefetch: false }), soon ? SOON_MS : LATER_MS);
    // By then the same page can be offered again if it is still open: the server asks the provider before giving it.
    const over = () => {
      setPayingUntil(0);
      setLate(true);
    };
    const stop = soon ? setTimeout(over, payingUntil ? payingUntil - Date.now() : LATE_MS) : undefined;
    return () => {
      clearInterval(poll);
      clearTimeout(stop);
    };
  }, [waiting, awaited, unsettled, owed, payingUntil, late, looks, client]);

  // What was paid for ends with the clock, with no event. This one may be ahead of the server's, so it goes on looking.
  const { endsAt } = payments;
  useEffect(() => {
    if (!endsAt) return;
    let timer: ReturnType<typeof setTimeout>;
    const wait = () => {
      const left = Date.parse(endsAt) - Date.now();
      // A timer can't hold a whole month.
      timer = setTimeout(() => {
        if (Date.parse(endsAt) <= Date.now()) void client.invalidateQueries({ queryKey: usageSummaryKey }, { cancelRefetch: false });
        wait();
      }, left > 0 ? Math.min(left + 1000, DAY_MS) : LATER_MS);
    };
    wait();
    return () => clearTimeout(timer);
  }, [endsAt, client]);

  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [unchanged, setUnchanged] = useState(false);
  const check = useCallback(async (byHand = false) => {
    setChecking(true);
    setUnchanged(false);
    if (byHand) setFailed(null);
    const error = await api("/payments/check", "POST", {}).then(() => null, (e: Error) => e.message);
    await refresh();
    setFailed(error);
    setUnchanged(byHand && !error);
    setChecking(false);
  }, [refresh]);
  useEffect(() => {
    if (unsettled) void check();
  }, [unsettled, settling, check]);
  useEffect(() => {
    if (!behind && !(settling && !late)) return;
    const again = setInterval(() => void check(), ASK_MS);
    return () => clearInterval(again);
  }, [behind, settling, late, check]);

  /** Starts to wait for the cancellation just asked for. */
  const cancelled = () => {
    keepCancelling(true, userId);
    setCancelling(true);
    // It gets a minute of its own.
    setPayingUntil(0);
    setLate(false);
    void refresh();
  };
  /** Looks at what came of asking for another interval, and gives its event a minute of its own. */
  const changed = () => {
    setLate(false);
    return refresh();
  };
  const checkAgain = () => {
    setLate(false);
    setLooks((n) => n + 1);
    if (waiting === "end") setAskedEnd(true);
    void (unsettled ? check(true) : refresh());
  };
  return { view, waiting, late, checking, failed: unsettled ? failed : null, unchanged, cancelled, changed, refresh, checkAgain, stuck: waiting === "end" && late && askedEnd };
}
