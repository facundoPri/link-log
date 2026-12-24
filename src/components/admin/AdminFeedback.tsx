import { useRef, useState, type FormEvent } from "react";
import { ExternalLink, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  FEEDBACK_STATUSES, MAX_ISSUE_TITLE, MAX_MESSAGE, MAX_NOTE, issueFooter, publicTextProblem,
  type FeedbackItem, type FeedbackKind, type FeedbackStatus, type IssueError,
} from "../../feedback";
import { useFeedbackInbox, useFeedbackOptions, useWriteReport } from "../../feedbackData";
import { contextLine } from "../../lib/feedback-form";
import { relativeTime } from "../../lib/time";
import { Check } from "../settings/FeedbackSection";

const KINDS: Record<FeedbackKind, string> = { bug: "Bug", idea: "Idea", other: "Other" };
const STATUSES: Record<FeedbackStatus, string> = { new: "New", triaged: "Triaged", planned: "Planned", closed: "Closed" };
const WHY: Record<IssueError, string> = {
  access: "GitHub refused the access. Check FEEDBACK_GITHUB_REPO, and that FEEDBACK_GITHUB_TOKEN can write issues there.",
  issues_disabled: "Issues are turned off in that repository.",
  rejected: "GitHub did not accept the text.",
  rate_limited: "GitHub asked to slow down. Wait a few minutes.",
  not_configured: "This server had no GitHub repository configured.",
  limit: "Authors had reached the daily limit of public issues.",
};
const field = "h-9 rounded-md border border-input bg-transparent px-2 text-base outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 md:text-sm dark:bg-input/30";

/** /admin/feedback: what users reported, private until an admin or the author publishes a text about it. */
export function AdminFeedbackSection() {
  const [status, setStatus] = useState<FeedbackStatus | "all">("new");
  const inbox = useFeedbackInbox(status);
  const repo = useFeedbackOptions().data?.publicRepo ?? null;
  const items = inbox.data?.pages.flatMap((p) => p.items);
  return (
    <section aria-label="Feedback" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">Feedback</h2>
          <p className="text-xs text-muted-foreground">{repo ? `Private. Only what you publish goes to github.com/${repo}.` : "Private. This server has no GitHub repository for public issues."}</p>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor="feedback-filter">Show</Label>
          <select id="feedback-filter" className={field} value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
            {FEEDBACK_STATUSES.map((s) => <option key={s} value={s}>{STATUSES[s]}</option>)}
            <option value="all">All</option>
          </select>
        </div>
      </div>
      {!items ? (
        inbox.error ? (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4">
            <p className="text-sm text-destructive">{inbox.error.message}</p>
            <Button variant="outline" size="sm" onClick={() => void inbox.refetch()} disabled={inbox.isFetching}>Try again</Button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground" aria-busy="true">Loading…</p>
        )
      ) : !items.length ? (
        <p className="rounded-lg border bg-card p-4 text-sm text-muted-foreground">{status === "all" ? "No feedback yet." : `Nothing ${STATUSES[status].toLowerCase()}.`}</p>
      ) : (
        <ul aria-label="Reports" className="flex flex-col gap-3">
          {items.map((item) => <li key={item.id}><FeedbackReport item={item} repo={repo} /></li>)}
        </ul>
      )}
      {inbox.hasNextPage && (
        <Button variant="outline" className="self-center" onClick={() => void inbox.fetchNextPage()} disabled={inbox.isFetchingNextPage}>
          {inbox.isFetchingNextPage ? "Loading…" : "Show more"}
        </Button>
      )}
    </section>
  );
}

export function FeedbackReport({ item, repo }: { item: FeedbackItem; repo: string | null }) {
  const { update } = useWriteReport();
  const [note, setNote] = useState(item.note);
  const [publishing, setPublishing] = useState(false);
  // One change at a time, in the order they were made. Nothing is disabled meanwhile: the keyboard would lose its place.
  const queue = useRef(Promise.resolve());
  const save = (change: Parameters<typeof update>[1], done: string) => {
    queue.current = queue.current.then(async () => {
      try {
        await update(item.id, change);
        toast.success(done);
      } catch (error) {
        toast.error((error as Error).message);
      }
    });
  };
  const { issue } = item;
  // Closing the dialog returns the focus to what opened it, or to the report when that is gone: it was published.
  const card = useRef<HTMLElement>(null), opener = useRef<HTMLButtonElement>(null);
  return (
    <article ref={card} tabIndex={-1} aria-label={`${KINDS[item.kind]}, ${relativeTime(item.createdAt)}`} className="flex flex-col gap-4 rounded-lg border bg-card p-4 outline-none">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <Badge variant="secondary">{KINDS[item.kind]}</Badge>
        {item.sensitive && <Badge variant="destructive">Sensitive</Badge>}
        <time dateTime={item.createdAt}>{relativeTime(item.createdAt)}</time>
        <span className="[overflow-wrap:anywhere]">{item.email ?? "No contact"}</span>
        <span>{contextLine(item.context)}</span>
      </div>
      <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{item.message}</p>
      <div className="flex flex-col gap-3 border-t pt-4">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          <div className="flex items-center gap-2">
            <Label htmlFor={`status-${item.id}`}>Status</Label>
            <select
              id={`status-${item.id}`}
              className={field}
              value={item.status}
              onChange={(e) => save({ status: e.target.value as FeedbackStatus }, `Marked as ${STATUSES[e.target.value as FeedbackStatus].toLowerCase()}`)}
            >
              {FEEDBACK_STATUSES.map((s) => <option key={s} value={s}>{STATUSES[s]}</option>)}
            </select>
          </div>
          {item.sensitive === "author" ? (
            <p className="text-sm text-muted-foreground">The author marked it as sensitive: it can’t be made public.</p>
          ) : (
            (!issue || issue.state === "failed") && <Check id={`sensitive-${item.id}`} checked={item.sensitive === "admin"} onChange={(on) => save({ sensitive: on }, on ? "Marked as sensitive" : "No longer sensitive")} label="Sensitive: never make it public" />
          )}
        </div>
        <form
          className="flex flex-col gap-2 sm:flex-row sm:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            if (note.trim() !== item.note) save({ note }, "Note saved");
          }}
        >
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Label htmlFor={`note-${item.id}`}>Private note</Label>
            <Textarea id={`note-${item.id}`} className="min-h-9" rows={1} maxLength={MAX_NOTE} value={note} onChange={(e) => setNote(e.target.value)} />
          </div>
          <Button type="submit" variant="outline" className="self-start aria-disabled:opacity-50 sm:self-auto" aria-disabled={note.trim() === item.note}>Save note</Button>
        </form>
        {issue?.state === "published" && issue.url ? (
          <p className="text-sm">
            <a className="inline-flex items-center gap-1 underline underline-offset-4" href={issue.url} target="_blank" rel="noreferrer">
              Public issue #{issue.number}
              <ExternalLink aria-hidden className="size-3.5" />
            </a>
            <span className="text-muted-foreground"> · text agreed by {issue.by === "author" ? "the author" : "an admin"}</span>
          </p>
        ) : (
          repo && !item.sensitive && (
            <div className="flex flex-wrap items-center gap-3">
              {issue && (
                <p className="min-w-0 basis-full text-sm text-destructive">
                  {issue.state === "failed" ? `Not published. ${issue.error ? WHY[issue.error] : ""}` : issue.state === "sending" ? "Being published." : "GitHub’s answer got lost, so the issue may already exist. Trying again looks for it first."}
                </p>
              )}
              <Button ref={opener} variant="outline" size="sm" onClick={() => setPublishing(true)}>{issue ? "Try again…" : "Create public issue…"}</Button>
            </div>
          )
        )}
      </div>
      {publishing && repo && <PublishDialog item={item} repo={repo} onClose={() => setPublishing(false)} onClosed={() => (opener.current ?? card.current)?.focus()} />}
    </article>
  );
}

/** Where an admin writes and confirms the public text. The author's own words are offered only if they agreed to publish them. */
function PublishDialog({ item, repo, onClose, onClosed }: { item: FeedbackItem; repo: string; onClose: () => void; onClosed: () => void }) {
  const { publish, refresh } = useWriteReport();
  const [title, setTitle] = useState(item.issue?.title ?? "");
  const [body, setBody] = useState(item.issue?.body ?? "");
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const problem = publicTextProblem({ title, body });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const { issue } = await publish(item.id, { title: title.trim(), body: body.trim() });
      if (issue?.state === "published") {
        toast.success(`Public issue #${issue.number} is on GitHub`);
        return onClose();
      }
      setError(issue?.error ? `Not published. ${WHY[issue.error]}` : "GitHub’s answer got lost, so the issue may already exist. Try again in two minutes.");
    } catch (e) {
      setError((e as Error).message);
      void refresh();
    }
    setBusy(false);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto" onCloseAutoFocus={(e) => { e.preventDefault(); onClosed(); }}>
        <DialogHeader>
          <DialogTitle>Public issue on GitHub</DialogTitle>
          <DialogDescription>
            {item.issue?.by === "author" ? "The author agreed to publish this text." : "The author did not agree to publish their words. Write your own summary, without names, addresses or links from their library."} Anyone can read it at github.com/{repo}.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <Label htmlFor="issue-title">Public title</Label>
            <Input id="issue-title" required maxLength={MAX_ISSUE_TITLE} value={title} onChange={(e) => { setTitle(e.target.value); setReviewed(false); }} />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="issue-body">Public text</Label>
            <Textarea id="issue-body" required className="max-h-60 min-h-28" maxLength={MAX_MESSAGE} value={body} onChange={(e) => { setBody(e.target.value); setReviewed(false); }} aria-describedby="issue-footer" />
            <p id="issue-footer" className="text-xs text-muted-foreground">Linklog adds: {issueFooter(item.kind, "a random code")}</p>
          </div>
          <Check id="issue-reviewed" checked={reviewed} onChange={setReviewed} label="I reviewed this text: it has no personal data and nothing from a library" />
          {(problem || error) && <p role="alert" className="text-sm text-destructive">{problem ?? error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
            <Button type="submit" className="aria-disabled:opacity-50" aria-disabled={busy} disabled={!reviewed || !!problem || !title.trim() || !body.trim()}>
              {busy && <Loader2 className="animate-spin" />}
              {busy ? "Publishing…" : "Publish on GitHub"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
