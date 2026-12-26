import { useEffect, useId, useState, type MouseEvent } from "react";
import { X } from "lucide-react";
import type { DataUseChange } from "../types";
import { Button } from "@/components/ui/button";

const date = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });

/**
 * Tells about new uses of account data, above the library and Browser. The server sends it only in a local simulation
 * (worker/privacy-review-simulation.ts). Dismissing it hides it until the page opens again, and nothing records it.
 * A screen reader hears of it once each time it appears, when it is done speaking, and the focus stays where it is.
 * `covered`: Settings is open over it, so that waits.
 */
export function DataUseNotice({ change: { uses, limits }, covered }: { change: DataUseChange; covered: boolean }) {
  const title = useId();
  const [dismissed, setDismissed] = useState(false);
  const [announcement, setAnnouncement] = useState<"due" | "now" | "done">("due");
  useEffect(() => {
    if (announcement === "done" || (announcement === "due" && covered)) return;
    // Readers miss what a region is born with, so the text comes a moment after it. Then it goes: a dialog that closes over a
    // region with text can have it read again.
    const next = announcement === "due" ? (["now", 500] as const) : (["done", 5000] as const);
    const timer = setTimeout(() => setAnnouncement(next[0]), next[1]);
    return () => clearTimeout(timer);
  }, [announcement, covered]);
  if (dismissed) return null;
  const heading = `Linklog ${uses.past ? "started" : "starts"} using account data in two new ways on ${date.format(new Date(uses.at))} (UTC)`;
  const dismiss = (event: MouseEvent<HTMLElement>) => {
    // The button goes with the notice: the keyboard (a click with no count) goes on at the first control below it.
    if (!event.detail) event.currentTarget.closest("section")?.nextElementSibling?.querySelector("button")?.focus();
    setDismissed(true);
  };
  return (
    <>
    {/* With `aria-live` written out, an open dialog doesn't hide it (Radix leaves those alone). */}
    <p role="status" aria-live="polite" className="sr-only">
      {announcement === "now" && `${heading}. The full notice is at the top of the page.`}
    </p>
    <section aria-labelledby={title} className="flex shrink-0 items-start gap-2 border-b bg-muted/50 py-2.5 pr-2.5 pl-4 text-[13px] leading-5 text-muted-foreground">
      <div className="min-w-0 flex-1">
        <h2 id={title} className="font-medium text-foreground">
          {heading}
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
    </>
  );
}
