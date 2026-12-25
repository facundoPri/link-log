import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** A 32×32 rail button: its name is the aria-label, and the tooltip to its right adds the count. */
export function RailButton({
  label,
  count,
  active,
  pressed,
  expanded,
  onClick,
  children,
  ...data
}: {
  label: string;
  count?: number | string | null;
  active?: boolean;
  pressed?: boolean;
  /** For a button that opens a panel. */
  expanded?: boolean;
  "data-activity"?: boolean;
  onClick?: () => void;
  children: ReactNode;
}) {
  const shown = count === null || count === undefined || count === "" ? null : count;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative size-8 shrink-0 text-muted-foreground hover:text-muted-foreground data-[active=true]:bg-accent data-[active=true]:text-foreground data-[active=true]:hover:text-foreground data-[active=true]:ring-1 data-[active=true]:ring-inset data-[active=true]:ring-foreground/20"
          aria-label={shown === null ? label : `${label}, ${shown}`}
          aria-pressed={pressed}
          aria-expanded={expanded}
          {...data}
          data-active={active}
          onClick={onClick}
        >
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="right" className="flex max-w-64 items-center gap-2 break-words">
        <span>{label}</span>
        {shown !== null && <span className="opacity-60 tabular">{shown}</span>}
      </TooltipContent>
    </Tooltip>
  );
}
