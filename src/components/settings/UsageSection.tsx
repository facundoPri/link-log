import type { ReactNode } from "react";
import { useUsageSummary } from "../../entities";
import { dayAndTimeOf, timeOf } from "../../lib/link-limit";
import { minutesUntil } from "../../lib/usage-format";
import type { PlanLimitKey, PlanUsage, Usage } from "../../types";
import { useApiKeys } from "./ApiKeysSection";
import { Heading, ReadError, Row } from "./parts";
import { Subscription } from "./Subscription";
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

/** How much of a limit is used, on the right of its row. `note`: a line under it. */
const Used = ({ used, max, unit = "", note }: { used: number; max: number; unit?: string; note?: string }) => (
  <div className="w-32 shrink-0 text-right sm:w-56">
    <p className="text-sm tabular">{num(used)} of {num(max)}{unit}</p>
    <Bar value={used} max={max} className="mt-1.5" />
    {note && <p className="mt-1.5 text-xs text-muted-foreground tabular">{note}</p>}
  </div>
);

const PLAN_LIMITS: Record<PlanLimitKey, { label: string; hint: string }> = {
  links: { label: "New links", hint: "Duplicates do not count. A link you delete still does." },
  autotags: { label: "Auto-tags", hint: "One per link. Failed and cancelled ones do not count." },
  lenses: { label: "Lens evaluations", hint: "One per link or open tab, also with Autogroup. Failed and cancelled ones do not count." },
  saved: { label: "Links in your library", hint: "Deleting links makes room." },
  tags: { label: "Tags", hint: "Auto-tag checks each link against all of them." },
};

/** What is used of the plan: first what each month gives back, then what stays until something is deleted. */
function Plan({ plan }: { plan: PlanUsage }) {
  const rows = (keys: PlanLimitKey[]) => plan.limits.filter((l) => keys.includes(l.meter)).map(({ meter, used, max }) => (
    <Row key={meter} id={`plan-${meter}`} {...PLAN_LIMITS[meter]}><Used used={used} max={max} /></Row>
  ));
  return (
    <>
      <Heading>Your plan: {plan.name}</Heading>
      <p className="py-1 text-[13px] text-muted-foreground">Monthly limits start over on {dayAndTimeOf(plan.resetsAt)}.</p>
      {rows(["links", "autotags", "lenses"])}
      <p className="mt-3 border-t pt-4 text-[13px] text-muted-foreground">Links and tags you keep</p>
      {rows(["saved", "tags"])}
    </>
  );
}

/** What is used of the plan when the server applies one, this hour's limit and what the month added up to. Amounts of work only: tokens and costs are the operators' (ADR 0006). */
export function UsageSection({ onHelp }: { onHelp?: () => void }) {
  const usage = useUsageSummary();
  const keys = useApiKeys().data;
  if (!usage.data)
    return usage.error ? <div className="mt-8"><ReadError message={usage.error.message} onRetry={() => void usage.refetch()} /></div> : <p className="mt-10 text-sm text-muted-foreground" aria-busy="true">Loading…</p>;
  const { quotas: { links: quota }, month, plan, payments } = usage.data;
  const left = Math.max(0, quota.max - quota.used);
  const name = monthName.format(new Date(month.start));
  return (
    <>
      {payments && <Subscription payments={payments} onHelp={onHelp} />}
      {plan && <Plan plan={plan} />}
      <Heading>This hour</Heading>
      <Row id="links-left" label={left ? `${num(left)} ${left === 1 ? "link" : "links"} left` : "No links left"} hint="The web, your API keys and Slack share this limit. Duplicates do not count.">
        <Used used={quota.used} max={quota.max} unit=" saved" note={`Resets at ${timeOf(quota.resetsAt)}, in ${minutesUntil(quota.resetsAt)} min`} />
      </Row>
      <div data-option="links-saved">
        <Heading>Links saved in {name}</Heading>
        <Row label="All sources"><span className="text-sm font-medium tabular">{num(month.links)}</span></Row>
        <Amounts label="Links saved by source" rows={sources(month, new Map(keys?.map((k) => [k.id, k.prefix])))} />
      </div>
      <div data-option="runs">
        <Heading>Runs in {name}</Heading>
        <p className="py-1 text-[13px] text-muted-foreground">What Linklog did for you.{!plan && " Runs have no limit."}</p>
        <Amounts label="Runs by feature" rows={month.features.map((f) => ({ id: f.key, name: f.label, note: FEATURE_NOTE[f.key], n: f.runs }))} />
      </div>
    </>
  );
}
