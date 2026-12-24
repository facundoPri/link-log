import { useEffect, useRef } from "react";
import {
  Check,
  ChevronRight,
  CircleAlert,
  Clock,
  FileText,
  Globe,
  Loader2,
  RotateCw,
  Sparkles,
  Telescope,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { api } from "../api";
import { useBatchJobs, useCancelBatches, useInvalidateBatches, useInvalidateUsage } from "../entities";
import { useLibrary, usePatchLibrary } from "../library";
import type { LibraryPatch } from "../types";
import type { Batch, Job, Lens } from "../types";
import { LensVerdict } from "./LensVerdict";
import { LabelTip } from "./LabelTip";
import { activityLens } from "../lib/activity-lens";
import { jobProgress } from "../failures";
import { relativeTime } from "../lib/time";
import { duration, plural } from "../lib/format";
import { BATCH_WORDS } from "../batches";
import { cn } from "../lib/utils";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
function kindIcon(kind: Batch["kind"] | "query") {
  return kind === "extract" || kind === "preview" ? (
    <FileText className="size-4 text-muted-foreground" />
  ) : kind === "autotag" || kind === "browser-autogroup" ? (
    <Sparkles className="size-4 text-muted-foreground" />
  ) : kind === "browser-lens" ? (
    <Globe className="size-4 text-muted-foreground" />
  ) : (
    <Telescope className="size-4 text-muted-foreground" />
  );
}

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

// Jev is never retried automatically once called; failed auto-tag and lens jobs are retried from here.
const retriable = (b: Batch) => b.kind === "autotag" || b.kind === "lens";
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
      toast.error((e as Error).message);
    }
  };
  return {
    retryFailed: (id: string, ids?: string[]) =>
      apply(api<LibraryPatch & { skipped?: string[] }>(`/batches/${id}/retry`, "POST", ids ? { ids } : {}), (data) =>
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

/** The duration cell: the same width in every row, so the numbers line up. */
const TOOK_CELL = "w-14 shrink-0 text-right text-2xs tabular text-muted-foreground";

/** The status cell's width: 56px holds "Cancelled" whole; with a verdict chip the cell is wider. */
export const statusCellWidth = (withVerdict: boolean) => (withVerdict ? "w-[min(9rem,32%)]" : "w-14");

function BatchJobs({ batch }: { batch: Batch }) {
  const { data: jobs = [], error } = useBatchJobs(batch.id);
  const { cancelJob, retryFailed } = useActivityActions();
  const lens = activityLens(batch);
  return (
    <div className="space-y-1 px-2 pb-2">
      {error && <p className="text-xs text-destructive">{error.message}</p>}
      {jobs.map((j) => {
        const result = j.result ? JSON.parse(j.result) : null;
        const answer = result?.answer ?? result?.answers?.lens;
        const progress = jobProgress(j);
        return (
          <div key={j.id} className="rounded-md px-2 py-1.5">
            <div className="flex items-center gap-2">
              <LabelTip text={j.title} side="bottom">
                <span className="min-w-12 flex-1 basis-0 text-xs">
                  <span data-label className="block truncate">{j.title}</span>
                </span>
              </LabelTip>
              <span className={TOOK_CELL}>{jobTook(j)}</span>
              <span className={cn("flex shrink-0 items-center justify-end gap-1", statusCellWidth(!!lens))}>
                {answer && lens ? (
                  <span className="flex min-w-0 flex-1 justify-end">
                    <LensVerdict
                      lens={lens}
                      result={{ lens_id: lens.id, answer }}
                      size="sm"
                      tipSide="bottom"
                      tipAlign="end"
                    />
                  </span>
                ) : answer && !lens ? (
                  <span className="text-xs text-muted-foreground">Done</span>
                ) : j.status === "done" ? (
                  <Check className="size-3.5 text-muted-foreground" />
                ) : j.step === "Cancelled" ? (
                  <span className="text-xs text-muted-foreground">
                    Cancelled
                  </span>
                ) : j.status === "failed" ? (
                  <CircleAlert className="size-3.5 text-destructive" />
                ) : j.status === "waiting" ? (
                  <Clock className="size-3.5 text-muted-foreground" />
                ) : (
                  <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
                )}
                {["queued", "running", "waiting"].includes(j.status) && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="-my-0.5 shrink-0"
                        aria-label="Cancel"
                        onClick={() => void cancelJob(j)}
                      >
                        <X className="size-3" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {batch.kind === "extract" ? "Cancel (also cancels what waits for it)" : "Cancel"}
                    </TooltipContent>
                  </Tooltip>
                )}
              </span>
            </div>
            {j.error && (
              <div className="mt-0.5 flex items-start gap-2">
                <p
                  className={cn(
                    "min-w-0 flex-1 text-2xs",
                    j.step === "Cancelled"
                      ? "text-muted-foreground"
                      : "text-destructive",
                  )}
                >
                  {j.error}
                </p>
                {retriable(batch) && j.status === "failed" && j.step !== "Cancelled" && j.link_id && (
                  <Button variant="ghost" size="xs" className="-my-0.5 shrink-0" onClick={() => void retryFailed(batch.id, [j.link_id!])}>
                    Retry
                  </Button>
                )}
              </div>
            )}
            {j.step === "Used the preview" && (
              <p className="mt-0.5 text-2xs text-muted-foreground">Used the preview as content instead.</p>
            )}
            {!j.error && progress.step && (
              <p className="mt-0.5 text-2xs text-muted-foreground">{progress.step}</p>
            )}
            {progress.note && (
              <p className="mt-0.5 text-2xs text-muted-foreground">{progress.note}</p>
            )}
          </div>
        );
      })}
      {!jobs.length && !error && (
        <p className="px-2 py-1 text-xs text-muted-foreground">Loading…</p>
      )}
    </div>
  );
}

export function ActivitySheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { data, refetch } = useLibrary();
  const batches = data?.batches ?? [];
  // Shows the cached batches right away and fetches the latest each time it opens.
  useEffect(() => {
    if (open) void refetch();
  }, [open, refetch]);
  const { cancelBatch, retryFailed } = useActivityActions();
  const invalidateUsage = useInvalidateUsage();
  const hadActive = useRef(false);
  const activeCount = batches.filter((b) => b.active).length;
  // A batch settling adds to the month's runs in Settings, whether or not the sheet is open.
  useEffect(() => {
    if (hadActive.current && !activeCount) invalidateUsage();
    hadActive.current = !!activeCount;
  }, [activeCount, invalidateUsage]);
  const sorted = [...batches].sort((a, b) =>
    b.created_at.localeCompare(a.created_at),
  );
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full sm:max-w-md">
        <SheetHeader>
          <SheetTitle>Activity</SheetTitle>
          <SheetDescription>
            Extraction, auto-tagging, lenses and browser evaluations.
          </SheetDescription>
        </SheetHeader>
        <div className="flex-1 space-y-0.5 overflow-y-auto overflow-x-hidden px-4 pb-4">
          {sorted.map((b) => (
            <Collapsible key={b.id}>
              <div className="rounded-lg border">
                <div className="group flex w-full items-center gap-2 px-3 py-2 text-left">
                  <CollapsibleTrigger className="flex min-w-0 flex-1 items-center gap-2 text-left">
                  {kindIcon(b.kind)}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium">
                      {batchLabel(b)}
                    </span>
                    <span className="block text-2xs text-muted-foreground">
                      {plural(b.total, BATCH_WORDS[b.kind].noun)} · {relativeTime(b.created_at)}
                    </span>
                  </span>
                  </CollapsibleTrigger>
                  {b.active ? (
                    <span className="flex items-center gap-1.5 text-2xs text-muted-foreground">
                      <Loader2 className="size-3 animate-spin" />
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label="Cancel batch"
                        onClick={(e) => {
                          e.stopPropagation();
                          void cancelBatch(b.id);
                        }}
                      >
                        <X className="size-3.5" />
                      </Button>
                    </span>
                  ) : b.failed ? (
                    <span className="flex items-center gap-1">
                      <Badge variant="outline" className="gap-1">
                        <CircleAlert className="size-3" />
                        {b.failed} failed
                      </Badge>
                      {retriable(b) && b.retryable_failed > 0 && (
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label="Retry failed"
                              onClick={(e) => {
                                e.stopPropagation();
                                void retryFailed(b.id);
                              }}
                            >
                              <RotateCw className="size-3.5" />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>Retry failed</TooltipContent>
                        </Tooltip>
                      )}
                    </span>
                  ) : b.cancelled === b.total ? (
                    <span className="text-2xs text-muted-foreground">Cancelled</span>
                  ) : (
                    <span className="flex items-center gap-1 text-2xs text-muted-foreground">
                      <Check className="size-3" />
                      Done
                    </span>
                  )}
                  <ChevronRight
                    className={cn(
                      "size-3.5 text-muted-foreground transition-transform",
                      "group-data-[state=open]:rotate-90",
                    )}
                  />
                </div>
                <CollapsibleContent>
                  <BatchJobs batch={b} />
                </CollapsibleContent>
              </div>
            </Collapsible>
          ))}
          {!sorted.length && (
            <p className="px-2 py-8 text-center text-[13px] text-muted-foreground">
              Nothing yet. Select links to extract context, auto-tag or apply a
              lens.
            </p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}
