import { useCallback, useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { authClient } from "../../auth-client";
import { usageSummaryKey } from "../../entities";
import { waitingFor, type Asked, type SubscriptionView } from "../../lib/subscription";

/**
 * What this tab asked for, and for which account, kept across the visit to the payment page and a reload. It only makes
 * the page wait: the address the payment page comes back to is never read, and nothing here is sent to the server.
 */
const ASKED = "linklog.subscription-asked";
function readAsked(userId: string | undefined): Asked | null {
  try {
    const [asked, owner] = (sessionStorage.getItem(ASKED) ?? "").split(":");
    return userId && owner === userId && (asked === "payment" || asked === "cancel") ? asked : null;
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

/** How often to look during the first minute, and after it. */
const SOON_MS = 3000, LATER_MS = 30_000, LATE_MS = 60_000;

/** Waits for the signed event that confirms a payment or a cancellation. `late`: a minute went by without it. */
export function useConfirmation(view: SubscriptionView) {
  const client = useQueryClient();
  const userId = authClient.useSession().data?.user.id;
  const [asked, setAsked] = useState(() => readAsked(userId));
  const [late, setLate] = useState(false);
  const waiting = waitingFor(asked, view);
  const [waited, setWaited] = useState(waiting);
  if (waiting !== waited) {
    setWaited(waiting);
    setLate(false);
  }
  // It arrived, whichever way it went.
  if (asked && !waiting) setAsked(null);
  useEffect(() => {
    if (!asked) keepAsked(null, userId);
  }, [asked, userId]);

  const refresh = useCallback(() => void client.invalidateQueries({ queryKey: usageSummaryKey }), [client]);
  useEffect(() => {
    if (!waiting) return;
    // A slow answer is left to arrive: starting over each time would never get one.
    const poll = setInterval(() => void client.invalidateQueries({ queryKey: usageSummaryKey }, { cancelRefetch: false }), late ? LATER_MS : SOON_MS);
    const stop = late ? undefined : setTimeout(() => setLate(true), LATE_MS);
    return () => {
      clearInterval(poll);
      clearTimeout(stop);
    };
  }, [waiting, late, client]);

  /** Starts to wait for `next`, or stops waiting. */
  const ask = (next: Asked | null) => {
    keepAsked(next, userId);
    setAsked(next);
    setLate(false);
  };
  const checkAgain = () => {
    setLate(false);
    refresh();
  };
  return { waiting, late, ask, refresh, checkAgain };
}
