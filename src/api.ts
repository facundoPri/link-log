import type { KeyAccess, LibraryPatch, SlackConnection, SlackImport } from "./types";
import { announceUnauthorized, authClient, deleteAndReset } from "./auth-client";

/** The methods that change something on the server. A GET is `apiRead`, which needs a query's signal. */
export type WriteMethod = "POST" | "PUT" | "PATCH" | "DELETE";

async function request<T>(path: string, method: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    signal,
    // A write asks for the rows it touched (without `x-linklog-patch` the server answers with the whole library), and
    // every request asks for compact rows (without `x-linklog-rows` they carry the link panel's details too)
    // and says it reads usage as runs only (without `x-linklog-usage` it is a tab from before FAC-638, told to reload).
    headers: { "Content-Type": "application/json", "x-linklog-rows": "compact", "x-linklog-usage": "runs", ...(method === "GET" ? {} : { "x-linklog-patch": "1" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json()) as LibraryPatch & {
    duplicate?: boolean;
    id?: string;
    error?: string;
  };
  // The body stays on the error for callers that act on its details (like the links a batch skipped).
  if (response.status === 401) announceUnauthorized();
  if (!response.ok)
    throw Object.assign(new Error(data.error || "Something went wrong."), { data, status: response.status, retryAfter: Number(response.headers.get("Retry-After")) || undefined });
  return data as T;
}

/**
 * A server read. Only a TanStack Query `queryFn` calls it, with the `signal` the query hands it, so a
 * cancelled or superseded read is aborted instead of running to the end, and the cache holds the only copy.
 */
export async function apiRead<T>(path: string, signal: AbortSignal): Promise<T> {
  const early = earlyReads.get(path);
  if (early) {
    earlyReads.delete(path);
    const generation = earlyGeneration;
    const response = await early;
    // A cancelled query (React's development double mount) leaves the unread answer to its next read, unless the
    // sign-in screen showed meanwhile.
    if (signal.aborted && response?.ok && generation === earlyGeneration) earlyReads.set(path, early);
    signal.throwIfAborted();
    if (response?.ok) return (await response.json()) as T;
  }
  return request<T>(path, "GET", undefined, signal);
}

/** Set while this browser holds a session, so a visit starts its first reads without waiting for the session check. Sign-out clears `linklog.*`. */
const SIGNED_IN_HINT = "linklog.signed-in";
export function rememberSignedIn(signedIn: boolean) {
  try {
    if (signedIn) localStorage.setItem(SIGNED_IN_HINT, "1");
    else localStorage.removeItem(SIGNED_IN_HINT);
  } catch {}
}
export function wasSignedIn() {
  try {
    return localStorage.getItem(SIGNED_IN_HINT) === "1";
  } catch {
    return false;
  }
}

/** Reads started at page load, before the session check answers; each is taken once, by the first `apiRead` of its path. */
const earlyReads = new Map<string, Promise<Response | null>>();
let earlyStop = new AbortController();
let earlyGeneration = 0;

/**
 * Starts the first view's reads alongside the session check rather than after it (FAC-599). They carry the same cookie
 * the session check does, so they answer for the same user; one that fails (signed out, expired) is read again.
 */
export function startEarlyReads(paths: readonly string[]) {
  for (const path of paths)
    earlyReads.set(path, fetch(`/api${path}`, { headers: { "x-linklog-rows": "compact" }, signal: earlyStop.signal }).catch(() => null));
}

/** Drops (and aborts) reads started at page load that no query took: they answer for the session the page loaded with. */
export function forgetEarlyReads() {
  earlyStop.abort();
  earlyStop = new AbortController();
  earlyGeneration++;
  earlyReads.clear();
}

/** A server read sent as a POST because what it asks for does not fit a URL (the saved-URL lookup). It takes the query's or caller's signal. */
export const apiLookup = <T>(path: string, body: unknown, signal: AbortSignal) => request<T>(path, "POST", body, signal);

/** A server write (a mutation). It takes no signal: a query never cancels a write the user started. */
export const api = <T = LibraryPatch & { duplicate?: boolean; id?: string }>(path: string, method: WriteMethod, body?: unknown) =>
  request<T>(path, method, body);

/** The API keys list, read through the auth client. Like `apiRead`, only a `queryFn` calls it, with its signal. */
export const apiKeysRead = (signal: AbortSignal) => authClient.apiKey.list({ fetchOptions: { signal } });

/** An API key as the plugin answers it. No stored permissions: it is from before keys had them, and only saves. */
export type PluginKey = { id: string; name: string | null; start: string | null; enabled: boolean; createdAt: Date | string; lastRequest: Date | string | null; permissions?: Record<string, string[]> | null };
/** Creates an API key that may do only this. The answer has its secret, this once. */
export const createApiKey = (name: string, access: KeyAccess[]) => api<PluginKey & { key: string }>("/api-keys", "POST", { name, access });

/** The Free plan's limits and when they start, on a server that simulates them. */
export type FreePlan = { startsAt: string; started: boolean; limits: Record<"links" | "autotags" | "lenses" | "savedLinks" | "tags", number> };
export type SignInMethods = { google: boolean; freePlan?: FreePlan };
/** Whether this server offers Continue with Google, and what a newcomer should know. The sign-in screen has no query cache, so it asks by itself. Without an answer it isn't offered: email always works. */
export const signInMethods = (signal: AbortSignal) =>
  request<SignInMethods>("/sign-in-methods", "GET", undefined, signal).catch((): SignInMethods => ({ google: false }));

/** The account's ways to sign in, or null where the server has no Google sign-in. Only a `queryFn` calls it, with its signal. */
export const signInAccountsRead = async (signal: AbortSignal) => {
  const { data, error } = await authClient.listAccounts({ fetchOptions: { signal } });
  if (error?.status === 404) return null;
  if (error?.status === 401) announceUnauthorized();
  if (!data) throw new Error(error?.message || "Something went wrong.");
  return data.map(({ id, providerId }) => ({ id, providerId }));
};

/** Deletes the signed-in account for good, then leaves this browser as a sign-out does. `email` is the confirmation typed. */
export const deleteAccount = (email: string) => deleteAndReset(() => api<{ slackNotRemoved: string[] }>("/account", "DELETE", { email }));

/** Saves which channels of a Slack connection count. The server stores only ids from the channel list. */
export const saveSlackChannels = ({ teamId, slackUserId }: Pick<SlackConnection, "teamId" | "slackUserId">, channels: string[]) =>
  api<{ channels: string[] }>(`/slack/connections/${encodeURIComponent(teamId)}/${encodeURIComponent(slackUserId)}/channels`, "PUT", { channels });

/** Disconnects a Slack connection. `installedAt` is the one the connections list showed: it names the installation the user means. */
export const disconnectSlack = ({ teamId, slackUserId, installedAt }: Pick<SlackConnection, "teamId" | "slackUserId" | "installedAt">) =>
  api<{ status: "disconnected" | "already-disconnected" }>(`/slack/connections/${encodeURIComponent(teamId)}/${encodeURIComponent(slackUserId)}`, "DELETE", { installedAt });

const importPath = ({ teamId, slackUserId }: Pick<SlackConnection, "teamId" | "slackUserId">, channelId: string) =>
  `/slack/connections/${encodeURIComponent(teamId)}/${encodeURIComponent(slackUserId)}/channels/${encodeURIComponent(channelId)}/import`;

/** Starts importing an allowed channel's past messages, or resumes it from where it stopped. 409 while one runs. */
export const startSlackImport = (connection: Pick<SlackConnection, "teamId" | "slackUserId">, channelId: string) =>
  api<{ import: SlackImport }>(importPath(connection, channelId), "POST", {});

/** Stops a channel's import after the message in progress. */
export const cancelSlackImport = (connection: Pick<SlackConnection, "teamId" | "slackUserId">, channelId: string) =>
  api<{ import: SlackImport }>(`${importPath(connection, channelId)}/cancel`, "POST", {});
