import { useEffect, useId, useRef, useState, type MouseEvent } from "react";
import { X } from "lucide-react";
import type { DataUseChange } from "../types";
import { Button } from "@/components/ui/button";

const date = new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" });

/**
 * Tells about new uses of account data, above the library and Browser. The server sends it only in a local simulation
 * (worker/privacy-review-simulation.ts). Dismissing it hides it until the page opens again, and nothing records it.
 * A polite live region announces it once each time it appears, and the focus stays where it is.
 */
export function DataUseNotice({ change: { uses, limits } }: { change: DataUseChange }) {
  const title = useId();
  const region = useRef<HTMLParagraphElement>(null);
  const [dismissed, setDismissed] = useState(false);
  const [announcement, setAnnouncement] = useState<"due" | "now" | "done">("due");
  useEffect(() => {
    if (announcement === "due") {
      // A moment after the region, because readers can miss the text one is born with. In a tab nobody is on, or behind a
      // dialog that was open when the notice came (Settings, the menu), it waits: there it would reach nobody.
      const timer = setInterval(() => {
        if (!document.hidden && !region.current?.closest('[aria-hidden="true"]')) setAnnouncement("now");
      }, 500);
      return () => clearInterval(timer);
    }
    if (announcement === "now") {
      // The heading says the same, so who reads the page later finds it once.
      const timer = setTimeout(() => setAnnouncement("done"), 5000);
      return () => clearTimeout(timer);
    }
  }, [announcement]);
  if (dismissed) return null;
  const heading = `Linklog ${uses.past ? "started" : "starts"} using account data in two new ways on ${date.format(new Date(uses.at))} (UTC)`;
  const dismiss = (event: MouseEvent<HTMLElement>) => {
    // The button goes with the notice: the keyboard (a click with no count) goes on at the first control below it.
    if (!event.detail) event.currentTarget.closest("section")?.nextElementSibling?.querySelector("button")?.focus();
    setDismissed(true);
  };
  return (
    <>
    {/* `aria-live` written out: a dialog that opens from now on doesn't hide it (Radix), so closing it can't bring the text back as new. */}
    <p ref={region} role="status" aria-live="polite" className="sr-only">
      {announcement === "now" && `${heading}. The full notice is at the start of the main content.`}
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
