import { Loader2 } from "lucide-react";

/** The quiet sign that Browser is catching up with Chrome. On a phone the spinner stands alone; its word stays for screen readers. */
export function RefreshingSign() {
  return (
    <span role="status" className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
      <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
      <span className="sr-only sm:not-sr-only">Refreshing</span>
    </span>
  );
}
