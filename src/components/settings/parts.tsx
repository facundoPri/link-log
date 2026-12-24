import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";

/** Names a part of a section. */
export const Heading = ({ children }: { children: ReactNode }) => <h3 className="mb-2 mt-10 border-b pb-3 text-base font-semibold">{children}</h3>;

/** One option: its name and what it does on the left, its control on the right edge. `id` is what the search looks for. */
export const Row = ({ id, label, hint, children }: { id?: string; label: string; hint?: ReactNode; children?: ReactNode }) => (
  <div data-option={id} className="flex items-center justify-between gap-6 py-3">
    <div className="min-w-0">
      <p className="text-sm font-medium">{label}</p>
      {hint && <p className="mt-0.5 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{hint}</p>}
    </div>
    {children}
  </div>
);

export const ReadError = ({ message, onRetry }: { message: string; onRetry: () => void }) => (
  <div role="alert" className="flex items-center justify-between gap-3 py-3">
    <p className="text-sm text-destructive">{message}</p>
    <Button variant="outline" size="sm" onClick={onRetry}>Try again</Button>
  </div>
);
