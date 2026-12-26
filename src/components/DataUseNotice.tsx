import { useId, useState, type MouseEvent } from "react";
import { X } from "lucide-react";
import type { DataUseChange } from "../types";
import { Button } from "@/components/ui/button";

const date = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });

/**
 * Tells about new uses of account data, above the library and Browser. The server sends it only in a local simulation
 * (worker/privacy-review-simulation.ts). Dismissing it hides it until the page opens again, and nothing records it.
 */
export function DataUseNotice({ change: { uses, limits } }: { change: DataUseChange }) {
  const title = useId();
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  const dismiss = (event: MouseEvent<HTMLElement>) => {
    // The button goes with the notice: the keyboard (a click with no count) goes on at the first control below it.
    if (!event.detail) event.currentTarget.closest("section")?.nextElementSibling?.querySelector("button")?.focus();
    setDismissed(true);
  };
  return (
    <section aria-labelledby={title} className="flex shrink-0 items-start gap-2 border-b bg-muted/50 py-2.5 pr-2.5 pl-4 text-[13px] leading-5 text-muted-foreground">
      <div className="min-w-0 flex-1">
        <h2 id={title} className="font-medium text-foreground">
          Linklog {uses.past ? "started" : "starts"} using account data in two new ways on {date.format(new Date(uses.at))} (UTC)
        </h2>
        <ul className="mt-1 list-disc space-y-0.5 pl-4">
          <li>Email addresses: to send notices about the service</li>
          <li>Activity and libraries: to count what each account uses of its plan</li>
        </ul>
        <p className="mt-1">
          Plan limits {limits.past ? "started" : "start"} on {date.format(new Date(limits.at))} (UTC).
        </p>
      </div>
      <Button size="icon-sm" variant="ghost" aria-label="Dismiss notice" onClick={dismiss}>
        <X className="size-4" />
      </Button>
    </section>
  );
}
