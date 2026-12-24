import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, CheckCircle2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  FEEDBACK_KINDS, FEEDBACK_SCREENS, MAX_ISSUE_TITLE, MAX_MESSAGE, issueFooter, publicTextProblem, readContext,
  type FeedbackKind, type PublicText, type SentIssue,
} from "../feedback";
import { sendFeedback, useFeedbackOptions, type ApiError, type NewFeedback } from "../feedbackData";
import { browserName, contextLine, reportId, type SentAs } from "../lib/feedback-form";

const KINDS: Record<FeedbackKind, string> = { bug: "Something is broken", idea: "An idea", other: "Something else" };

type Draft = { kind: FeedbackKind; message: string; canContact: boolean; isPublic: boolean; sensitive: boolean; title: string; body: string };
const EMPTY: Draft = { kind: "bug", message: "", canContact: false, isPublic: false, sensitive: false, title: "", body: "" };
// What the account was writing and the id it was last sent under, in memory only: they survive an expired session and a
// look at another page, not a reload.
let kept: { email: string; draft: Draft; sentAs: SentAs | null } | null = null;

/** /feedback: a bug, an idea or anything else, sent to the server's admins and, if the user agrees, to a public GitHub issue. */
export function FeedbackPage({ account, screen, onBack }: { account: { email: string }; screen: string | null; onBack: () => void }) {
  const options = useFeedbackOptions();
  return (
    <div className="min-h-dvh bg-background">
      <div className="mx-auto flex max-w-2xl flex-col gap-6 px-4 py-6 md:py-10">
        <header className="flex items-center gap-2">
          <Button variant="ghost" size="icon-sm" aria-label="Back to library" onClick={onBack}>
            <ArrowLeft />
          </Button>
          <h1 className="text-lg font-semibold">Send feedback</h1>
        </header>
        <main>
          {options.data ? (
            <FeedbackForm account={account} screen={screen} repo={options.data.publicRepo} onBack={onBack} />
          ) : options.data === null ? (
            <p className="rounded-lg border bg-card p-4 text-sm text-muted-foreground">This Linklog server doesn’t take feedback.</p>
          ) : options.error ? (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4">
              <p className="text-sm text-destructive">Could not open the form. Check your connection and try again.</p>
              <Button variant="outline" size="sm" onClick={() => void options.refetch()} disabled={options.isFetching}>Try again</Button>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground" aria-busy="true">Loading…</p>
          )}
        </main>
      </div>
    </div>
  );
}

function FeedbackForm({ account, screen, repo, onBack }: { account: { email: string }; screen: string | null; repo: string | null; onBack: () => void }) {
  const [draft, setDraft] = useState<Draft>(() => (kept?.email === account.email ? kept.draft : EMPTY));
  const [step, setStep] = useState<"write" | "review" | "sent">("write");
  const [agreed, setAgreed] = useState(false);
  const [issue, setIssue] = useState<SentIssue | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const top = useRef<HTMLHeadingElement>(null), body = useRef<HTMLTextAreaElement>(null);
  const [context] = useState(() => readContext({ screen: FEEDBACK_SCREENS.find((s) => s === screen) ?? "library", browser: browserName(navigator.userAgent), width: globalThis.innerWidth }));

  const change = (over: Partial<Draft>) => {
    // What is on its way can't change: the confirmation would throw the edit away.
    if (sending) return;
    const next = { ...draft, ...over };
    kept = { email: account.email, draft: next, sentAs: kept?.email === account.email ? kept.sentAs : null };
    setDraft(next);
    setError("");
  };
  // Each step replaces the one before: the keyboard and a screen reader start at its heading.
  const go = (to: typeof step) => {
    setStep(to);
    setAgreed(false);
    setError("");
  };
  const shown = useRef(step);
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    top.current?.focus();
    window.scrollTo(0, 0);
  }, [step]);

  const isPublic = !!repo && draft.isPublic;
  const text: PublicText = { title: draft.title.trim(), body: draft.body.trim() };
  const titleProblem = isPublic ? publicTextProblem({ title: text.title, body: "" }) : null;
  const bodyProblem = isPublic ? publicTextProblem({ title: "", body: text.body }) : null;
  const problem = titleProblem ?? bodyProblem;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (sending || problem) return;
    if (!draft.message.trim()) return setError("Write a message first.");
    if (isPublic && (!text.title || !text.body)) return setError("Write the public title and text, or keep the report private.");
    if (isPublic && step === "write") return go("review");
    if (isPublic && !agreed) return setError("Tick the box to publish this text, or go back and keep the report private.");
    const report: NewFeedback = {
      kind: draft.kind,
      message: draft.message.trim(),
      canContact: draft.canContact,
      sensitive: !isPublic && draft.sensitive,
      context,
      ...(isPublic && { issue: { ...text, consent: true } }),
    };
    const sentAs = reportId(kept?.email === account.email ? kept.sentAs : null, report);
    kept = { email: account.email, draft, sentAs };
    setSending(true);
    setError("");
    try {
      const sent = await sendFeedback(sentAs.id, report);
      // Unless the page was left and opened again, and something else is being written by now.
      if (kept?.draft === draft) kept = null;
      setIssue(sent.issue);
      go("sent");
    } catch (e) {
      const status = (e as ApiError).status;
      setError(`${status ? (e as Error).message : "Could not reach Linklog."} Your text is still here.`);
    } finally {
      setSending(false);
    }
  };

  const sensitive = <Check id="feedback-sensitive" checked={draft.sensitive} onChange={(on) => change({ sensitive: on })} label="It’s sensitive: never make anything public about it" help="For a security problem or personal data." />;

  if (step === "sent")
    return (
      <SentReport
        headingRef={top}
        issue={issue}
        onBack={onBack}
        onAnother={() => {
          setDraft(EMPTY);
          setIssue(null);
          go("write");
        }}
      />
    );

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-6">
      {step === "review" && repo ? (
        <ReviewIssue headingRef={top} repo={repo} kind={draft.kind} issue={text} agreed={agreed} onAgree={(on) => { setAgreed(on); setError(""); }} />
      ) : (
        <>
          <h2 ref={top} tabIndex={-1} className="sr-only">Your report</h2>
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-medium">What is it about?</legend>
            {FEEDBACK_KINDS.map((kind) => (
              <Choice key={kind} name="kind" value={kind} checked={draft.kind === kind} onChoose={() => change({ kind })} label={KINDS[kind]} />
            ))}
          </fieldset>
          <div className="flex flex-col gap-2">
            <Label htmlFor="feedback-message">Message</Label>
            <Textarea id="feedback-message" className="min-h-32" maxLength={MAX_MESSAGE} value={draft.message} onChange={(e) => change({ message: e.target.value })} aria-describedby="feedback-message-help" />
            <p id="feedback-message-help" className="text-xs text-muted-foreground">
              Only the admins of this Linklog server read it. Leave out passwords and API keys. {draft.message.length > MAX_MESSAGE * 0.8 && `${draft.message.length} of ${MAX_MESSAGE} characters.`}
            </p>
          </div>
          {!repo && sensitive}
          {repo && (
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 text-sm font-medium">Who can see it?</legend>
              <Choice name="visibility" value="private" checked={!draft.isPublic} onChoose={() => change({ isPublic: false })} label="Only the admins" help="They may open a public issue about it in their own words, without your details." />
              {!draft.isPublic && <div className="ml-6">{sensitive}</div>}
              <Choice
                name="visibility"
                value="public"
                checked={draft.isPublic}
                onChoose={() => change({ isPublic: true, sensitive: false })}
                label="The admins, and a public issue on GitHub"
                help={`Anyone can read the text you choose at github.com/${repo}. You review it before it is published.`}
              />
            </fieldset>
          )}
          {isPublic && (
            <div className="flex flex-col gap-4 rounded-lg border bg-card p-4">
              <div className="flex flex-col gap-2">
                <Label htmlFor="feedback-title">Public title</Label>
                <Input id="feedback-title" maxLength={MAX_ISSUE_TITLE} value={draft.title} onChange={(e) => change({ title: e.target.value })} aria-invalid={!!titleProblem} aria-describedby={titleProblem ? "feedback-title-problem" : undefined} />
                {titleProblem && <p id="feedback-title-problem" role="alert" className="text-sm text-destructive">{titleProblem}</p>}
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="feedback-body">Public text</Label>
                <Textarea ref={body} id="feedback-body" className="min-h-28" maxLength={MAX_MESSAGE} value={draft.body} onChange={(e) => change({ body: e.target.value })} aria-invalid={!!bodyProblem} aria-describedby={`feedback-body-help${bodyProblem ? " feedback-body-problem" : ""}`} />
                <p id="feedback-body-help" className="text-xs text-muted-foreground">Write it for everyone: no names, no private links, nothing from your library.</p>
                {bodyProblem && <p id="feedback-body-problem" role="alert" className="text-sm text-destructive">{bodyProblem}</p>}
                {!draft.body && draft.message.trim() && (
                  <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => { change({ body: draft.message }); body.current?.focus(); }}>Copy my message here</Button>
                )}
              </div>
            </div>
          )}
          <Check id="feedback-contact" checked={draft.canContact} onChange={(canContact) => change({ canContact })} label="You can email me about this" help={`The admins see ${account.email} with the report only if you tick this.`} />
          <p className="text-xs text-muted-foreground">Sent with it, for the admins only: {contextLine(context)}. Never your links, tags or tabs.</p>
        </>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap gap-2">
        {/* Not `disabled` while it sends: that drops the keyboard's focus, and a failure is answered with a second try. */}
        <Button type="submit" className="aria-disabled:opacity-50" aria-disabled={sending} disabled={!!problem}>
          {sending && <Loader2 className="animate-spin" />}
          {sending ? "Sending…" : step === "review" ? "Send and publish" : isPublic ? "Review public issue" : "Send feedback"}
        </Button>
        {step === "review" && <Button type="button" variant="outline" disabled={sending} onClick={() => go("write")}>Back to edit</Button>}
      </div>
    </form>
  );
}

/** The last look before publishing: the exact public text, and the agreement that the server also requires. */
export function ReviewIssue({ repo, kind, issue, agreed, onAgree, headingRef }: { repo: string; kind: FeedbackKind; issue: PublicText; agreed: boolean; onAgree: (on: boolean) => void; headingRef?: React.Ref<HTMLHeadingElement> }) {
  return (
    <section aria-labelledby="review-title" className="flex flex-col gap-4">
      <div>
        <h2 id="review-title" ref={headingRef} tabIndex={-1} className="text-sm font-semibold outline-none">Review the public issue</h2>
        <p className="text-sm text-muted-foreground">Only this goes to github.com/{repo}. Your message, your email and the rest of the report stay private.</p>
      </div>
      <div className="flex flex-col gap-3 rounded-lg border bg-card p-4">
        <h3 className="text-base font-semibold [overflow-wrap:anywhere]">{issue.title}</h3>
        <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{issue.body}</p>
        <p className="border-t pt-3 text-xs text-muted-foreground">{issueFooter(kind, "a random code")}</p>
      </div>
      <Check id="feedback-agree" checked={agreed} onChange={onAgree} label="Publish this text on GitHub, where anyone can read it" help="It stays public even if you delete your Linklog account." />
    </section>
  );
}

export function SentReport({ issue, onAnother, onBack, headingRef }: { issue: SentIssue | null; onAnother: () => void; onBack: () => void; headingRef?: React.Ref<HTMLHeadingElement> }) {
  return (
    <section aria-labelledby="sent-title" className="flex flex-col gap-4 rounded-lg border bg-card p-4">
      <div className="flex items-start gap-3">
        <CheckCircle2 aria-hidden className="mt-0.5 size-5 shrink-0" />
        <div className="flex min-w-0 flex-col gap-1 text-sm">
          <h2 id="sent-title" ref={headingRef} tabIndex={-1} className="font-semibold outline-none">Thanks, we got your report</h2>
          <p>It is saved in the admins’ private inbox.</p>
          {issue?.state === "published" && issue.url && (
            <p>
              The text you agreed to is now a <a className="underline underline-offset-4" href={issue.url} target="_blank" rel="noreferrer">public issue on GitHub</a>.
            </p>
          )}
          {issue && issue.state !== "published" && (
            <p>{issue.state === "failed" ? "The public issue could not be created." : "GitHub has not confirmed the public issue yet."} An admin can take it from here. You don’t need to send it again.</p>
          )}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button onClick={onBack}>Back to library</Button>
        <Button variant="outline" onClick={onAnother}>Send another</Button>
      </div>
    </section>
  );
}

/** One option of a group, as a native radio: arrow keys move between them. */
function Choice({ name, value, checked, onChoose, label, help }: { name: string; value: string; checked: boolean; onChoose: () => void; label: string; help?: string }) {
  const id = `feedback-${name}-${value}`;
  return (
    <div className="flex items-start gap-2">
      <input type="radio" id={id} name={name} value={value} checked={checked} onChange={onChoose} aria-describedby={help && `${id}-help`} className="mt-0.5 size-4 shrink-0 accent-primary" />
      <OptionText id={id} label={label} help={help} />
    </div>
  );
}

export function Check({ id, checked, onChange, label, help }: { id: string; checked: boolean; onChange: (on: boolean) => void; label: string; help?: string }) {
  return (
    <div className="flex items-start gap-2">
      <Checkbox id={id} className="mt-0.5" checked={checked} onCheckedChange={(on) => onChange(on === true)} aria-describedby={help && `${id}-help`} />
      <OptionText id={id} label={label} help={help} />
    </div>
  );
}

const OptionText = ({ id, label, help }: { id: string; label: ReactNode; help?: string }) => (
  <div className="flex min-w-0 flex-col gap-0.5">
    <Label htmlFor={id} className="leading-snug font-normal">{label}</Label>
    {help && <p id={`${id}-help`} className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{help}</p>}
  </div>
);
