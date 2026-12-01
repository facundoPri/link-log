import { useRef, useState, type ReactNode } from "react";
import { Slot } from "radix-ui";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** Whether a `[data-label]` text inside `row` is cut off by its ellipsis. */
export const isCutOff = (row: HTMLElement | null) =>
  [...(row?.querySelectorAll<HTMLElement>("[data-label]") ?? [])].some((el) => el.scrollWidth > el.clientWidth);

/** Shows `text` beside its row (`side`, to the right by default), kept inside the viewport, on hover or focus, only while a `data-label` inside the row is truncated. */
export function LabelTip({ text, side = "right", children }: { text: string; side?: "top" | "right" | "bottom" | "left"; children: ReactNode }) {
  const row = useRef<HTMLElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <Tooltip open={open} onOpenChange={(next) => setOpen(next && isCutOff(row.current))}>
      <TooltipTrigger asChild>
        <Slot.Root ref={row}>{children}</Slot.Root>
      </TooltipTrigger>
      <TooltipContent side={side} collisionPadding={8} className="max-w-[min(16rem,calc(100vw-1rem))] break-words">
        {text}
      </TooltipContent>
    </Tooltip>
  );
}
