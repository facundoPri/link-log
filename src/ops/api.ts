// The operations web's own calls. It shares no client with the app: there is no Linklog session here, only Access's.
import { QueryCache, QueryClient, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import type { WriteMethod } from "../api";

/** Access answers an expired session with a redirect to its sign-in page, which a fetch can't follow, unless the request says it is a script's. */
const HEADERS = { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" };

async function request<T>(path: string, method: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/ops${path}`, { method, signal, headers: HEADERS, body: body === undefined ? undefined : JSON.stringify(body) });
  // Access's own refusals are not JSON.
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (response.ok) return data;
  if (response.status === 401) toast.error("Your access ended", { id: "access-ended", duration: Infinity, description: "Sign in again to keep working.", action: { label: "Sign in", onClick: () => window.location.reload() } });
  throw Object.assign(new Error(data.error || "Something went wrong. Try again."), { status: response.status });
}

/** A read. Only a `queryFn` calls it, with the signal it was given, as `apiRead` in the app. */
export const opsRead = <T>(path: string, signal: AbortSignal) => request<T>(path, "GET", undefined, signal);
export const opsWrite = <T>(path: string, method: WriteMethod, body: unknown) => request<T>(path, method, body);

/** `GET /api/ops/session`: who is signed in, and the public repository issues can be opened in, or null without one. */
export type OpsSession = { operator: string; publicRepo: string | null };
export const sessionKey = ["session"] as const;
export const useOpsSession = () => useQuery({ queryKey: sessionKey, queryFn: ({ signal }) => opsRead<OpsSession>("/session", signal), staleTime: Infinity, retryOnMount: false });

/**
 * The page's cache. A read refused with 403 means this person does not operate the server any more: the page goes back
 * to who is signed in, which says so, and forgets everything it had read. A sign-in that ran out (401) keeps the page,
 * with what was being written on it; only the alerts are forgotten then too (`alertsQuery`).
 */
export function createOpsClient(): QueryClient {
  const client: QueryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
    queryCache: new QueryCache({
      onError(error) {
        if ((error as { status?: number }).status !== 403) return;
        client.getQueryCache().find({ queryKey: sessionKey })?.setState({ data: undefined, error, status: "error", fetchStatus: "idle" });
        client.removeQueries({ predicate: (query) => query.queryKey[0] !== sessionKey[0] });
      },
    }),
  });
  return client;
}
