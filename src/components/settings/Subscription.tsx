import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type ReactNode, type RefObject } from "react";
import { Loader2 } from "lucide-react";
import { api } from "../../api";
import { cancelText, changeText, INTERVAL, offerText, periodsText, priceText, type Periods, type SubscriptionView, type Waiting } from "../../lib/subscription";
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
  end: "Waiting for the end of your last subscription to be confirmed…",
};
const LATE: Record<Waiting, string> = {
  payment: "This is taking longer than usual. Don’t pay again: your plan shows here once the payment is confirmed.",
  cancel: "The cancellation hasn’t been confirmed yet, so you may still be charged. You can check again, or cancel again.",
  change: "The change hasn’t been confirmed yet, so your plan may still renew as it is. You can check again, or ask for it again.",
  end: "The payment provider hasn’t confirmed it yet. Waiting for it keeps you from being charged twice.",
};

/** Settings › Usage, only where the server has payments: the plan, choosing one, how it will be paid once it ends, and cancelling. */
export function Subscription({ payments, onHelp }: { payments: Payments; /** Opens the way to write to the people who run this server, if it has one. */ onHelp?: () => void }) {
  const { view, waiting, late, checking, failed, unchanged, cancelled, changed, refresh, checkAgain, stuck } = useConfirmation(payments);
  const { resume, periods } = view;
  /** Why the last change was refused. It stays here, because what offered that change goes. */
  const [refusal, setRefusal] = useState<string | null>(null);
  const change = async (every: PayEvery, at: string) => {
    setRefusal(null);
    try {
      await api("/payments/interval", "POST", { every, at });
    } catch (e) {
      if ((e as { data?: { code?: string } }).data?.code !== "interval-refused") throw e;
      setRefusal(message(e));
    } finally {
      // Whatever it answered, the server wrote the request down or knows better.
      await changed();
    }
  };
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => void (here.current = false);
  }, []);
  // A screen reader hears what changed, whoever changed it.
  const said = view.refund ? `${view.text} ${view.refund}` : view.text;
  const [shown, setShown] = useState(said);
  const [news, setNews] = useState("");
  if (shown !== said) {
    setShown(said);
    setNews(`${view.name}. ${said}`);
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
          <AskFirst trigger="Cancel subscription" busyTrigger="Cancelling…" waiting={waiting === "cancel" && !late} title="Cancel your subscription?" text={cancelText(payments)} keep="Keep it" confirm="Cancel subscription" destructive onConfirm={() => api("/payments/cancel", "POST", {}).then(cancelled)} />
        )}
      </Row>
      {view.refund && <p className="py-1 text-[13px] text-muted-foreground">{view.refund}</p>}
      {view.grace && (
        <p className="py-1 text-[13px] text-muted-foreground">
          {view.grace}{onHelp && <> If you need help, <Help onHelp={onHelp} /> and let us email you.</>}
        </p>
      )}
      {periods && <PeriodsPaid periods={periods} intervals={payments.every} waiting={waiting === "change" && !late} onChange={change} />}
      <p role="alert" className="py-1 text-sm text-destructive empty:hidden">{refusal}</p>
      <p role="status" className="sr-only">{news}</p>
      <Progress waiting={waiting} late={late} checking={!!resume && checking} unchanged={!!resume && unchanged} />
      {resume && <Resume resume={resume} checking={checking} onCheck={checkAgain} here={here} onAnswered={refresh} />}
      {waiting && (late || failed) && <Button variant="outline" size="sm" className="mb-2" onClick={checkAgain}>Check again</Button>}
      <p role="alert" className="py-1 text-sm text-destructive empty:hidden">{failed}</p>
      {/* A report only carries the address if its author lets it, and nothing else in it says whose subscription it is. */}
      <p role="status" className={stuck && onHelp ? "py-1 text-[13px] text-muted-foreground" : "sr-only"}>
        {stuck && onHelp && <>
          If checking again doesn’t help, <Help onHelp={onHelp} /> and let us email you, so that someone can find your subscription.
        </>}
      </p>
      {/* What it says is about these plans on offer: it goes with them. */}
      {view.choose && <Plans plans={payments.plans} intervals={payments.every} initial={view.chosen ?? "month"} here={here} onAnswered={refresh} />}
    </div>
  );
}

/** Opens Send feedback, from inside a sentence. */
const Help = ({ onHelp }: { onHelp: () => void }) => (
  <button type="button" className="rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={onHelp}>send feedback</button>
);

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
function Plans({ plans, intervals, initial, ...page }: PaymentPage & { plans: PaidPlanOffer[]; intervals: PayEvery[]; /** The interval set until another is picked. */ initial: PayEvery }) {
  const { opening, error, open } = usePaymentPage(page);
  const [picked, setPicked] = useState<PayEvery | null>(null), every = picked ?? initial;
  return (
    <>
      {intervals.length > 1 && (
        <Row label="How often you pay" hint="The limits are the same, and start over every month.">
          <ToggleGroup type="single" variant="outline" size="sm" aria-label="How often you pay" aria-disabled={!!opening} className="shrink-0 aria-disabled:opacity-50" value={every} onValueChange={(next) => next && !opening && setPicked(next as PayEvery)}>
            {intervals.map((each) => <ToggleGroupItem key={each} value={each} className="text-xs">{INTERVAL[each].name}</ToggleGroupItem>)}
          </ToggleGroup>
        </Row>
      )}
      {plans.map((offer) => {
        const price = priceText(offer, every);
        return (
          <Row key={offer.id} label={offer.name} hint={<>{price && <span className="mb-1 block"><span className="text-sm text-foreground">{price.total}</span>{price.saving && <span className="block">{price.saving}</span>}</span>}{offerText(offer)}</>}>
            <Button variant="outline" size="sm" className="aria-disabled:opacity-50" aria-disabled={!!opening} onClick={() => void open(offer.id, every)}>{opening === offer.id && <Busy />}Choose {offer.name}</Button>
          </Row>
        );
      })}
      {/* Only the payment simulator gives prices, so where there are some they are its own. */}
      <p className="py-1 text-[13px] text-muted-foreground">{EACH[every]} until you cancel. {plans.some((offer) => offer.price) ? "Test prices: no money moves." : "You see the price before you pay."}</p>
      <p role="alert" className="py-1 text-sm text-destructive empty:hidden">{error}</p>
    </>
  );
}

/**
 * The period paid for and what comes after it. The other interval can be chosen for that until the period ends: the plan then
 * doesn't renew, and it is paid for by hand. Once that is confirmed, choosing the other one again changes nothing else.
 */
function PeriodsPaid({ periods, intervals, waiting, onChange }: { periods: Periods; intervals: PayEvery[]; waiting: boolean; onChange: (every: PayEvery, at: string) => Promise<void> }) {
  const { now, chosen, confirmed, at } = periods, text = periodsText(periods);
  return (
    <>
      <Row label="Current period" hint={text.current} />
      <Row label="Next period" hint={text.next}>
        <div className="flex max-w-[50%] shrink-0 flex-col items-end gap-2">
          {intervals.filter((every) => every !== (confirmed ? chosen : now)).map((every) => {
            const { as } = INTERVAL[every], ask = () => onChange(every, at);
            // A renewal meanwhile closes the dialog: open, it would go on to ask about another period.
            return confirmed
              ? <Instead key={every} onChoose={ask}>Choose {as} instead</Instead>
              : <AskFirst key={`${every} ${at}`} trigger={`Switch to ${as}`} busyTrigger="Switching…" waiting={waiting} title={`Pay ${as} from the next period?`} text={changeText(every, periods)} keep={chosen ? "Close" : `Keep ${INTERVAL[now].as}`} confirm={`Switch to ${as}`} onConfirm={ask} />;
          })}
        </div>
      </Row>
    </>
  );
}

/** Runs `ask` once at a time, and keeps why it failed. */
function useAsk(ask: () => Promise<unknown>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Whether it went through. */
  const send = async () => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    const failure = await ask().then(() => null, message);
    setError(failure);
    setBusy(false);
    return failure === null;
  };
  return { busy, error, send };
}

/** Changes what will be paid for by hand. It charges nothing and can be changed back, so it asks nothing first. */
function Instead({ onChoose, children }: { onChoose: () => Promise<unknown>; children: ReactNode }) {
  const { busy, error, send } = useAsk(onChoose);
  return (
    <>
      <Button variant="outline" size="sm" className="aria-disabled:opacity-50" aria-disabled={busy} onClick={() => !busy && void send()}>{busy && <Busy />}{children}</Button>
      <p role="alert" className="text-right text-sm text-destructive empty:hidden">{error}</p>
    </>
  );
}

type Question = { title: string; text: string; keep: string; confirm: string; destructive?: boolean; onConfirm: () => Promise<unknown> };
/** A button that says what it does, and asks, before doing it. */
function AskFirst({ trigger, busyTrigger, waiting, ...question }: Question & { trigger: string; busyTrigger: string; waiting: boolean }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={(next) => !busy && !(next && waiting) && setOpen(next)}>
      <AlertDialogTrigger asChild>
        <Button variant="outline" size="sm" className="shrink-0 aria-disabled:opacity-50" aria-disabled={waiting}>{waiting ? busyTrigger : trigger}</Button>
      </AlertDialogTrigger>
      <AlertDialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <Confirmation {...question} onBusy={setBusy} onDone={() => setOpen(false)} />
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Mounted with the dialog, so an error goes when it closes. */
function Confirmation({ title, text, keep, confirm, destructive, onConfirm, onBusy, onDone }: Question & { onBusy: (busy: boolean) => void; onDone: () => void }) {
  const { busy, error, send } = useAsk(onConfirm);
  const yes = async () => {
    onBusy(true);
    const done = await send();
    onBusy(false);
    if (done) onDone();
  };
  return (
    <>
      <AlertDialogHeader className="place-items-start text-left">
        <AlertDialogTitle>{title}</AlertDialogTitle>
        <AlertDialogDescription className="whitespace-pre-line">{text}</AlertDialogDescription>
      </AlertDialogHeader>
      <p role="alert" className="text-sm text-destructive empty:hidden">{error}</p>
      <AlertDialogFooter>
        {/* What failed may have been done all the same, so closing keeps nothing. */}
        <AlertDialogCancel disabled={busy}>{error ? "Close" : keep}</AlertDialogCancel>
        <Button variant={destructive ? "destructive" : "default"} className="aria-disabled:opacity-50" aria-disabled={busy} onClick={() => !busy && void yes()}>{busy && <Busy />}{confirm}</Button>
      </AlertDialogFooter>
    </>
  );
}
