import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type ReactNode, type RefObject } from "react";
import { Loader2 } from "lucide-react";
import { api } from "../../api";
import { cancelText, changeText, offerText, periodsText, type Asked, type Periods, type SubscriptionView, type Waiting } from "../../lib/subscription";
import { settingsRoute } from "../../lib/settings-route";
import type { PaidPlanOffer, PayEvery, Payments } from "../../types";
import { Heading, Row } from "./parts";
import { useConfirmation } from "./useConfirmation";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

const message = (e: unknown) => (e as Error).message;
const Busy = () => <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" />;

const WAITING: Record<Waiting, string> = {
  payment: "Waiting for the payment to be confirmed…",
  cancel: "Waiting for the cancellation to be confirmed…",
  change: "Waiting for the change to be confirmed…",
};
const LATE: Record<Waiting, string> = {
  payment: "This is taking longer than usual. Don’t pay again: your plan shows here once the payment is confirmed.",
  cancel: "The cancellation hasn’t been confirmed yet. You can check again, or cancel again.",
  change: "The change hasn’t been confirmed yet. You can check again, or ask for it again.",
};

/** Settings › Usage, only where the server has payments: the plan, choosing one, how often it is paid next, and cancelling. */
export function Subscription({ payments }: { payments: Payments }) {
  const { view, waiting, late, checking, failed, unchanged, wait, refresh, checkAgain } = useConfirmation(payments);
  const { resume, periods } = view;
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  // A screen reader hears what changed, whoever changed it.
  const [shown, setShown] = useState(view.text);
  const [news, setNews] = useState("");
  if (shown !== view.text) {
    setShown(view.text);
    setNews(`${view.name}. ${view.text}`);
  }

  // A button that did its work goes: the keyboard goes to what replaced it, before the dialog takes it to its own start.
  // Only from a button of this block that had it: news that nobody asked for moves neither the focus nor the page.
  const block = useRef<HTMLDivElement>(null);
  const focused = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (focused.current && !focused.current.isConnected && document.activeElement === document.body) block.current?.focus({ preventScroll: true });
  });

  // A button that goes blurs too, and so does the whole window: only the keyboard or the pointer going on counts.
  const left = ({ target }: FocusEvent) => queueMicrotask(() => {
    if (target.isConnected && document.activeElement !== target && focused.current === target) focused.current = null;
  });
  return (
    <div ref={block} tabIndex={-1} onFocus={(e) => void (focused.current = e.target)} onBlur={left} data-option="subscription" className="outline-none">
      <Heading>Subscription</Heading>
      <Row label={view.name} hint={view.text}>
        {view.cancel && (
          <Confirmed trigger="Cancel subscription" busyTrigger="Cancelling…" waiting={waiting === "cancel" && !late} title="Cancel your subscription?" text={cancelText(payments)} keep="Keep it" confirm="Cancel subscription" destructive ask={() => api("/payments/cancel", "POST", {})} onAsked={() => wait("cancel")} />
        )}
      </Row>
      {periods && <PeriodsPaid periods={periods} intervals={payments.every} waiting={waiting === "change" && !late} onAsked={wait} onRefused={refresh} />}
      <p role="status" className="sr-only">{news}</p>
      <Progress waiting={waiting} late={late} checking={!!resume && checking} unchanged={!!resume && unchanged} />
      {resume && <Resume resume={resume} checking={checking} onCheck={checkAgain} here={here} onAnswered={refresh} />}
      {waiting && (late || failed) && <Button variant="outline" size="sm" className="mb-2" onClick={checkAgain}>Check again</Button>}
      <p role="alert" className="py-1 text-sm text-destructive empty:hidden">{failed}</p>
      {/* What it says is about these plans on offer: it goes with them. */}
      {view.choose && <Plans plans={payments.plans} intervals={payments.every} here={here} onAnswered={refresh} />}
    </div>
  );
}

/** What the page is waiting for, or what came of the last look, if anything. */
function Progress({ waiting, late, checking, unchanged }: { waiting: Waiting | null; late: boolean; checking: boolean; unchanged: boolean }) {
  const busy = waiting ? !late : checking;
  const text = waiting ? (late ? LATE : WAITING)[waiting] : checking ? "Checking your payment…" : unchanged ? "Nothing new: the payment isn’t confirmed." : null;
  return (
    <div role="status" className={text ? "py-2 text-[13px]" : "sr-only"}>
      {text && (busy ? <span className="flex items-center gap-2 [&_svg]:size-4"><Busy />{text}</span> : text)}
    </div>
  );
}

type PaymentPage = { /** Whether the block that asked is still there. */ here: RefObject<boolean>; onAnswered: () => void };
/** Opens the payment page of a plan: the one the account has open, or else a new one. The server decides. */
function usePaymentPage({ here, onAnswered }: PaymentPage) {
  const [opening, setOpening] = useState<PaidPlanOffer["id"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const open = async (plan: PaidPlanOffer["id"], every: PayEvery) => {
    if (opening) return;
    setOpening(plan);
    setError(null);
    try {
      const { url } = await api<{ url: string }>("/payments/checkout", "POST", { plan, every });
      // Whoever closed Settings, or went to another section, while the payment page was on its way stays, also if they came
      // back. The block outlives the address while Settings fades out, so both count.
      if (here.current && settingsRoute(window.location)?.section === "usage") window.location.assign(url);
    } catch (e) {
      setError(message(e));
    }
    // Whatever it answered, there may be a page open or a subscription now. Coming back with the browser's own button shows it.
    setOpening(null);
    onAnswered();
  };
  return { opening, error, open };
}

/** The payment page left open. The server asks the provider before giving it, and never gives another one meanwhile. */
function Resume({ resume: { offer, every }, checking, onCheck, ...page }: PaymentPage & { resume: NonNullable<SubscriptionView["resume"]>; checking: boolean; onCheck: () => void }) {
  const { opening, error, open } = usePaymentPage(page);
  return (
    <>
      <div className="flex flex-wrap gap-2 py-2">
        <Button size="sm" className="aria-disabled:opacity-50" aria-disabled={!!opening} onClick={() => void open(offer.id, every)}>{opening && <Busy />}Continue to payment</Button>
        <Button variant="outline" size="sm" className="aria-disabled:opacity-50" aria-disabled={checking} onClick={() => !checking && onCheck()}>Check again</Button>
      </div>
      <p role="alert" className="py-1 text-sm text-destructive empty:hidden">{error}</p>
    </>
  );
}

const EACH: Record<PayEvery, string> = { month: "Paid every month", year: "Paid once a year" };
/** The plans on offer, and how often to pay for them where the server sells more than the month. Choosing one opens the payment page. */
function Plans({ plans, intervals, ...page }: PaymentPage & { plans: PaidPlanOffer[]; intervals: PayEvery[] }) {
  const { opening, error, open } = usePaymentPage(page);
  const [every, setEvery] = useState<PayEvery>("month");
  return (
    <>
      {intervals.length > 1 && (
        <Row label="How often you pay" hint="The limits are the same, and start over every month.">
          <ToggleGroup type="single" variant="outline" size="sm" aria-label="How often you pay" aria-disabled={!!opening} className="shrink-0 aria-disabled:opacity-50" value={every} onValueChange={(next) => next && !opening && setEvery(next as PayEvery)}>
            {intervals.map((each) => <ToggleGroupItem key={each} value={each} className="text-xs">{each === "year" ? "Yearly" : "Monthly"}</ToggleGroupItem>)}
          </ToggleGroup>
        </Row>
      )}
      {plans.map((offer) => (
        <Row key={offer.id} label={offer.name} hint={offerText(offer)}>
          <Button variant="outline" size="sm" className="aria-disabled:opacity-50" aria-disabled={!!opening} onClick={() => void open(offer.id, every)}>{opening === offer.id && <Busy />}Choose {offer.name}</Button>
        </Row>
      ))}
      <p className="py-1 text-[13px] text-muted-foreground">{EACH[every]} until you cancel. You see the price before you pay.</p>
      <p role="alert" className="py-1 text-sm text-destructive empty:hidden">{error}</p>
    </>
  );
}

const LY: Record<PayEvery, string> = { month: "monthly", year: "yearly" };
/** The period paid for and the one after it. The other interval can be chosen for that one until it starts, and withdrawn. */
function PeriodsPaid({ periods, intervals, waiting, onAsked, onRefused }: { periods: Periods; intervals: PayEvery[]; waiting: boolean; onAsked: (asked: Asked) => void; onRefused: () => void }) {
  const { now, next, at, change } = periods, text = periodsText(periods), other = intervals.find((every) => every !== now);
  const ask = (every: PayEvery) => api("/payments/interval", "POST", { every, at });
  return (
    <>
      <Row label="Current period" hint={text.current} />
      <Row label="Next period" hint={text.next}>
        {change && other && (next === now
          ? <Confirmed trigger={`Switch to ${LY[other]}`} busyTrigger="Switching…" waiting={waiting} title={`Pay ${LY[other]} from the next period?`} text={changeText(other, periods)} keep={`Keep ${LY[now]}`} confirm={`Switch to ${LY[other]}`} ask={() => ask(other)} onAsked={() => onAsked(other)} onRefused={onRefused} />
          : <Withdraw waiting={waiting} ask={() => ask(now)} onAsked={() => onAsked(now)} onRefused={onRefused}>Keep {LY[now]}</Withdraw>)}
      </Row>
    </>
  );
}

type Ask = { waiting: boolean; ask: () => Promise<unknown>; onAsked: () => void; /** It failed: what the page shows may be old. */ onRefused?: () => void };
/** Asks the server once at a time, and keeps what it answered when it failed. */
function useAsk({ ask, onAsked, onRefused }: Omit<Ask, "waiting">) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await ask();
      setBusy(false);
      onAsked();
    } catch (e) {
      setError(message(e));
      setBusy(false);
      onRefused?.();
    }
  };
  return { busy, error, send };
}

/** Undoes a change that hasn't happened, so it asks nothing first. */
function Withdraw({ waiting, children, ...asking }: Ask & { children: ReactNode }) {
  const { busy, error, send } = useAsk(asking);
  return (
    <div className="flex max-w-[50%] shrink-0 flex-col items-end gap-1">
      <Button variant="outline" size="sm" className="aria-disabled:opacity-50" aria-disabled={busy || waiting} onClick={() => !waiting && void send()}>{(busy || waiting) && <Busy />}{children}</Button>
      <p role="alert" className="text-right text-sm text-destructive empty:hidden">{error}</p>
    </div>
  );
}

type Question = { title: string; text: string; keep: string; confirm: string; destructive?: boolean };
/** A button that says what it does, and asks, before doing it. */
function Confirmed({ trigger, busyTrigger, waiting, onAsked, ...question }: Ask & Question & { trigger: string; busyTrigger: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={(next) => !busy && !(next && waiting) && setOpen(next)}>
      <AlertDialogTrigger asChild>
        <Button variant="outline" size="sm" className="shrink-0 aria-disabled:opacity-50" aria-disabled={waiting}>{waiting ? busyTrigger : trigger}</Button>
      </AlertDialogTrigger>
      <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <Confirmation {...question} onBusy={setBusy} onAsked={() => { setOpen(false); onAsked(); }} />
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Mounted with the dialog, so an error goes when it closes. */
function Confirmation({ title, text, keep, confirm, destructive, onBusy, ask, ...asking }: Omit<Ask, "waiting"> & Question & { onBusy: (busy: boolean) => void }) {
  const { busy, error, send } = useAsk({
    ...asking,
    ask: () => {
      onBusy(true);
      return ask().finally(() => onBusy(false));
    },
  });
  return (
    <>
      <AlertDialogHeader className="place-items-start text-left">
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription>{text}</AlertDialogDescription>
      </AlertDialogHeader>
      <p role="alert" className="text-sm text-destructive empty:hidden">{error}</p>
      <AlertDialogFooter>
        <AlertDialogCancel disabled={busy}>{keep}</AlertDialogCancel>
        <Button variant={destructive ? "destructive" : "default"} className="aria-disabled:opacity-50" aria-disabled={busy} onClick={() => void send()}>{busy && <Busy />}{confirm}</Button>
      </AlertDialogFooter>
    </>
  );
}
