import { useEffect, useSyncExternalStore } from "react";
import { skipToken, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { alertCause, alertTitle } from "./alerts";
import { api, apiRead } from "./api";
import type { Alert, AlertFeed } from "./types";

export const alertsKey = ["admin-alerts"] as const;
/** Whether changes are being pushed right now. Apart from the feed: writing it there would clear the feed's own error. */
export const alertsLiveKey = ["admin-alerts-live"] as const;

/** Joins two copies of the feed: each alert once, in its newest version, open ones first and then the latest seen. */
export function mergeFeed(held: AlertFeed | undefined, news: AlertFeed): AlertFeed {
  const byId = new Map((held?.alerts ?? []).map((a) => [a.id, a]));
  for (const alert of news.alerts) if (!(byId.get(alert.id)?.seq! >= alert.seq)) byId.set(alert.id, alert);
  return {
    alerts: [...byId.values()].sort((a, b) => a.status.localeCompare(b.status) || b.lastSeenAt.localeCompare(a.lastSeenAt)),
    cursor: Math.max(held?.cursor ?? 0, news.cursor),
  };
}
const merge = (client: QueryClient, news: AlertFeed) => mergeFeed(client.getQueryData<AlertFeed>(alertsKey), news);
/** An answer of 401 or 404: this user may not read the alerts any more. */
const isRefusal = (error: unknown) => [401, 404].includes((error as { status?: number } | null)?.status ?? 0);
/** Adds news to the feed. News that was still on its way when the feed was refused is dropped: writing it would clear the refusal. */
const write = (client: QueryClient, news: AlertFeed) =>
  isRefusal(client.getQueryState(alertsKey)?.error) ? undefined : client.setQueryData<AlertFeed>(alertsKey, merge(client, news));

/** The gap between two streams is about half a second: only a longer one is worth showing. */
const GRACE_MS = 3_000;
const RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;

/**
 * Keeps a stream of alerts open until the returned function stops it. The browser reconnects by itself from the last
 * alert it got; when an error answer makes it give up, this checks the feed (`onLost`, which also notices a session
 * that ended) and opens a new one from the cursor, waiting longer each time.
 */
export function followAlerts({ Source, cursor, onAlert, onLive, onLost }: {
  Source: typeof EventSource;
  cursor: () => number;
  onAlert: (alert: Alert) => void;
  onLive: (live: boolean) => void;
  onLost: () => void;
}) {
  let source: EventSource;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let grace: ReturnType<typeof setTimeout> | undefined;
  let wait = RETRY_MS;
  const connect = () => {
    const opened = (source = new Source(`/api/admin/alerts/stream?after=${cursor()}`));
    opened.addEventListener("open", () => {
      clearTimeout(grace);
      grace = undefined;
      wait = RETRY_MS;
      onLive(true);
    });
    opened.addEventListener("alert", (e) => onAlert(JSON.parse((e as MessageEvent<string>).data) as Alert));
    opened.addEventListener("error", () => {
      grace ??= setTimeout(() => onLive(false), GRACE_MS);
      if (opened.readyState !== Source.CLOSED) return;
      onLost();
      retry = setTimeout(connect, wait);
      wait = Math.min(wait * 2, MAX_RETRY_MS);
    });
  };
  connect();
  return () => {
    clearTimeout(retry);
    clearTimeout(grace);
    source.close();
  };
}

/**
 * The alerts, read when a page opens and from then on kept up to date by `useAlertWatch`. Once they are refused,
 * the ones already here are not shown either.
 */
export function useAlerts() {
  const client = useQueryClient();
  const { data, error, refetch, isFetching } = useQuery({
    queryKey: alertsKey,
    queryFn: async ({ signal }) => merge(client, await apiRead<AlertFeed>("/admin/alerts", signal)),
    refetchOnWindowFocus: false,
  });
  return { data: isRefusal(error) ? undefined : data, error, refetch, isFetching };
}

export const useAlertsLive = () => useQuery<boolean>({ queryKey: alertsLiveKey, queryFn: skipToken }).data ?? false;

const onVisibility = (changed: () => void) => {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
};

/**
 * Follows the feed while an admin page is in view, and shows a notice for each alert that opens. A hidden tab holds no
 * stream; it catches up from the cursor when it is back.
 */
export function useAlertWatch(onView: () => void) {
  const client = useQueryClient();
  const { data, refetch } = useAlerts();
  const visible = useSyncExternalStore(onVisibility, () => document.visibilityState === "visible", () => false);
  const following = !!data && visible;
  useEffect(() => {
    if (!following) return;
    const setLive = (live: boolean) => void client.setQueryData<boolean>(alertsLiveKey, live);
    const stop = followAlerts({
      Source: EventSource,
      cursor: () => client.getQueryData<AlertFeed>(alertsKey)?.cursor ?? 0,
      onAlert(alert) {
        const known = client.getQueryData<AlertFeed>(alertsKey)?.alerts.find((a) => a.id === alert.id);
        write(client, { alerts: [alert], cursor: alert.seq });
        if (known && known.seq >= alert.seq) return;
        if (alert.status === "open" && !(known?.status === "open" && known.episode === alert.episode))
          toast.error(alertTitle(alert), { id: alert.id, description: alertCause(alert), action: { label: "View", onClick: onView } });
      },
      onLive: setLive,
      onLost: () => void refetch(),
    });
    return () => {
      stop();
      setLive(false);
    };
  }, [client, following, onView, refetch]);
}

/** Resolves the episode the admin is looking at. True when it did. */
export function useResolveAlert() {
  const client = useQueryClient();
  return async ({ id, episode }: Alert) => {
    try {
      const alert = await api<Alert>("/admin/alerts/resolve", "POST", { id, episode });
      write(client, { alerts: [alert], cursor: 0 });
      return true;
    } catch (error) {
      toast.error((error as Error).message);
      void client.invalidateQueries({ queryKey: alertsKey });
      return false;
    }
  };
}
