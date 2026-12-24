import { useEffect, useSyncExternalStore } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { alertCause, alertTitle } from "./alerts";
import { api, apiRead } from "./api";
import type { Alert, AlertFeed } from "./types";

/** The feed as the page holds it. `live`: changes are being pushed right now. */
export type LiveFeed = AlertFeed & { live: boolean };
export const alertsKey = ["admin-alerts"] as const;

/** Joins two copies of the feed: each alert once, in its newest version, open ones first and then the latest seen. */
export function mergeFeed(held: AlertFeed | undefined, news: AlertFeed): AlertFeed {
  const byId = new Map((held?.alerts ?? []).map((a) => [a.id, a]));
  for (const alert of news.alerts) if (!(byId.get(alert.id)?.seq! >= alert.seq)) byId.set(alert.id, alert);
  return {
    alerts: [...byId.values()].sort((a, b) => a.status.localeCompare(b.status) || b.lastSeenAt.localeCompare(a.lastSeenAt)),
    cursor: Math.max(held?.cursor ?? 0, news.cursor),
  };
}
const merge = (client: QueryClient, news: AlertFeed, live?: boolean): LiveFeed => {
  const held = client.getQueryData<LiveFeed>(alertsKey);
  return { ...mergeFeed(held, news), live: live ?? held?.live ?? false };
};
const write = (client: QueryClient, news: AlertFeed, live?: boolean) => client.setQueryData<LiveFeed>(alertsKey, merge(client, news, live));
const NOTHING: AlertFeed = { alerts: [], cursor: 0 };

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

/** The alerts, read when a page opens and from then on kept up to date by `useAlertWatch`. */
export function useAlerts() {
  const client = useQueryClient();
  return useQuery({
    queryKey: alertsKey,
    queryFn: async ({ signal }) => merge(client, await apiRead<AlertFeed>("/admin/alerts", signal)),
    refetchOnWindowFocus: false,
  });
}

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
  const { data, error, refetch } = useAlerts();
  const visible = useSyncExternalStore(onVisibility, () => document.visibilityState === "visible", () => false);
  // An answer of 401 or 404 means this user may not read the feed any more, so asking again is pointless.
  const refused = [401, 404].includes((error as { status?: number } | null)?.status ?? 0);
  const following = !!data && visible && !refused;
  useEffect(() => {
    if (!following) return;
    const stop = followAlerts({
      Source: EventSource,
      cursor: () => client.getQueryData<LiveFeed>(alertsKey)?.cursor ?? 0,
      onAlert(alert) {
        const known = client.getQueryData<LiveFeed>(alertsKey)?.alerts.find((a) => a.id === alert.id);
        write(client, { alerts: [alert], cursor: alert.seq });
        if (alert.status === "open" && !(known?.status === "open" && known.episode === alert.episode))
          toast.error(alertTitle(alert), { id: alert.id, description: alertCause(alert), action: { label: "View", onClick: onView } });
      },
      onLive: (live) => void write(client, NOTHING, live),
      onLost: () => void refetch(),
    });
    return () => {
      stop();
      write(client, NOTHING, false);
    };
  }, [client, following, onView, refetch]);
}

/** Resolves the episode the admin is looking at. */
export function useResolveAlert() {
  const client = useQueryClient();
  return async ({ id, episode }: Alert) => {
    try {
      const alert = await api<Alert>("/admin/alerts/resolve", "POST", { id, episode });
      write(client, { alerts: [alert], cursor: 0 });
    } catch (error) {
      toast.error((error as Error).message);
      void client.invalidateQueries({ queryKey: alertsKey });
    }
  };
}
