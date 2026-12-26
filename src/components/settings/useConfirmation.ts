import { useCallback, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../api";
import { authClient } from "../../auth-client";
import { usageSummaryKey } from "../../entities";
import { backFromPaying, forgetPaying } from "../../lib/back-from-paying";
import { subscriptionView, waitingFor, type Asked } from "../../lib/subscription";
import type { Payments } from "../../types";

/**
 * What this tab asked for, and for which account, kept across a reload. It only makes the page wait: nothing here
 * is sent to the server. A payment needs no such mark: the server knows which page the account has open.
 */
const ASKED = "linklog.subscription-asked";
function readAsked(userId: string | undefined): Asked | null {
  try {
    const kept = userId && sessionStorage.getItem(ASKED);
    return (["cancel", "month", "year"] as const).find((asked) => kept === `${asked}:${userId}`) ?? null;
  } catch {
    return null;
  }
}
function keepAsked(asked: Asked | null, userId: string | undefined) {
  try {
    if (asked && userId) sessionStorage.setItem(ASKED, `${asked}:${userId}`);
    else sessionStorage.removeItem(ASKED);
  } catch {}
}

/** How often to look during the first minute, and after it. `ASK_MS`: how often to have the provider asked in that minute. */
const SOON_MS = 3000, LATER_MS = 30_000, LATE_MS = 60_000, ASK_MS = 10_000;

/**
 * Waits for the signed event that confirms a payment, a cancellation or a change of how often it is paid. `late`: a minute went by without it. It also asks
 * the server to look at the payment page left open, when the block shows and when the user wants: `checking`, `failed`,
 * or `unchanged` when the user asked and there was no news.
 */
export function useConfirmation(payments: Payments) {
  const client = useQueryClient();
  const userId = authClient.useSession().data?.user.id;
  const [asked, setAsked] = useState(() => readAsked(userId));
  const [late, setLate] = useState(false);
  const [payingUntil, setPayingUntil] = useState(() => backFromPaying());
  const view = subscriptionView(payments, !!payingUntil);
  /** The provider still says that the page the browser came back from paying can be paid. */
  const behind = !!payingUntil && view.confirming && !!payments.checkout?.open;
  const waiting = waitingFor(asked, view), unsettled = view.confirming || !!view.resume;
  const [waited, setWaited] = useState(waiting);
  if (waiting !== waited) {
    setWaited(waiting);
    setLate(false);
  }
  // Nothing is on its way.
  if (payingUntil && !view.confirming) setPayingUntil(0);
  useEffect(() => {
    if (!payingUntil) forgetPaying();
  }, [payingUntil]);
  // It arrived, whichever way it went.
  if (asked && waiting !== (asked === "cancel" ? "cancel" : "change")) setAsked(null);
  useEffect(() => {
    if (!asked) keepAsked(null, userId);
  }, [asked, userId]);

  const refresh = useCallback(() => client.invalidateQueries({ queryKey: usageSummaryKey }), [client]);
  useEffect(() => {
    if (!waiting && !unsettled) return;
    const soon = waiting && !late;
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
  }, [waiting, unsettled, payingUntil, late, client]);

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

  /** Starts to wait for what was just asked for. */
  const wait = (now: Asked) => {
    keepAsked(now, userId);
    setAsked(now);
    // It gets a minute of its own.
    setPayingUntil(0);
    setLate(false);
    void refresh();
  };
  const checkAgain = () => {
    setLate(false);
    void (unsettled ? check(true) : refresh());
  };
  return { view, waiting, late, checking, failed: unsettled ? failed : null, unchanged, wait, refresh, checkAgain };
}
