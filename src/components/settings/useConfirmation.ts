import { useCallback, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../api";
import { authClient } from "../../auth-client";
import { usageSummaryKey } from "../../entities";
import { subscriptionView, waitingFor } from "../../lib/subscription";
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

/** The provider sends the browser back with this only after a payment. Anyone can write it: all it does is make the page wait. */
const cameFromPaying = () => new URLSearchParams(globalThis.location?.search).has("checkout_id");

/** How often to look during the first minute, and after it. `ASK_MS`: how often to have the provider asked in that minute. */
const SOON_MS = 3000, LATER_MS = 30_000, LATE_MS = 60_000, ASK_MS = 10_000;

/**
 * Waits for the signed event that confirms a payment or a cancellation. `late`: a minute went by without it. It also asks
 * the server to look at the payment page left open, when the block shows and when the user wants: `checking`, `failed`,
 * or `unchanged` when the user asked and there was no news.
 */
export function useConfirmation(payments: Payments) {
  const client = useQueryClient();
  const userId = authClient.useSession().data?.user.id;
  const [cancelling, setCancelling] = useState(() => readCancelling(userId));
  const [late, setLate] = useState(false);
  const [paying, setPaying] = useState(cameFromPaying);
  const view = subscriptionView(payments, paying);
  /** The provider still says that the page the browser came back from paying can be paid. */
  const behind = paying && view.confirming && !!payments.checkout?.open;
  const waiting = waitingFor(cancelling, view), unsettled = view.confirming || !!view.resume;
  const [waited, setWaited] = useState(waiting);
  if (waiting !== waited) {
    setWaited(waiting);
    setLate(false);
  }
  // It arrived, whichever way it went.
  if (cancelling && waiting !== "cancel") setCancelling(false);
  useEffect(() => {
    if (!cancelling) keepCancelling(false, userId);
  }, [cancelling, userId]);

  const refresh = useCallback(() => client.invalidateQueries({ queryKey: usageSummaryKey }), [client]);
  useEffect(() => {
    if (!waiting && !unsettled) return;
    const soon = waiting && !late;
    // A slow answer is left to arrive: starting over each time would never get one.
    const poll = setInterval(() => void client.invalidateQueries({ queryKey: usageSummaryKey }, { cancelRefetch: false }), soon ? SOON_MS : LATER_MS);
    // After a minute of the provider saying that nothing was paid, the page can be offered again: it is the same one.
    const stop = soon ? setTimeout(() => (behind ? setPaying(false) : setLate(true)), LATE_MS) : undefined;
    return () => {
      clearInterval(poll);
      clearTimeout(stop);
    };
  }, [waiting, unsettled, behind, late, client]);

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
  }, [unsettled, check]);
  useEffect(() => {
    if (!behind) return;
    const again = setInterval(() => void check(), ASK_MS);
    return () => clearInterval(again);
  }, [behind, check]);

  /** Starts to wait for the cancellation just asked for. */
  const cancelled = () => {
    keepCancelling(true, userId);
    setCancelling(true);
    setLate(false);
    void refresh();
  };
  const checkAgain = () => {
    setLate(false);
    void (unsettled ? check(true) : refresh());
  };
  return { view, waiting, late, checking, failed: unsettled ? failed : null, unchanged, cancelled, refresh, checkAgain };
}
