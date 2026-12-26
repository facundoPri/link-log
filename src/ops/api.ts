// The operations web's own calls. It shares no client with the app: there is no Linklog session here, only Access's.
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";

/** Access answers an expired session with a redirect to its sign-in page, which a fetch can't follow, unless the request says it is a script's. */
const HEADERS = { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" };

export async function ops<T>(path: string, { method = "GET", body, signal }: { method?: "GET" | "POST" | "PATCH"; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const response = await fetch(`/api/ops${path}`, { method, signal, headers: HEADERS, body: body === undefined ? undefined : JSON.stringify(body) });
  // Access's own refusals are not JSON.
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (response.ok) return data;
  if (response.status === 401) toast.error("Your access ended", { id: "access-ended", duration: Infinity, description: "Sign in again to keep working.", action: { label: "Sign in", onClick: () => window.location.reload() } });
  throw Object.assign(new Error(data.error || "Something went wrong. Try again."), { status: response.status });
}

/** `GET /api/ops/session`: who is signed in, and the public repository issues can be opened in, or null without one. */
export type OpsSession = { operator: string; publicRepo: string | null };
export const sessionKey = ["session"] as const;
export const useOpsSession = () => useQuery({ queryKey: sessionKey, queryFn: ({ signal }) => ops<OpsSession>("/session", { signal }), staleTime: Infinity });
