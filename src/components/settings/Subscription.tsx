import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { api } from "../../api";
import { useInvalidateUsage } from "../../entities";
import { cancelText, offerText, subscriptionView } from "../../lib/subscription";
import type { PaidPlanOffer, Payments } from "../../types";
import { Heading, Row } from "./parts";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";

/** What this tab asked for and the server has not confirmed yet. Only the provider's signed event does. */
type Asked = "payment" | "cancel";
/** Kept across the visit to the payment page. It only makes this page wait: the address it comes back to is never read. */
const ASKED = "linklog.subscription-asked";
function readAsked(): Asked | null {
  try {
    return sessionStorage.getItem(ASKED) === "payment" ? "payment" : null;
  } catch {
    return null;
  }
}
function keepAsked(asked: Asked | null) {
  try {
    if (asked === "payment") sessionStorage.setItem(ASKED, asked);
    else sessionStorage.removeItem(ASKED);
  } catch {}
}

const POLL_MS = 3000;
const WAIT_MS = 60_000;
const message = (e: unknown) => (e as Error).message;
const Busy = () => <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" />;

/** Settings › Usage, only where the server has payments: the plan, choosing one, and cancelling. */
export function Subscription({ payments }: { payments: Payments }) {
  const view = subscriptionView(payments);
  const refresh = useInvalidateUsage();
  const [asked, setAsked] = useState(readAsked);
  const [news, setNews] = useState("");
  const [opening, setOpening] = useState<PaidPlanOffer["id"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [late, setLate] = useState(false);

  const waiting: Asked | null = view.confirming || (asked === "payment" && view.choose) ? "payment" : asked === "cancel" && view.cancel ? "cancel" : null;
  // It arrived, whichever way it went.
  if (asked && !waiting) {
    setAsked(null);
    setNews(`${view.name}. ${view.text}`);
  }
  const [waited, setWaited] = useState(waiting);
  if (waiting !== waited) {
    setWaited(waiting);
    setLate(false);
  }
  const ask = (next: Asked | null) => {
    keepAsked(next);
    setAsked(next);
    setLate(false);
  };
  useEffect(() => {
    if (!asked) keepAsked(null);
  }, [asked]);

  useEffect(() => {
    if (!waiting || late) return;
    const poll = setInterval(refresh, POLL_MS), stop = setTimeout(() => setLate(true), WAIT_MS);
    return () => {
      clearInterval(poll);
      clearTimeout(stop);
    };
  }, [waiting, late, refresh]);

  // Back from the payment page can restore this one as it was left: opening it.
  useEffect(() => {
    const restored = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      setOpening(null);
      refresh();
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, [refresh]);

  // The button that asked to cancel goes once it is done: the keyboard goes to what replaced it.
  const block = useRef<HTMLDivElement>(null);
  const hadCancel = useRef(view.cancel);
  useEffect(() => {
    if (hadCancel.current && !view.cancel && document.activeElement === document.body) block.current?.focus();
    hadCancel.current = view.cancel;
  }, [view.cancel]);

  const choose = async (plan: PaidPlanOffer["id"]) => {
    if (opening) return;
    setOpening(plan);
    setError(null);
    try {
      const { url } = await api<{ url: string }>("/payments/checkout", "POST", { plan });
      ask("payment");
      window.location.assign(url);
    } catch (e) {
      setError(message(e));
      setOpening(null);
      // Refused because another tab bought one: show it.
      refresh();
    }
  };

  const picking = view.choose && (!waiting || late);
  return (
    <div ref={block} tabIndex={-1} data-option="subscription" className="outline-none">
      <Heading>Subscription</Heading>
      <Row label={view.name} hint={view.choose && !picking ? null : view.text}>
        {view.cancel && <CancelSubscription payments={payments} waiting={waiting === "cancel" && !late} onAsked={() => { ask("cancel"); refresh(); }} />}
      </Row>
      <div role="status" className={waiting ? "py-2 text-[13px]" : "sr-only"}>
        {!waiting ? news : late ? LATE[waiting] : <span className="flex items-center gap-2 [&_svg]:size-4"><Busy />{WAITING[waiting]}</span>}
      </div>
      {waiting && (
        <div className="flex flex-wrap gap-2 pb-2 empty:hidden">
          {late && <Button variant="outline" size="sm" onClick={() => { setLate(false); refresh(); }}>Check again</Button>}
          {waiting === "payment" && view.choose && !late && <Button variant="outline" size="sm" onClick={() => { ask(null); setOpening(null); }}>I didn’t pay</Button>}
        </div>
      )}
      {picking && (
        <>
          {payments.plans.map((offer) => (
            <Row key={offer.id} label={offer.name} hint={offerText(offer)}>
              <Button variant="outline" size="sm" className="aria-disabled:opacity-50" aria-disabled={!!opening} onClick={() => void choose(offer.id)}>{opening === offer.id && <Busy />}Choose {offer.name}</Button>
            </Row>
          ))}
          <p className="py-1 text-[13px] text-muted-foreground">Paid every month until you cancel. You see the price before you pay.</p>
        </>
      )}
      <p role="alert" className="py-1 text-sm text-destructive empty:hidden">{error}</p>
    </div>
  );
}

const WAITING: Record<Asked, string> = {
  payment: "Waiting for the payment to be confirmed…",
  cancel: "Waiting for the cancellation to be confirmed…",
};
const LATE: Record<Asked, string> = {
  payment: "The payment hasn’t been confirmed yet. If you paid, don’t pay again: your plan shows here once it’s confirmed.",
  cancel: "The cancellation hasn’t been confirmed yet. You can check again, or cancel again.",
};

function CancelSubscription({ payments, waiting, onAsked }: { payments: Payments; waiting: boolean; onAsked: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={(next) => !busy && !(next && waiting) && setOpen(next)}>
      <AlertDialogTrigger asChild>
        <Button variant="outline" size="sm" className="shrink-0 aria-disabled:opacity-50" aria-disabled={waiting}>{waiting ? "Cancelling…" : "Cancel subscription"}</Button>
      </AlertDialogTrigger>
      <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <Confirmation payments={payments} busy={busy} onBusy={setBusy} onDone={() => { setOpen(false); onAsked(); }} />
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Mounted with the dialog, so an error goes when it closes. */
function Confirmation({ payments, busy, onBusy, onDone }: { payments: Payments; busy: boolean; onBusy: (busy: boolean) => void; onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    if (busy) return;
    onBusy(true);
    setError(null);
    try {
      await api("/payments/cancel", "POST", {});
      onBusy(false);
      onDone();
    } catch (e) {
      setError(message(e));
      onBusy(false);
    }
  };
  return (
    <>
      <AlertDialogHeader className="place-items-start text-left">
        <AlertDialogTitle>Cancel your subscription?</AlertDialogTitle>
        <AlertDialogDescription>{cancelText(payments)}</AlertDialogDescription>
      </AlertDialogHeader>
      <p role="alert" className="text-sm text-destructive empty:hidden">{error}</p>
      <AlertDialogFooter>
        <AlertDialogCancel disabled={busy}>Keep it</AlertDialogCancel>
        <Button variant="destructive" className="aria-disabled:opacity-50" aria-disabled={busy} onClick={() => void confirm()}>{busy && <Busy />}Cancel subscription</Button>
      </AlertDialogFooter>
    </>
  );
}
