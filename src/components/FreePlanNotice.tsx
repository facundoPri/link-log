import type { FreePlan } from "../api";

const date = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });
const count = new Intl.NumberFormat("en-US");

/** Tells a newcomer about the Free plan's limits. The server sends it only in a local simulation (worker/free-plan-simulation.ts). */
export function FreePlanNotice({ id, startsAt, started, limits }: FreePlan & { id: string }) {
  return (
    <div id={id} className="mt-4 rounded-xl border bg-muted/50 px-3.5 py-3 text-[13px] leading-5 text-muted-foreground">
      <p className="font-medium text-foreground">
        {started ? "Since" : "From"} {date.format(new Date(startsAt))} (UTC), the Free plan has limits
      </p>
      <p className="mt-1">New accounts start on Free.</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-4">
        <li>Each month: {count.format(limits.links)} new links, {count.format(limits.autotags)} auto-tags and {count.format(limits.lenses)} lens evaluations</li>
        <li>In total: {count.format(limits.savedLinks)} links and {count.format(limits.tags)} tags</li>
      </ul>
    </div>
  );
}
