import { useEffect, useRef, useState, type ReactNode } from "react";
import { Activity, Ban, Check, ChevronDown, CircleAlert, Clock, Library, Loader2, RotateCw, X } from "lucide-react";
import { toast } from "sonner";
import { activityGroups } from "../activity";
import { api } from "../api";
import { BATCH_WORDS } from "../batches";
import { useBatchJobs, useCancelBatches, useInvalidateBatches } from "../entities";
import { failureMessage, jobProgress } from "../failures";
import { isLive, useLibrary, useOpenFailures, usePatchLibrary } from "../library";
import { toastError } from "../saveLimit";
import { activityLens } from "../lib/activity-lens";
import { duration, plural } from "../lib/format";
import { timeOf } from "../lib/link-limit";
import { relativeTime } from "../lib/time";
import type { Batch, Job, Lens, LibraryPatch, OpenFailure } from "../types";
import { LabelTip } from "./LabelTip";
import { LensVerdict } from "./LensVerdict";
import { RailButton } from "./RailButton";
import { ReadError } from "./settings/parts";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type BatchConfig = { lens?: Lens; source?: "api" | "slack"; apiKeyName?: string; teamName?: string };
function config(b: Batch): BatchConfig {
  try {
    return JSON.parse(b.config) as BatchConfig;
  } catch {
    return {};
  }
}
const configLens = (b: Batch) => config(b).lens;

export function batchLabel(b: Batch) {
  // Links sent with an API key name the key, links from Slack their workspace; batches without a source are Web.
  if (b.kind === "extract") {
    const { source, apiKeyName, teamName } = config(b);
    if (source === "slack") return `Extract context · Slack · ${teamName ?? ""}`;
    return source === "api" ? `Extract context · API · ${apiKeyName ?? ""}` : "Extract context";
  }
  if (b.kind === "preview") return "Fetch preview";
  if (b.kind === "autotag") return "Auto-tag";
  if ((b.kind as string) === "query") return "Ask (legacy)";
  if (b.kind === "browser-autogroup") return "Autogroup · open tabs";
  if (b.kind === "browser-lens") return `Browser lens: ${configLens(b)?.name ?? ""}`;
  const name = configLens(b)?.name ?? "";
  return `Lens: ${name}`;
}

/**
 * Cancel and retry from the sheet. Each answers with the library, which goes into the cache; the jobs
 * of every batch may have changed too, so their queries revalidate.
 */
function useActivityActions() {
  const patchLibrary = usePatchLibrary();
  const invalidateBatches = useInvalidateBatches();
  const cancelBatches = useCancelBatches();
  const apply = async <T extends LibraryPatch>(request: Promise<T>, message: (data: T) => string) => {
    try {
      const data = await request;
      patchLibrary(data);
      void invalidateBatches();
      toast(message(data));
    } catch (e) {
      toastError(e);
    }
  };
  return {
    retryFailed: (id: string, ids: string[]) =>
      apply(api<LibraryPatch & { skipped?: string[] }>(`/batches/${id}/retry`, "POST", { ids }), (data) =>
        data.skipped?.length ? `Retrying; ${data.skipped.length} without content were skipped` : "Retrying",
      ),
    // One job, whether queued, waiting or running. Cancelling an extraction also cancels the jobs waiting for it.
    cancelJob: (job: Job) =>
      apply(api<LibraryPatch & { dependents?: number }>(`/jobs/${job.id}`, "DELETE"), (data) =>
        data.dependents ? `Cancelled, and ${data.dependents} waiting for that extraction` : "Cancelled",
      ),
    cancelBatch: (id: string) => cancelBatches([id]),
  };
}

/** How long a finished job took, its wait included; one still open, cancelled, or stopped with its batch has none. */
export const jobTook = (j: Pick<Job, "step" | "created_at" | "completed_at">) =>
  j.completed_at && j.step !== "Cancelled" && j.step !== "Stopped" ? duration(Date.parse(j.completed_at) - Date.parse(j.created_at)) : "";

const isCancelled = (j: Job) => j.step === "Cancelled";
const isFailed = (j: Job) => j.status === "failed" && !isCancelled(j);
const reasonOf = (j: Pick<Job, "error" | "reason">) => j.error ?? failureMessage(j.reason) ?? "Something went wrong.";
/** Grouped by what went wrong, the most common first. */
function byReason<T extends Pick<Job, "error" | "reason">>(failed: T[]): [string, T[]][] {
  const groups = new Map<string, T[]>();
  for (const j of failed) {
    const reason = reasonOf(j);
    const group = groups.get(reason);
    if (group) group.push(j);
    else groups.set(reason, [j]);
  }
  return [...groups].sort((a, b) => b[1].length - a[1].length);
}

const actionOf = (b: Batch) => (b.kind === "extract" ? "Extract context" : batchLabel(b));
function sourceOf(b: Batch) {
  const { source, apiKeyName, teamName } = config(b);
  if (source === "slack") return `Slack · ${teamName ?? ""}`;
  if (source === "api") return `API · ${apiKeyName ?? ""}`;
  return b.kind.startsWith("browser") ? "Browser" : "Web";
}
const itemsOf = (b: Batch) => plural(b.total, BATCH_WORDS[b.kind].noun);
const dayMonth = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" });
/** "2:23 PM" today, "Yesterday", then "Dec 20". */
export function whenOf(iso: string, now = new Date()) {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const at = new Date(iso);
  if (at >= midnight) return timeOf(iso);
  midnight.setDate(midnight.getDate() - 1);
  return at >= midnight ? "Yesterday" : dayMonth.format(at);
}
/** From the batch's start to the end of its last job; nothing while it runs. */
function batchTook(b: Batch, jobs: Job[]) {
  const ended = jobs.flatMap((j) => (j.completed_at ? [Date.parse(j.completed_at)] : []));
  return b.active || !ended.length ? "" : duration(Math.max(...ended) - Date.parse(b.created_at));
}

/** What the sidebar says about Activity: whether its panel is open, something runs, and a failure is open. */
export type ActivityMark = { open: boolean; running: boolean; failed: boolean };

/** The sidebar's way into Activity, as a row or as the rail's icon. It says whether something runs or failed; how much waits in the panel. */
export function ActivityButton({ rail, open, running, failed, onClick }: ActivityMark & { rail?: boolean; onClick: () => void }) {
  const state = [running && "running", failed && "needs attention"].filter(Boolean).join(", ");
  const icon = running ? <Loader2 className="size-4 animate-spin" /> : <Activity className="size-4" />;
  if (rail)
    return (
      <RailButton label={state ? `Activity: ${state}` : "Activity"} active={open} expanded={open} data-activity onClick={onClick}>
        {icon}
        {failed && <span aria-hidden className="absolute right-1 top-1 size-1.5 rounded-full bg-destructive ring-2 ring-sidebar" />}
      </RailButton>
    );
  return (
    <Button
      variant="ghost"
      data-activity
      aria-expanded={open}
      onClick={onClick}
      className="h-7 w-full justify-start gap-2 px-2 text-[13px] font-normal text-sidebar-foreground aria-expanded:bg-accent aria-expanded:font-medium"
    >
      {icon}
      Activity
      {state && <span className="sr-only">: {state}</span>}
      {failed && <span aria-hidden className="ml-auto size-1.5 shrink-0 rounded-full bg-destructive" />}
    </Button>
  );
}

const EARLIER_SHOWN = 8;
type PanelProps = {
  onClose: () => void;
  /** Escape inside the panel. */
  onEscape: () => void;
  /** Shows the library's Needs attention, where a failed extraction is fixed. */
  onShowAttention: () => void;
  onOpenLink: (id: string) => void;
  className?: string;
};

/** Activity: what runs, what failed and is still open, and what ran before. Each batch opens in place. */
export function ActivityPanel({ onClose, onEscape, onShowAttention, onOpenLink, className }: PanelProps) {
  const library = useLibrary();
  const failures = useOpenFailures();
  const { refetch } = library;
  // Shows what the cache holds right away and reads the latest each time it opens; the failures are read again with it.
  useEffect(() => void refetch(), [refetch]);
  // Kept here, so a batch stays open when it finishes and moves to another group.
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [all, setAll] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const { running, attention, earlier } = activityGroups(library.data?.batches ?? [], failures.data);
  const open = failures.data?.failures;
  const lenses = new Set(library.data?.lenses.map((l) => l.id));
  const batchRow = (b: Batch) => (
    <BatchRow
      key={b.id}
      batch={b}
      failures={open && open.filter((f) => f.batch_id === b.id)}
      runnable={b.kind === "autotag" || (b.kind === "lens" && lenses.has(config(b).lens?.id ?? ""))}
      open={opened.has(b.id)}
      onToggle={() =>
        setOpened((current) => {
          const next = new Set(current);
          if (!next.delete(b.id)) next.add(b.id);
          return next;
        })
      }
      onShowAttention={onShowAttention}
      onOpenLink={onOpenLink}
      // The button that was pressed may be gone with its row.
      onSettled={() => (!document.activeElement || document.activeElement === document.body) && title.current?.focus()}
    />
  );
  return (
    <section
      aria-label="Activity"
      className={cn("flex h-full w-full shrink-0 flex-col bg-background", className)}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.defaultPrevented) return;
        e.stopPropagation();
        onEscape();
      }}
    >
      <header className="flex h-12 shrink-0 items-center justify-between border-b pl-4 pr-2">
        <h2 ref={title} tabIndex={-1} data-autofocus className="text-sm font-semibold outline-none">Activity</h2>
        <Button variant="ghost" size="icon-sm" aria-label="Close activity" onClick={onClose}><X /></Button>
      </header>
      <p role="status" className="sr-only">
        {[running.length && `${plural(running.length, "run")} in progress.`, open?.length && `${plural(open.length, "failure")} to look at.`].filter(Boolean).join(" ")}
      </p>
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-4">
        {!library.data ? (
          <div className="px-4 py-2">
            {library.error ? <ReadError message={library.error.message} onRetry={() => void library.refetch()} /> : <p className="py-3 text-xs text-muted-foreground" aria-busy="true">Loading…</p>}
          </div>
        ) : !running.length && !attention.length && !earlier.length && !failures.error ? (
          <p className="px-4 py-8 text-center text-[13px] text-muted-foreground">Nothing yet. Select links to extract context, auto-tag or apply a lens.</p>
        ) : (
          <>
            <Group title="In progress">
              {running.length ? running.map(batchRow) : <p className="px-4 pb-2 text-xs text-muted-foreground">Nothing is running.</p>}
            </Group>
            {(attention.length > 0 || (failures.error && !failures.data)) && (
              <Group title="Needs attention">
                {failures.data ? attention.map(batchRow) : <div className="px-4"><ReadError message="Could not read what failed." onRetry={() => void failures.refetch()} /></div>}
              </Group>
            )}
            {earlier.length > 0 && (
              <Group title="Earlier">
                {(all ? earlier : earlier.slice(0, EARLIER_SHOWN)).map(batchRow)}
                {earlier.length > EARLIER_SHOWN && !all && (
                  <Button variant="ghost" size="sm" className="mx-2 mt-1 text-xs text-muted-foreground" onClick={() => setAll(true)}>Show {earlier.length - EARLIER_SHOWN} more</Button>
                )}
                {all && <p className="px-4 pt-3 text-2xs text-muted-foreground">Activity lists your 30 newest runs, and older ones that need attention.</p>}
              </Group>
            )}
          </>
        )}
      </div>
    </section>
  );
}

const Group = ({ title, children }: { title: string; children: ReactNode }) => (
  <section aria-label={title} className="border-b py-2 last:border-b-0">
    <h3 className="px-4 py-1 text-xs font-medium text-muted-foreground">{title}</h3>
    {children}
  </section>
);

type BatchProps = {
  batch: Batch;
  /** Its open failures, or undefined until they are read. */
  failures: OpenFailure[] | undefined;
  /** Its failed links can be retried from here (Jev is never called again on its own): an auto-tag, or a lens that still exists. */
  runnable: boolean;
  onShowAttention: () => void;
  onOpenLink: (id: string) => void;
  /** Called once what the user started from the row has shown its result. */
  onSettled: () => void;
};

function BatchRow({ open, onToggle, ...props }: BatchProps & { open: boolean; onToggle: () => void }) {
  const { batch: b, failures = [] } = props;
  const live = b.active > 0;
  const attention = !live && failures.length > 0;
  const cancelled = b.cancelled === b.total;
  const autoTag = b.kind === "autotag";
  const Icon = live ? Loader2 : attention || b.failed ? CircleAlert : cancelled ? Ban : Check;
  return (
    <div className={cn(open && "bg-muted/40")}>
      {/* An open one stays in view while its own links scroll. */}
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className={cn("flex w-full gap-2.5 px-4 py-1.5 text-left outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", open && "sticky top-0 z-10 bg-muted hover:bg-muted")}
      >
        <span className="flex h-5 items-center">
          <Icon aria-hidden className={cn("size-4 shrink-0 text-muted-foreground", live && "animate-spin text-brand", attention && "text-destructive")} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className={cn("min-w-0 flex-1 truncate text-[13px] leading-5", (live || attention) && "font-medium")}>
              {actionOf(b)}
              {!live && !attention && <span className="text-2xs text-muted-foreground tabular"> · {cancelled ? "Cancelled" : [itemsOf(b), b.failed && `${b.failed} failed`, b.cancelled && `${b.cancelled} cancelled`].filter(Boolean).join(", ")}</span>}
            </span>
            <span className={cn("shrink-0 text-2xs tabular", attention ? "font-medium text-destructive" : "text-muted-foreground")}>
              {live ? `${b.done + b.failed} of ${b.total - b.cancelled}` : attention ? `${failures.length} failed` : whenOf(b.created_at)}
            </span>
          </span>
          {(live || (autoTag && attention)) && <ResultBar batch={b} />}
          {autoTag && (live || attention) && (
            <span className="block text-2xs text-muted-foreground tabular">
              {[`${b.done} tagged`, itemsOf(b), b.cancelled && `${b.cancelled} cancelled`].filter(Boolean).join(" · ")}
            </span>
          )}
          {live && <span className="block truncate text-2xs text-muted-foreground tabular">{[sourceOf(b), b.failed && `${b.failed} failed`, b.waiting && `${b.waiting} waiting`].filter(Boolean).join(" · ")}</span>}
          {attention && <span className="block truncate text-2xs text-muted-foreground">{relativeTime(b.created_at)} · {byReason(failures)[0]![0]}</span>}
        </span>
        <ChevronDown aria-hidden className={cn("mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none", open && "rotate-180")} />
      </button>
      {open && <BatchDetail {...props} />}
    </div>
  );
}

/** Finished, failed and cancelled as shares of the batch; what is left stays empty. The numbers are in the text beside it. */
function ResultBar({ batch: b }: { batch: Batch }) {
  const share = (n: number, color: string) => (n ? <span className={`h-full ${color}`} style={{ width: `${(n / b.total) * 100}%`, minWidth: 3 }} /> : null);
  return (
    <span aria-hidden className="my-1 flex h-1.5 gap-px overflow-hidden rounded-full bg-muted-foreground/15">
      {share(b.done, "bg-brand")}
      {share(b.failed, "bg-destructive")}
      {share(b.cancelled, "bg-foreground/15")}
    </span>
  );
}

/** One batch: when and where from, what can be done with it, and its links by how they ended. */
function BatchDetail({ batch: b, failures, runnable, onShowAttention, onOpenLink, onSettled }: BatchProps) {
  const { data: jobs, error, refetch } = useBatchJobs(b.id);
  const { cancelBatch, cancelJob, retryFailed } = useActivityActions();
  const [rest, setRest] = useState(false);
  const act = (work: Promise<unknown>) => void work.then(() => setTimeout(onSettled, 150));
  const cancel = b.active > 0 && <Button variant="outline" size="xs" onClick={() => act(cancelBatch(b.id))}><X />Cancel what is left</Button>;
  if (!jobs)
    return (
      <div className="pb-3 pl-[42px] pr-4">
        {cancel}
        {error ? <ReadError message={error.message} onRetry={() => void refetch()} /> : <p className="text-2xs text-muted-foreground" aria-busy="true">Loading…</p>}
      </div>
    );
  const open = new Set(failures?.map((f) => f.id));
  const failed = jobs.filter(isFailed);
  const toRetry = runnable && !b.active ? failed.flatMap((j) => (open.has(j.id) && j.link_id ? [j.link_id] : [])) : [];
  const live = jobs.filter(isLive).sort((x, y) => Number(y.status === "running") - Number(x.status === "running"));
  const ended = jobs.filter((j) => j.status === "done" || isCancelled(j));
  const done = ended.filter((j) => j.status === "done").length;
  const today = whenOf(b.created_at) === timeOf(b.created_at);
  const took = batchTook(b, jobs);
  const list = { batch: b, onOpenLink };
  const failureAction = (j: Job) => {
    if (j.step === "Used the preview") return <Note>Used the preview</Note>;
    if (!failures || !j.link_id || !runnable) return null;
    return open.has(j.id) ? (
      <Button variant="ghost" size="xs" className="-mr-2" aria-label={`Retry ${j.title}`} onClick={() => act(retryFailed(b.id, [j.link_id!]))}>Retry</Button>
    ) : <Note>Retried</Note>;
  };
  return (
    <div className="pb-3 pl-[42px] pr-4">
      <p className="text-2xs text-muted-foreground tabular">
        {[!b.active && sourceOf(b), `Started ${today ? "" : `${whenOf(b.created_at)}, `}${timeOf(b.created_at)}`, itemsOf(b), took && `took ${took}`].filter(Boolean).join(" · ")}
      </p>
      <div className="mt-2 flex flex-wrap gap-2 empty:hidden">
        {cancel}
        {toRetry.length > 0 && <Button variant="outline" size="xs" onClick={() => act(retryFailed(b.id, toRetry))}><RotateCw />Retry {toRetry.length} failed</Button>}
        {open.size > 0 && (b.kind === "extract" || b.kind === "preview") && <Button variant="outline" size="xs" onClick={onShowAttention}><Library />Show in library</Button>}
      </div>
      {open.size > 0 && b.kind.startsWith("browser") && <p className="mt-2 text-xs text-muted-foreground">{b.kind === "browser-lens" ? "Run this lens again from the Browser view." : "Run Autogroup again from the Browser view."}</p>}
      {byReason(failed).map(([reason, group]) => <JobList key={reason} {...list} title={reason} failed jobs={group} first={3} action={failureAction} />)}
      {live.length > 0 && (
        <JobList
          {...list}
          title="In progress"
          jobs={live}
          first={4}
          icons
          action={(j) => (
            <Button variant="ghost" size="icon-xs" className="-mr-1" aria-label={`Cancel ${j.title}`} title={b.kind === "extract" ? "Cancel (also cancels what waits for it)" : "Cancel"} onClick={() => act(cancelJob(j))}><X /></Button>
          )}
        />
      )}
      {ended.length > 0 &&
        (failed.length || live.length ? (
          <>
            <Button variant="ghost" size="xs" aria-expanded={rest} className="-ml-2 mt-2 text-muted-foreground" onClick={() => setRest(!rest)}>
              {rest ? "Hide" : "Show"} {[done && `${done} done`, ended.length - done && `${ended.length - done} cancelled`].filter(Boolean).join(", ")}
            </Button>
            {rest && <JobList {...list} jobs={ended} first={10} icons />}
          </>
        ) : (
          <JobList {...list} jobs={ended} first={6} icons />
        ))}
    </div>
  );
}

const Note = ({ children }: { children: ReactNode }) => <span className="shrink-0 text-2xs text-muted-foreground">{children}</span>;

function JobIcon({ job }: { job: Job }) {
  const [Icon, label] =
    job.status === "done" ? [Check, "Done"] : isCancelled(job) ? [Ban, "Cancelled"] : job.status === "running" ? [Loader2, "Running"] : [Clock, job.status === "waiting" ? "Waiting" : "Queued"];
  return <Icon role="img" aria-label={label} className={cn("size-3.5 shrink-0 text-muted-foreground", job.status === "running" && "animate-spin")} />;
}

/** A lens job's verdict, when it has one. */
function Verdict({ batch, job }: { batch: Batch; job: Job }) {
  const lens = activityLens(batch);
  const result = job.result ? (JSON.parse(job.result) as { answer?: never; answers?: { lens?: never } }) : null;
  const answer = result?.answer ?? result?.answers?.lens;
  return lens && answer ? (
    // A long group or option name leaves room for the title. The tooltip (144 px at most) ends where the row does, past the
    // duration (48 px with its gap), so with 96 px here it covers no title of the next rows.
    <span className={cn("flex max-w-[45%] shrink-0 justify-end overflow-hidden", lens.type !== "noul" && "min-w-24")}>
      <LensVerdict lens={lens} result={{ lens_id: lens.id, answer }} size="sm" tipSide="bottom" tipAlign="end" tipOffset={-48} />
    </span>
  ) : null;
}

type JobListProps = {
  batch: Batch;
  title?: string;
  failed?: boolean;
  jobs: Job[];
  /** How many to show before "Show more". */
  first: number;
  icons?: boolean;
  action?: (job: Job) => ReactNode;
  onOpenLink: (id: string) => void;
};
function JobList({ batch, title, failed, jobs, first, icons, action, onOpenLink }: JobListProps) {
  const [all, setAll] = useState(false);
  // "Show 1 more" would take the room of the one it hides.
  const cut = jobs.length > first + 1;
  return (
    <div className="mt-2.5">
      {title && <p className={cn("text-2xs", failed ? "text-destructive" : "text-muted-foreground")}>{title}</p>}
      <ul aria-label={title ?? "Links"}>
        {(all || !cut ? jobs : jobs.slice(0, first)).map((j) => {
          const { step, note } = jobProgress(j);
          const took = jobTook(j);
          return (
            <li key={j.id} className="flex min-h-7 items-center gap-2 py-0.5">
              {icons && <JobIcon job={j} />}
              <span className="min-w-0 flex-1">
                <LabelTip text={j.title} side="bottom">
                  {j.link_id ? (
                    <button type="button" onClick={() => onOpenLink(j.link_id!)} className="block max-w-full rounded text-left text-xs underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
                      <span data-label className="block truncate">{j.title}</span>
                    </button>
                  ) : (
                    <span className="block text-xs"><span data-label className="block truncate">{j.title}</span></span>
                  )}
                </LabelTip>
                {step && step !== "Queued" && <span className="block text-2xs text-muted-foreground tabular">{step}</span>}
                {/* Why, when it was not this user pressing Cancel: its link was deleted, or its extraction cancelled. */}
                {isCancelled(j) && j.error && j.error !== "Cancelled" && <span className="block pb-1 text-2xs text-muted-foreground">{j.error}</span>}
                {note && <span className="block pb-1 text-2xs text-muted-foreground">{note}</span>}
              </span>
              <Verdict batch={batch} job={j} />
              {/* One width for the usual ones, so what is beside them lines up. */}
              {took && <span className="min-w-10 shrink-0 text-right text-2xs text-muted-foreground tabular">{took}</span>}
              {action?.(j)}
            </li>
          );
        })}
      </ul>
      {cut && <Button variant="ghost" size="xs" className="-ml-2 text-muted-foreground" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show ${jobs.length - first} more`}</Button>}
    </div>
  );
}
