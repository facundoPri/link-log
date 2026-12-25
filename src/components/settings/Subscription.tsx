import { useLayoutEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { api } from "../../api";
import { cancelText, offerText, subscriptionView, type Waiting } from "../../lib/subscription";
import { settingsRoute } from "../../lib/settings-route";
import type { PaidPlanOffer, Payments } from "../../types";
import { Heading, Row } from "./parts";
import { useConfirmation } from "./useConfirmation";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";

const message = (e: unknown) => (e as Error).message;
const Busy = () => <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" />;

const WAITING: Record<Waiting, string> = {
  payment: "Waiting for the payment to be confirmed…",
  cancel: "Waiting for the cancellation to be confirmed…",
};
const LATE: Record<Waiting, string> = {
  payment: "This is taking longer than usual. Don’t pay again: your plan shows here once the payment is confirmed.",
  cancel: "The cancellation hasn’t been confirmed yet. You can check again, or cancel again.",
};

/** Settings › Usage, only where the server has payments: the plan, choosing one, and cancelling. */
export function Subscription({ payments }: { payments: Payments }) {
  const view = subscriptionView(payments), { resume } = view;
  const { waiting, late, checking, failed, cancelled, refresh, checkAgain } = useConfirmation(view);
  // A screen reader hears what changed, whoever changed it.
  const [shown, setShown] = useState(view.text);
  const [news, setNews] = useState("");
  if (shown !== view.text) {
    setShown(view.text);
    setNews(`${view.name}. ${view.text}`);
  }

  // A button that did its work goes: the keyboard goes to what replaced it, before the dialog takes it to its own start.
  const block = useRef<HTMLDivElement>(null);
  const buttons = `${view.cancel} ${view.choose} ${resume?.id} ${waiting} ${late}`;
  const had = useRef(buttons);
  useLayoutEffect(() => {
    if (had.current !== buttons && document.activeElement === document.body) block.current?.focus();
    had.current = buttons;
  }, [buttons]);

  return (
    <div ref={block} tabIndex={-1} data-option="subscription" className="outline-none">
      <Heading>Subscription</Heading>
      <Row label={view.name} hint={view.text}>
        {view.cancel && <CancelSubscription payments={payments} waiting={waiting === "cancel" && !late} onAsked={cancelled} />}
      </Row>
      <p role="status" className="sr-only">{news}</p>
      <Progress text={waiting ? (late ? LATE[waiting] : WAITING[waiting]) : resume && checking ? "Checking your payment…" : null} busy={!late} />
      {resume && <Resume offer={resume} checking={checking} onCheck={checkAgain} onAnswered={refresh} />}
      {waiting && late && <Button variant="outline" size="sm" className="mb-2" onClick={checkAgain}>Check again</Button>}
      <p role="alert" className="py-1 text-sm text-destructive empty:hidden">{resume || waiting === "payment" ? failed : null}</p>
      {/* What it says is about these plans on offer: it goes with them. */}
      {view.choose && <Plans plans={payments.plans} onAnswered={refresh} />}
    </div>
  );
}

/** What the page is waiting for, if anything. */
const Progress = ({ text, busy }: { text: string | null; busy: boolean }) => (
  <div role="status" className={text ? "py-2 text-[13px]" : "sr-only"}>
    {text && (busy ? <span className="flex items-center gap-2 [&_svg]:size-4"><Busy />{text}</span> : text)}
  </div>
);

/** Opens the payment page of a plan: the one the account has open, or else a new one. The server decides. */
function usePaymentPage(onAnswered: () => void) {
  const [opening, setOpening] = useState<PaidPlanOffer["id"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const open = async (plan: PaidPlanOffer["id"]) => {
    if (opening) return;
    setOpening(plan);
    setError(null);
    try {
      const { url } = await api<{ url: string }>("/payments/checkout", "POST", { plan });
      // Whoever closed Settings, or went to another section, while the payment page was on its way stays.
      if (settingsRoute(window.location)?.section === "usage") window.location.assign(url);
    } catch (e) {
      setError(message(e));
    }
    // Whatever it answered, there may be a page open or a subscription now. Coming back with the browser's own button shows it.
    setOpening(null);
    onAnswered();
  };
  return { opening, error, open };
}

/** The payment page left open. It is the only one that can be paid, so going on is always safe. */
function Resume({ offer, checking, onCheck, onAnswered }: { offer: PaidPlanOffer; checking: boolean; onCheck: () => void; onAnswered: () => void }) {
  const { opening, error, open } = usePaymentPage(onAnswered);
  return (
    <>
      <div className="flex flex-wrap gap-2 py-2">
        <Button size="sm" className="aria-disabled:opacity-50" aria-disabled={!!opening} onClick={() => void open(offer.id)}>{opening && <Busy />}Continue to payment</Button>
        <Button variant="outline" size="sm" className="aria-disabled:opacity-50" aria-disabled={checking} onClick={() => !checking && onCheck()}>Check again</Button>
      </div>
      <p role="alert" className="py-1 text-sm text-destructive empty:hidden">{error}</p>
    </>
  );
}

/** The plans on offer. Choosing one opens the payment page. */
function Plans({ plans, onAnswered }: { plans: PaidPlanOffer[]; onAnswered: () => void }) {
  const { opening, error, open } = usePaymentPage(onAnswered);
  return (
    <>
      {plans.map((offer) => (
        <Row key={offer.id} label={offer.name} hint={offerText(offer)}>
          <Button variant="outline" size="sm" className="aria-disabled:opacity-50" aria-disabled={!!opening} onClick={() => void open(offer.id)}>{opening === offer.id && <Busy />}Choose {offer.name}</Button>
        </Row>
      ))}
      <p className="py-1 text-[13px] text-muted-foreground">Paid every month until you cancel. You see the price before you pay.</p>
      <p role="alert" className="py-1 text-sm text-destructive empty:hidden">{error}</p>
    </>
  );
}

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
