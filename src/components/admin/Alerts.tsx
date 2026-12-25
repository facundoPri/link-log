import { useCallback, useEffect, useState } from "react";
import { CheckCircle2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { alertCause, alertTitle } from "../../alerts";
import { useAlerts, useAlertsLive, useAlertWatch, useResolveAlert } from "../../alertFeed";
import { relativeTime } from "../../lib/time";
import { cn } from "../../lib/utils";
import type { Alert } from "../../types";

/** Keeps the alerts live on every admin page. It draws nothing: new ones show in the notices and the navigation. */
export function AlertWatch({ onNavigate }: { onNavigate: (to: string) => void }) {
  useAlertWatch(useCallback(() => onNavigate("/admin/alerts"), [onNavigate]));
  return null;
}

/** How many alerts are open, for the navigation. */
export function OpenAlerts() {
  const open = useAlerts().data?.alerts.filter((a) => a.status === "open").length;
  return open ? <Badge variant="destructive" className="ml-1.5 tabular-nums">{open}<span className="sr-only"> open</span></Badge> : null;
}

const TITLE_ID = "alerts-title";

/** Relative times on the page grow old while nothing changes. */
function useEveryHalfMinute() {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, []);
}

export function AlertsSection() {
  const { data, error, refetch, isFetching } = useAlerts();
  const live = useAlertsLive();
  useEveryHalfMinute();
  const open = data?.alerts.filter((a) => a.status === "open") ?? [];
  const resolved = data?.alerts.filter((a) => a.status === "resolved") ?? [];
  return (
    <section aria-labelledby={TITLE_ID} className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div>
          <h2 id={TITLE_ID} tabIndex={-1} className="text-sm font-semibold">Alerts</h2>
          <p className="text-xs text-muted-foreground">Faults, unusual costs and limits of the service, grouped. New ones appear here on their own.</p>
        </div>
        {data && (
          <span role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span aria-hidden className={cn("size-2 rounded-full", live ? "bg-emerald-600 dark:bg-emerald-500" : "bg-muted-foreground/50")} />
            {live ? "Live" : "Connecting…"}
          </span>
        )}
      </div>
      {!data ? (
        error ? (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <p className="text-destructive">{error.message}</p>
            <Button variant="outline" size="sm" onClick={() => void refetch()} disabled={isFetching}>Try again</Button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground" aria-busy="true">Loading…</p>
        )
      ) : (
        <>
          {open.length ? <AlertList label="Open alerts" alerts={open} /> : (
            <p className="flex items-center gap-2 rounded-lg border bg-card p-4 text-sm text-muted-foreground">
              <CheckCircle2 aria-hidden className="size-4" />
              No open alerts
            </p>
          )}
          {resolved.length > 0 && (
            <div className="flex flex-col gap-3">
              <h3 className="text-sm font-medium">Resolved</h3>
              <AlertList label="Resolved alerts" alerts={resolved} />
            </div>
          )}
        </>
      )}
    </section>
  );
}

const AlertList = ({ label, alerts }: { label: string; alerts: Alert[] }) => (
  <ul aria-label={label} className="divide-y rounded-lg border bg-card">
    {alerts.map((alert) => <AlertRow key={alert.id} alert={alert} />)}
  </ul>
);

const When = ({ at }: { at: string }) => <time dateTime={at} title={new Date(at).toLocaleString("en")}>{relativeTime(at)}</time>;

function AlertRow({ alert }: { alert: Alert }) {
  const resolve = useResolveAlert();
  const [saving, setSaving] = useState(false);
  const open = alert.status === "open";
  return (
    <li className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex min-w-0 flex-col gap-1">
        <p className={cn("text-sm font-medium break-words", !open && "text-muted-foreground")}>{alertTitle(alert)}</p>
        <p className="text-sm break-words text-muted-foreground">{alertCause(alert)}</p>
        <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
          <span className="tabular-nums">{alert.count === 1 ? "Once" : `${alert.count} times`}</span>
          <span>Last seen <When at={alert.lastSeenAt} /></span>
          {alert.count > 1 && <span>Since <When at={alert.openedAt} /></span>}
          {open && alert.episode > 1 && <span>Came back after being resolved</span>}
          {!open && alert.resolvedAt && <span>{alert.resolution === "recovered" ? "Recovered" : "Resolved by an admin"} <When at={alert.resolvedAt} /></span>}
        </p>
        {alert.jobId && <p className="text-xs break-all text-muted-foreground">Last job <code className="font-mono">{alert.jobId}</code></p>}
      </div>
      {open && (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          aria-label={`Resolve: ${alertTitle(alert)}`}
          disabled={saving}
          onClick={async ({ currentTarget }) => {
            setSaving(true);
            const done = await resolve(alert);
            setSaving(false);
            // The row leaves this list and takes the button with it. Focus that has moved on meanwhile stays where it is.
            if (done && [currentTarget, document.body].includes(document.activeElement as HTMLElement)) document.getElementById(TITLE_ID)?.focus();
          }}
        >
          Resolve
        </Button>
      )}
    </li>
  );
}
