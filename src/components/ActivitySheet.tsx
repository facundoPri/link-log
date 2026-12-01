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
import { useBatchJobs, useCancelBatches, useInvalidateBatches, useInvalidateUsage, useShowCosts, useUsageTotals } from "../entities";
import { useLibrary, useWriteLibrary } from "../library";
import type { Library } from "../types";
import type { Batch, Job, Lens, UsageTotals } from "../types";
import { LensVerdict } from "./LensVerdict";
import { LabelTip } from "./LabelTip";
import { activityLens } from "../lib/activity-lens";
import { jobProgress } from "../failures";
import { relativeTime } from "../lib/time";
import { usd, tokens, duration } from "../lib/format";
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
/**
 * Every dollar amount in Activity goes through this: shown only with "Show costs" on, and only an AI cost. The
 * server returns no amount for page rendering or OCR, so there is none to show for them.
 */
export const money = (amount: number | null | undefined, showCosts: boolean) => (showCosts && amount != null ? usd(amount) : null);

/** A batch row's chip: the AI cost with costs on (a dash when it has none), the tokens used with them off. */
export function batchChip(b: Batch, showCosts: boolean) {
  if (!b.usage) return null;
  if (showCosts) return money(b.usage.usd, true) ?? "—";
  const used = b.usage.input_tokens + b.usage.output_tokens;
  return used > 0 ? `${tokens(used)} tok` : null;
}

/** The totals above the list: the AI cost leads with costs on, the tokens used with them off. */
export function activityHeader(totals: UsageTotals, showCosts: boolean) {
  const used = `${tokens(totals.input_tokens + totals.output_tokens)} tokens`;
  const browser = totals.browser_ms ? `${duration(totals.browser_ms)} browser` : "";
  const calls = `${totals.calls} calls`;
  return showCosts
    ? { lead: money(totals.usd, true) ?? "—", detail: [used, browser, calls].filter(Boolean).join(" · ") }
    : { lead: used, detail: [browser, calls].filter(Boolean).join(" · ") };
}

export function batchUsageTip(b: Batch) {
  if (!b.usage) return null;
  const parts: string[] = [];
  if (b.usage.input_tokens || b.usage.output_tokens)
    parts.push(
      `${tokens(b.usage.input_tokens)} input · ${tokens(b.usage.output_tokens)} output tokens`,
    );
  if (b.usage.browser_ms)
    parts.push(`${duration(b.usage.browser_ms)} browser`);
  if (b.usage.model && !b.usage.ocr) parts.push(b.usage.model);
  if (b.usage.ocr) {
    const ocr = b.usage.ocr;
    parts.push(`OCR: ${ocr.images} ${ocr.images === 1 ? "image/preview" : "images/previews"} · ${tokens(ocr.input_tokens)} input · ${tokens(ocr.output_tokens)} output tokens · ${ocr.model ?? "model unknown"}`);
  }
  return parts.join(" · ") || null;
}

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
  const writeLibrary = useWriteLibrary();
  const invalidateBatches = useInvalidateBatches();
  const cancelBatches = useCancelBatches();
  const apply = async <T extends Library>(request: Promise<T>, message: (data: T) => string) => {
    try {
      const data = await request;
      writeLibrary(data);
      void invalidateBatches();
      toast(message(data));
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  return {
    retryFailed: (id: string, ids?: string[]) =>
      apply(api<Library & { skipped?: string[] }>(`/batches/${id}/retry`, "POST", ids ? { ids } : {}), (data) =>
        data.skipped?.length ? `Retrying; ${data.skipped.length} without content were skipped` : "Retrying",
      ),
    // One job, whether queued, waiting or running. Cancelling an extraction also cancels the jobs waiting for it.
    cancelJob: (job: Job) =>
      apply(api<Library & { dependents?: number }>(`/jobs/${job.id}`, "DELETE"), (data) =>
        data.dependents ? `Cancelled, and ${data.dependents} waiting for that extraction` : "Cancelled",
      ),
    cancelBatch: (id: string) => cancelBatches([id]),
  };
}

/** One cell of the tokens column: the same width in every row, so the numbers line up. */
export const USAGE_CELL = "w-14 shrink-0 text-right";

/** In a sheet narrower than 360px the cost cell goes (the row tooltip and the total keep the cost). */
export const COST_CELL_NARROW = "@max-[360px]:hidden";

/** The status cell's width: 56px holds "Cancelled" whole; with a verdict chip the cell is wider. */
export const statusCellWidth = (withVerdict: boolean) => (withVerdict ? "w-[min(9rem,32%)]" : "w-14");

/** A job's tokens (and cost, with costs on) in fixed-width cells; a job without usage keeps the same width. */
export function JobUsage({ usage, showCosts }: { usage: Job["usage"] | undefined; showCosts: boolean }) {
  const cell = cn(USAGE_CELL, "text-2xs tabular text-muted-foreground");
  const used = usage && (usage.input_tokens || usage.output_tokens) ? `${tokens(usage.input_tokens + usage.output_tokens)} tok` : "";
  const cost = (usage && money(usage.usd, showCosts)) || "";
  const cells = (
    <>
      <span className={cell}>{used}</span>
      {showCosts && <span className={cn(cell, COST_CELL_NARROW)}>{cost}</span>}
    </>
  );
  if (!usage)
    return (
      <span className="flex shrink-0 gap-1" aria-hidden>
        {cells}
      </span>
    );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="flex shrink-0 gap-1">{cells}</span>
      </TooltipTrigger>
      <TooltipContent side="left" sideOffset={4} collisionPadding={8} className="max-w-[calc(100vw-1rem)] break-words">
        {[usage.model, usage.duration_ms ? duration(usage.duration_ms) : null, money(usage.usd, showCosts)].filter(Boolean).join(" · ")}
      </TooltipContent>
    </Tooltip>
  );
}

function BatchJobs({ batch }: { batch: Batch }) {
  const { data: jobs = [], error } = useBatchJobs(batch.id);
  const showCosts = useShowCosts();
  const { cancelJob, retryFailed } = useActivityActions();
  const lens = activityLens(batch);
  const shownUsage = (j: Job) => (j.usage && !(batch.kind === "extract" && j.usage.ocr) ? j.usage : undefined);
  const hasUsage = jobs.some((j) => shownUsage(j));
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
              {hasUsage && <JobUsage usage={shownUsage(j)} showCosts={showCosts} />}
              <span className={cn("flex shrink-0 items-center justify-end gap-1", statusCellWidth(!!lens))}>
                {answer && lens ? (
                  <span className="flex min-w-0 flex-1 justify-end">
                    <LensVerdict
                      lens={lens}
                      result={{
                        lens_id: lens.id,
                        answer,
                        lens_version: lens.version,
                        content_version: 0,
                        model: result?.model ?? "",
                        evaluated_at: "",
                        batch_id: batch.id,
                      }}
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
            {batch.kind === "extract" && j.usage?.ocr && (
              <div className="mt-1 text-2xs text-muted-foreground">
                <div className="flex flex-wrap items-baseline justify-between gap-x-2 tabular">
                  <span>OCR · {j.usage.ocr.images} {j.usage.ocr.images === 1 ? "image/preview" : "images/previews"}</span>
                  <span>{tokens(j.usage.ocr.input_tokens + j.usage.ocr.output_tokens)} tok</span>
                </div>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <p className="truncate">Model: {j.usage.ocr.model ?? "unknown"}</p>
                  </TooltipTrigger>
                  <TooltipContent>
                    {`${j.usage.ocr.model ?? "Model unknown"} · ${tokens(j.usage.ocr.input_tokens)} input · ${tokens(j.usage.ocr.output_tokens)} output tokens`}
                  </TooltipContent>
                </Tooltip>
              </div>
            )}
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
  const { data: totals } = useUsageTotals(open);
  const showCosts = useShowCosts();
  const invalidateUsage = useInvalidateUsage();
  const hadActive = useRef(false);
  const activeCount = batches.filter((b) => b.active).length;
  // A batch settling adds to the totals, whether or not the sheet is open.
  useEffect(() => {
    if (hadActive.current && !activeCount) invalidateUsage();
    hadActive.current = !!activeCount;
  }, [activeCount, invalidateUsage]);
  const sorted = [...batches].sort((a, b) =>
    b.created_at.localeCompare(a.created_at),
  );
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="@container w-full sm:max-w-md">
        <SheetHeader>
          <SheetTitle>Activity</SheetTitle>
          <SheetDescription>
            Extraction, auto-tagging, lenses and browser evaluations.
          </SheetDescription>
        </SheetHeader>
        {totals && (() => {
          const header = activityHeader(totals, showCosts);
          return (
            <div className="flex items-center gap-2 border-b px-4 pb-3">
              <div className="min-w-0 flex-1">
                <div className="text-lg font-semibold tabular">{header.lead}</div>
                <p className="truncate text-2xs text-muted-foreground">{header.detail}</p>
              </div>
            </div>
          );
        })()}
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
                      {relativeTime(b.created_at)}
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
                  {b.usage && batchUsageTip(b) && batchChip(b, showCosts) && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="shrink-0 text-2xs tabular text-muted-foreground">
                          {batchChip(b, showCosts)}
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>{batchUsageTip(b)}</TooltipContent>
                    </Tooltip>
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
