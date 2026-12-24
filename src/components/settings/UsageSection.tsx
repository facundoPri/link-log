import type { ReactNode } from "react";
import { useUsageSummary } from "../../entities";
import { timeOf } from "../../lib/link-limit";
import { minutesUntil } from "../../lib/usage-format";
import type { Usage } from "../../types";
import { useApiKeys } from "./ApiKeysSection";
import { Heading, ReadError, Row } from "./parts";
import { Badge } from "@/components/ui/badge";

const monthName = new Intl.DateTimeFormat("en", { month: "long", year: "numeric", timeZone: "UTC" });
const num = (n: number) => n.toLocaleString("en");

/** What one run of each feature is, as worker/usage-features.ts counts it. */
const FEATURE_NOTE: Record<string, string> = {
  extract: "A link's title, description and image fetched. A retry is another run.",
  content: "A page opened in a browser to read its text. Automatic retries count.",
  lens: "A lens applied to one link or one open tab.",
  autotag: "One link auto-tagged.",
  ocr: "One image read for its text.",
  autogroup: "One open tab sorted into a group.",
};

/** A length beside the number that says it exactly. */
const Bar = ({ value, max, className = "" }: { value: number; max: number; className?: string }) => (
  <span aria-hidden className={`block h-1.5 overflow-hidden rounded-full bg-muted ${className}`}>
    <span className="block h-full rounded-full bg-foreground/60" style={{ width: `${Math.min(100, (value / max) * 100)}%`, minWidth: value ? 3 : 0 }} />
  </span>
);

type Amount = { id: string; name: string; note?: string; mark?: ReactNode; n: number };
/** Amounts of one thing, the largest first. */
function Amounts({ label, rows }: { label: string; rows: Amount[] }) {
  const sorted = [...rows].sort((a, b) => b.n - a.n);
  const max = Math.max(1, sorted[0]?.n ?? 0);
  return (
    <ul aria-label={label}>
      {sorted.map((r) => (
        <li key={r.id} className="grid grid-cols-[minmax(0,1fr)_3.5rem] items-center gap-x-4 py-2.5 sm:grid-cols-[minmax(0,1fr)_9rem_3rem]">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[13px]"><span className="truncate">{r.name}</span>{r.mark}</div>
            {r.note && <div className="text-2xs text-muted-foreground [overflow-wrap:anywhere]">{r.note}</div>}
          </div>
          <Bar value={r.n} max={max} className="hidden sm:block" />
          <span className="text-right text-[13px] tabular">{num(r.n)}</span>
        </li>
      ))}
    </ul>
  );
}

/** Where this month's links came from. A key's start tells apart two that share a name. */
const sources = ({ web, apiKeys, slack }: Usage["month"], prefixes: ReadonlyMap<string, string>): Amount[] => [
  { id: "web", name: "Web", n: web },
  ...apiKeys.map((k) => ({
    id: k.id,
    name: k.name,
    note: ["API key", prefixes.has(k.id) && `${prefixes.get(k.id)}…`].filter(Boolean).join(" · "),
    mark: k.status !== "active" && <Badge variant="outline" className="h-4 text-muted-foreground">{k.status === "revoked" ? "Revoked" : "Deleted"}</Badge>,
    n: k.links,
  })),
  ...slack.map((w) => ({ id: w.teamId, name: w.name, note: "Slack", n: w.links })),
];

/** This hour's one limit and what the month added up to. Amounts of work only: tokens and costs are the admin's (ADR 0006). */
export function UsageSection() {
  const usage = useUsageSummary();
  const keys = useApiKeys().data;
  if (!usage.data)
    return usage.error ? <div className="mt-8"><ReadError message={usage.error.message} onRetry={() => void usage.refetch()} /></div> : <p className="mt-10 text-sm text-muted-foreground" aria-busy="true">Loading…</p>;
  const { quotas: { links: quota }, month } = usage.data;
  const left = Math.max(0, quota.max - quota.used);
  const name = monthName.format(new Date(month.start));
  return (
    <>
      <Heading>This hour</Heading>
      <Row id="links-left" label={left ? `${num(left)} ${left === 1 ? "link" : "links"} left` : "No links left"} hint="The web, your API keys and Slack share this limit. Duplicates do not count.">
        <div className="w-32 shrink-0 text-right sm:w-56">
          <p className="text-sm tabular">{num(quota.used)} of {num(quota.max)} saved</p>
          <Bar value={quota.used} max={quota.max} className="mt-1.5" />
          <p className="mt-1.5 text-xs text-muted-foreground tabular">Resets at {timeOf(quota.resetsAt)}, in {minutesUntil(quota.resetsAt)} min</p>
        </div>
      </Row>
      <div data-option="links-saved">
        <Heading>Links saved in {name}</Heading>
        <Row label="All sources"><span className="text-sm font-medium tabular">{num(month.links)}</span></Row>
        <Amounts label="Links saved by source" rows={sources(month, new Map(keys?.map((k) => [k.id, k.prefix])))} />
      </div>
      <div data-option="runs">
        <Heading>Runs in {name}</Heading>
        <p className="py-1 text-[13px] text-muted-foreground">What Linklog did for you. Runs have no limit.</p>
        <Amounts label="Runs by feature" rows={month.features.map((f) => ({ id: f.key, name: f.label, note: FEATURE_NOTE[f.key], n: f.runs }))} />
      </div>
    </>
  );
}
