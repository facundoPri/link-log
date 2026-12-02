import type { LibraryPatch, SlackConnection, SlackImport } from "./types";
import { announceUnauthorized, authClient } from "./auth-client";

/** The methods that change something on the server. A GET is `apiRead`, which needs a query's signal. */
export type WriteMethod = "POST" | "PUT" | "PATCH" | "DELETE";

async function request<T>(path: string, method: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api${path}`, {
    method,
    signal,
    // A write asks for the rows it touched (without `x-linklog-patch` the server answers with the whole library), and
    // every request asks for compact rows (without `x-linklog-rows` they carry the link panel's details too).
    headers: { "Content-Type": "application/json", "x-linklog-rows": "compact", ...(method === "GET" ? {} : { "x-linklog-patch": "1" }) },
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
    throw Object.assign(new Error(data.error || "Something went wrong."), { data, status: response.status });
  return data as T;
}

/**
 * A server read. Only a TanStack Query `queryFn` calls it, with the `signal` the query hands it, so a
 * cancelled or superseded read is aborted instead of running to the end, and the cache holds the only copy.
 */
export const apiRead = <T>(path: string, signal: AbortSignal) => request<T>(path, "GET", undefined, signal);

/** A server read sent as a POST because what it asks for does not fit a URL (the saved-URL lookup). It takes the query's or caller's signal. */
export const apiLookup = <T>(path: string, body: unknown, signal: AbortSignal) => request<T>(path, "POST", body, signal);

/** A server write (a mutation). It takes no signal: a query never cancels a write the user started. */
export const api = <T = LibraryPatch & { duplicate?: boolean; id?: string }>(path: string, method: WriteMethod, body?: unknown) =>
  request<T>(path, method, body);

/** The API keys list, read through the auth client. Like `apiRead`, only a `queryFn` calls it, with its signal. */
export const apiKeysRead = (signal: AbortSignal) => authClient.apiKey.list({ fetchOptions: { signal } });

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
