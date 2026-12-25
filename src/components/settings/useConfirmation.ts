import { useCallback, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../api";
import { authClient } from "../../auth-client";
import { usageSummaryKey } from "../../entities";
import { waitingFor, type SubscriptionView } from "../../lib/subscription";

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

/** How often to look during the first minute, and after it. */
const SOON_MS = 3000, LATER_MS = 30_000, LATE_MS = 60_000;

/**
 * Waits for the signed event that confirms a payment or a cancellation. `late`: a minute went by without it. It also asks
 * the server to look at the payment page left open, when the block shows and when the user wants: `checking`, `failed`.
 */
export function useConfirmation(view: SubscriptionView) {
  const client = useQueryClient();
  const userId = authClient.useSession().data?.user.id;
  const [cancelling, setCancelling] = useState(() => readCancelling(userId));
  const [late, setLate] = useState(false);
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
    const stop = soon ? setTimeout(() => setLate(true), LATE_MS) : undefined;
    return () => {
      clearInterval(poll);
      clearTimeout(stop);
    };
  }, [waiting, unsettled, late, client]);

  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const check = useCallback(async () => {
    setChecking(true);
    setFailed(null);
    try {
      await api("/payments/check", "POST", {});
    } catch (e) {
      setFailed((e as Error).message);
    }
    await refresh();
    setChecking(false);
  }, [refresh]);
  useEffect(() => {
    if (unsettled) void check();
  }, [unsettled, check]);

  /** Starts to wait for the cancellation just asked for. */
  const cancelled = () => {
    keepCancelling(true, userId);
    setCancelling(true);
    setLate(false);
    void refresh();
  };
  const checkAgain = () => {
    setLate(false);
    void (unsettled ? check() : refresh());
  };
  return { waiting, late, checking, failed, cancelled, refresh, checkAgain };
}
