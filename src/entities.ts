import { useCallback, useMemo } from "react";
import { keepPreviousData, useQueries, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api, apiRead } from "./api";
import { batchJobsKey, heldLinks, isLive, openFailuresKey, POLL_MS, reloadLinks, usePatchLibrary } from "./library";
import type { AdminUsage, Batch, Job, LibraryPatch, OpenFailures, Settings, Usage } from "./types";

export { batchJobsKey };

export const batchJobsOptions = (batchId: string) => ({
  queryKey: batchJobsKey(batchId),
  queryFn: async ({ signal, client }: { signal: AbortSignal; client: QueryClient }) => {
    const jobs = (await apiRead<{ jobs: Job[] }>(`/batches/${batchId}`, signal)).jobs;
    // A job settles with its result (tags, verdict) in one transaction, but rows read the result from the library,
    // which this poll updates only for the links that settle. Load those links before publishing the finished jobs, so
    // a row goes from "In progress…" straight to its result and never shows neither. A job counts as settled when it
    // was live in the last poll, or when this is the first read of the batch and its link still reads processing (it
    // finished before anyone watched it).
    const before = client.getQueryData<Job[]>(batchJobsKey(batchId));
    const wasLive = new Set(before?.filter(isLive).map((j) => j.id));
    const processing = new Set(
      before ? [] : heldLinks(client).filter((l) => l.processing).map((l) => l.id),
    );
    const settled = [
      ...new Set(jobs.flatMap((j) => (!isLive(j) && j.link_id && (wasLive.has(j.id) || processing.has(j.link_id)) ? [j.link_id] : []))),
    ];
    if (settled.length)
      try {
        await reloadLinks(client, settled, signal);
      } catch (error) {
        // Without the result, keep the jobs as they were (still in progress); the next poll tries again. A first
        // read has none to keep: it fails, and the next poll is a first read again.
        if (before) return before;
        throw error;
      }
    return jobs;
  },
});

/** The jobs of one batch. The cache is the only copy, so every reader of a batch shares one request. */
export function useBatchJobs(batchId: string) {
  return useQuery(batchJobsOptions(batchId));
}

/** The failures no later batch took, whichever batch they are in: Activity's Needs attention and the mark in the sidebar. */
export function useOpenFailures() {
  return useQuery({ queryKey: openFailuresKey, queryFn: ({ signal }) => apiRead<OpenFailures>("/open-failures", signal), gcTime: Infinity });
}

const RUNNING_KINDS = ["extract", "preview", "autotag", "lens", "query"] as const;
type RunningKind = (typeof RUNNING_KINDS)[number];
const isRunningKind = (kind: string): kind is RunningKind => (RUNNING_KINDS as readonly string[]).includes(kind);

export type RunningJob = { kind: RunningKind; status: string; step: string | null };

/**
 * The job each link is waiting on or running, from the jobs of the batches that have active work.
 * This is the one poller of those batches: it keeps polling a batch until the jobs it cached have
 * finished, so a batch that just completed gets its final state before the poll stops.
 */
export function useRunningJobs(batches: Batch[]) {
  const client = useQueryClient();
  // Reading the cache in render is safe: a batch joins the watched set with library data (`active`) and leaves
  // it with its own jobs (a watched query), and both re-render this hook.
  const watched = batches.filter(
    (b) => b.active > 0 || client.getQueryData<Job[]>(batchJobsKey(b.id))?.some(isLive),
  );
  const jobs = useQueries({
    queries: watched.map((b) => ({
      ...batchJobsOptions(b.id),
      refetchInterval: (query: { state: { data: Job[] | undefined } }) =>
        b.active > 0 || query.state.data?.some(isLive) ? POLL_MS : false,
    })),
    combine: (results) => results.map((r) => r.data),
  });
  const watchedIds = watched.map((b) => b.id).join();
  return useMemo(() => {
    const running = new Map<string, RunningJob>();
    watched.forEach((b, i) => {
      if (b.active === 0 || !isRunningKind(b.kind)) return;
      for (const j of jobs[i] ?? [])
        // A waiting job never hides the job it waits for.
        if (j.link_id && isLive(j) && !(j.status === "waiting" && running.has(j.link_id)))
          running.set(j.link_id, { kind: b.kind, status: j.status, step: j.step });
    });
    return running;
    // `watched` is rebuilt every render; its ids and the jobs are what the result depends on.
  }, [jobs, watchedIds]);
}

/** After a job or batch is cancelled or retried, every batch's jobs may have changed. */
export function useInvalidateBatches() {
  const client = useQueryClient();
  return useCallback(() => client.invalidateQueries({ queryKey: ["batch"] }), [client]);
}

/** Cancels the queued jobs of batches, from Activity or a progress toast, and reports how many with a toast. */
export function useCancelBatches() {
  const patchLibrary = usePatchLibrary();
  const invalidateBatches = useInvalidateBatches();
  return useCallback(
    async (ids: string[]) => {
      try {
        let cancelled = 0, dependents = 0;
        for (const id of ids) {
          const reply = await api<LibraryPatch & { cancelled?: number; dependents?: number }>(`/batches/${id}`, "DELETE");
          patchLibrary(reply);
          cancelled += reply.cancelled ?? 0;
          dependents += reply.dependents ?? 0;
        }
        void invalidateBatches();
        toast(
          cancelled
            ? `Cancelled ${cancelled} queued ${cancelled === 1 ? "job" : "jobs"}${dependents ? `, and ${dependents} waiting for that extraction` : ""}`
            : "Nothing left to cancel",
        );
      } catch (e) {
        toast.error((e as Error).message);
      }
    },
    [patchLibrary, invalidateBatches],
  );
}

export function useLinkContent(linkId: string, version: number, enabled: boolean) {
  return useQuery({
    queryKey: ["link-content", linkId, version],
    enabled,
    queryFn: async ({ signal }) => (await apiRead<{ markdown: string }>(`/links/${linkId}/content?version=${version}`, signal)).markdown,
  });
}

type ContentVersion = { version: number; source: string | null; saved_at: string | null };

export function useContentVersions(linkId: string, latest: number) {
  return useQuery({
    queryKey: ["link-versions", linkId, latest],
    enabled: latest > 1,
    queryFn: async ({ signal }) => (await apiRead<{ versions: ContentVersion[] }>(`/links/${linkId}/versions`, signal)).versions,
  });
}

export const usageSummaryKey = ["usage-summary"] as const;

/** Settings' usage summary: this hour's quota and this month's links and runs. */
export function useUsageSummary() {
  return useQuery({ queryKey: usageSummaryKey, queryFn: ({ signal }) => apiRead<Usage>("/usage/summary", signal) });
}

/** The usage summary follows the work: call this once a batch has settled. */
export function useInvalidateUsage() {
  const client = useQueryClient();
  return useCallback(() => {
    void client.invalidateQueries({ queryKey: usageSummaryKey });
  }, [client]);
}

export const settingsKey = ["settings"] as const;

/** What the page knows about the signed-in user: whether to show the way to /admin. */
export function useSettings() {
  return useQuery({
    queryKey: settingsKey,
    queryFn: ({ signal }) => apiRead<Settings>("/settings", signal),
    // Kept while no view reads it, for as long as the account's client lives.
    gcTime: Infinity,
  });
}

/** The admin report for these UTC days. The last period stays on screen while another one loads. */
export function useAdminUsage(days: { from: string; to: string }) {
  return useQuery({
    queryKey: ["admin", "usage", days.from, days.to],
    queryFn: ({ signal }) => apiRead<AdminUsage>(`/admin/usage?from=${days.from}&to=${days.to}`, signal),
    placeholderData: keepPreviousData,
  });
}
