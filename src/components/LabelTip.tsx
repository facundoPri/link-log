import { useRef, useState, type ReactNode } from "react";
import { Slot } from "radix-ui";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** Whether a `[data-label]` text inside `row` is cut off by its ellipsis. */
export const isCutOff = (row: HTMLElement | null) =>
  [...(row?.querySelectorAll<HTMLElement>("[data-label]") ?? [])].some((el) => el.scrollWidth > el.clientWidth);

/** Shows `text` to the right of its row, on hover or focus, only while a `data-label` inside the row is truncated. */
export function LabelTip({ text, children }: { text: string; children: ReactNode }) {
  const row = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <Tooltip open={open} onOpenChange={(next) => setOpen(next && isCutOff(row.current))}>
      <TooltipTrigger asChild>
        <Slot.Root ref={row}>{children}</Slot.Root>
      </TooltipTrigger>
      <TooltipContent side="right" className="max-w-64 break-words">
        {text}
      </TooltipContent>
    </Tooltip>
  );
}
