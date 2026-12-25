import { queryOptions } from "@tanstack/react-query";
import {
  toEvaluationTarget,
  type BrowserCatalog,
  type ClaimTarget,
  type EvaluationRequest,
  type EvaluationStatus,
} from "@linklog/browser-protocol";

import type { WriteMethod } from "../api";
import type { BrowserTranscript } from "../types";
import { announceUnauthorized } from "../auth-client";
import { usageSummaryQuery } from "../entities";

export class OfflineError extends Error {}

type Answer<T> = Promise<{ status: number; data: T & { error?: string; code?: string }; /** Seconds, from a 429. */ retryAfter?: number }>;

/** Same-origin request that keeps the HTTP status (idempotent flows branch on 404/409). */
async function request<T>(path: string, method: string, body?: unknown, signal?: AbortSignal): Answer<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      signal,
      // Writes ask for the patch reply (the rows they touched), as src/api.ts does; without it the server answers with the whole library.
      headers: { "Content-Type": "application/json", ...(method === "GET" ? {} : { "x-linklog-patch": "1" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new OfflineError("The local Linklog API is unreachable.");
  }
  if (response.status === 503 || response.status === 502) throw new OfflineError("The local Linklog API is unavailable.");
  // The session ended (expiry, revocation, sign-out elsewhere): the gate shows the sign-in screen.
  if (response.status === 401) announceUnauthorized();
  const data = (await response.json().catch(() => ({}))) as T & { error?: string; code?: string };
  return { status: response.status, data, retryAfter: Number(response.headers.get("Retry-After")) || undefined };
}

/** A write. Reads are the query options below: the only way to read is through the query cache, with its signal. */
export const call = <T>(path: string, method: WriteMethod, body?: unknown) => request<T>(path, method, body);

/** The catalog. Read it with `queryClient.fetchQuery(catalogQuery)`. */
export const catalogQuery = queryOptions({
  queryKey: ["browser-catalog"],
  queryFn: async ({ signal }): Promise<BrowserCatalog> => {
    const { status, data } = await request<BrowserCatalog>("/browser/catalog", "GET", undefined, signal);
    if (status !== 200) throw new Error(data.error || "Could not load the browser catalog.");
    return data;
  },
  gcTime: 0, // useBrowser keeps the catalog in its own state; the cache holds no second copy
  networkMode: "always", // an unreachable API throws OfflineError instead of pausing while the browser says offline
});

/** Usage as it is now, to check the plan's room. Like the catalog, it fails at once while the browser says offline. */
export const planRoomQuery = { ...usageSummaryQuery, staleTime: 0, networkMode: "always" as const };

/**
 * One evaluation request's status, as `{ status, data }` (the 404/409 branches need the status). Always
 * fresh and not kept: the polls that read it own the result. Read it with `queryClient.fetchQuery`.
 */
export const evaluationStatusQuery = (requestId: string) =>
  queryOptions({
    queryKey: ["browser-evaluation", requestId],
    queryFn: ({ signal }) => request<EvaluationStatus>(`/browser/evaluations/${requestId}`, "GET", undefined, signal),
    staleTime: 0,
    gcTime: 0,
    networkMode: "always",
  });

/**
 * A YouTube video's transcript, read once per video: the server keeps it, so the page never asks again.
 * A non-200 answer throws, so the reader can end its loading state with a reason.
 */
export const transcriptQuery = (videoId: string) =>
  queryOptions({
    queryKey: ["browser-transcript", videoId],
    queryFn: async ({ signal }): Promise<BrowserTranscript> => {
      const { status, data } = await request<BrowserTranscript>(`/browser/youtube/${videoId}/transcript`, "GET", undefined, signal);
      if (status !== 200) throw new Error(data.error || "Could not load the transcript.");
      return data;
    },
    staleTime: Infinity,
    retry: false,
    networkMode: "always",
  });

export function evaluationTargets(targets: ClaimTarget[]): EvaluationRequest["targets"] {
  return targets.map(toEvaluationTarget);
}

export async function postEvaluation(body: EvaluationRequest) {
  return call<EvaluationStatus>("/browser/evaluations", "POST", body);
}

/** Confirms to the backend that these targets' results reached the extension. A failed ack is ignored. */
export const ackTargets = (requestId: string, targetKeys: string[]) =>
  call(`/browser/evaluations/${requestId}/ack`, "POST", { targetKeys }).catch(() => {});

/** Cancels queued work for exactly these targets (never the rest of the request). */
export async function cancelTargets(requestId: string, targetKeys: string[]) {
  for (let i = 0; i < targetKeys.length; i += 100)
    await call(`/browser/evaluations/${requestId}`, "DELETE", { targetKeys: targetKeys.slice(i, i + 100) });
}
