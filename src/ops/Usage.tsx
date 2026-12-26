import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { billedUnits, formatUsd } from "../lib/usage-format";
import { cn } from "../lib/utils";
import type { OpsUsage } from "../types";
import { opsRead } from "./api";
import { lastDays, totalOf, totalsBy } from "./usage-totals";

const PERIODS = [7, 30, 90];
const dayName = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" });
const count = new Intl.NumberFormat("en");

/** The report for these UTC days. The last period stays on screen while another one loads. */
const useOpsUsage = ({ from, to }: { from: string; to: string }) =>
  useQuery({ queryKey: ["usage", from, to], queryFn: ({ signal }) => opsRead<OpsUsage>(`/usage?from=${from}&to=${to}`, signal), placeholderData: keepPreviousData });

/** What every user's work used at the providers and its estimated cost, over the last days. */
export function CostsSection() {
  const [days, setDays] = useState(30);
  const usage = useOpsUsage(lastDays(days));
  return (
    <section aria-label="Usage and costs" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">Usage and costs</h2>
        {/* Radix answers "" when the pressed period is pressed again: it stays. */}
        <ToggleGroup type="single" variant="outline" size="sm" aria-label="Period" value={String(days)} onValueChange={(v) => v && setDays(Number(v))}>
          {PERIODS.map((n) => (
            <ToggleGroupItem key={n} value={String(n)}>{n} days</ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      {usage.error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4">
          <p className="text-sm text-destructive">{usage.error.message}</p>
          <Button variant="outline" size="sm" onClick={() => void usage.refetch()} disabled={usage.isFetching}>Try again</Button>
        </div>
      )}
      {usage.data ? (
        <div aria-busy={usage.isPlaceholderData} className={cn("transition-opacity", usage.isPlaceholderData && "opacity-60")}>
          <CostsReport usage={usage.data} />
        </div>
      ) : (
        !usage.error && <p className="text-sm text-muted-foreground" aria-busy="true">Loading…</p>
      )}
    </section>
  );
}

export function CostsReport({ usage }: { usage: OpsUsage }) {
  if (!usage.rows.length) return <p className="rounded-lg border bg-card p-4 text-sm text-muted-foreground">No provider calls in this period.</p>;
  const total = totalOf(usage.rows);
  return (
    <div className="flex flex-col gap-6">
      <div>
        <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-4">
          <Figure label="Est. cost" value={formatUsd(total.usd)} />
          <Figure label="Calls" value={count.format(total.calls)} />
          <Figure label="Failed" value={count.format(total.failed)} />
          <Figure label="Without a price" value={count.format(total.unpricedCalls)} alert={total.unpricedCalls > 0} />
        </dl>
        <p className="mt-2 text-xs text-muted-foreground">
          Estimates at list price, not the providers’ invoices. A call without a price is missing from the cost. Days are UTC.
        </p>
      </div>
      <Table
        name="By feature"
        columns={["Feature", "Calls", "Failed", "Units", "Est. cost"]}
        wide="Units"
        rows={totalsBy(usage.rows, "feature").map(([feature, t]) => [
          <>
            {feature}
            <span className="block text-xs text-muted-foreground sm:hidden">{billedUnits(t)}</span>
          </>,
          count.format(t.calls),
          count.format(t.failed),
          billedUnits(t) || "—",
          formatUsd(t.usd),
        ])}
      />
      <Table
        name="By day"
        columns={["Day", "Calls", "Failed", "Est. cost"]}
        rows={totalsBy(usage.rows, "day").map(([day, t]) => [dayName.format(new Date(day)), count.format(t.calls), count.format(t.failed), formatUsd(t.usd)])}
      />
      <Table
        name="Users who spent the most"
        columns={["User", "Calls", "Est. cost"]}
        rows={usage.users.map((u) => [
          u.email,
          count.format(u.calls),
          <>
            {formatUsd(u.usd)}
            {u.unpricedCalls > 0 && <span className="block text-xs text-destructive">{count.format(u.unpricedCalls)} without a price</span>}
          </>,
        ])}
      />
    </div>
  );
}

function Figure({ label, value, alert = false }: { label: string; value: string; alert?: boolean }) {
  return (
    <div className="bg-card p-3">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("text-lg font-semibold tabular-nums", alert && "text-destructive")}>{value}</dd>
    </div>
  );
}

/** A table whose first column names the row and whose others are right-aligned figures. The `wide` column has no room on a phone. */
function Table({ name, columns, rows, wide }: { name: string; columns: string[]; rows: ReactNode[][]; wide?: string }) {
  return (
    <div>
      <h3 className="mb-2 text-sm font-medium">{name}</h3>
      <div className="rounded-lg border bg-card px-3">
        <table aria-label={name} className="w-full text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr>
              {columns.map((c, i) => (
                <th key={c} scope="col" className={cn("py-2 font-normal", i ? "pl-3 text-right" : "text-left", c === wide && "max-sm:hidden")}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y border-t">
            {rows.map(([head, ...cells], row) => (
              <tr key={row}>
                <th scope="row" className="py-1.5 text-left font-normal wrap-anywhere">{head}</th>
                {cells.map((cell, i) => (
                  <td key={columns[i + 1]} className={cn("py-1.5 pl-3 text-right align-top tabular-nums", columns[i + 1] === wide && "max-sm:hidden")}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
