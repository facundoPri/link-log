import type { ReactNode } from "react";
import type { Lens, RowLensResult } from "../types";
import { lensBucket, lensSelectedKeys } from "@linklog/browser-protocol";
import { cn } from "../lib/utils";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

export { lensBucket, lensSelectedKeys };

/** A choice's tooltip lists this many options, the likeliest first; autogroup can have dozens of groups. */
const TOOLTIP_CHOICES = 3;

type Side = "top" | "right" | "bottom" | "left";
type Align = "start" | "center" | "end";

/** The tooltip stays inside the viewport, however long a group name is. */
function VerdictTip({ side, align, offset, children }: { side?: Side; align?: Align; offset?: number; children: ReactNode }) {
  return (
    <TooltipContent side={side} align={align} alignOffset={offset} collisionPadding={8} className="max-w-36 break-words">
      {children}
    </TooltipContent>
  );
}

export function LensVerdict({
  lens,
  result,
  size = "md",
  tipSide,
  tipAlign,
  tipOffset,
}: {
  lens: Lens;
  result: RowLensResult;
  size?: "sm" | "md";
  /** Where the tooltip opens; Activity opens it below, at the row's right edge, clear of the row titles. */
  tipSide?: Side;
  tipAlign?: Align;
  tipOffset?: number;
}) {
  const a = result.answer;
  if (a.type !== lens.type) return null;
  const text = size === "sm" ? "text-2xs" : "text-xs";
  if (a.type === "noul") {
    const bucket = lensBucket(lens, result);
    return (
      <span
        className={cn(
          "inline-flex items-center gap-1 font-medium tabular",
          text,
          bucket === "yes"
            ? "rounded-sm bg-brand/15 px-1 text-brand"
            : bucket === "unsure"
              ? "text-amber-600 dark:text-amber-400"
              : "text-muted-foreground",
        )}
      >
        {bucket === "yes" ? "Yes" : bucket === "unsure" ? "Unsure" : "No"}
        <span className="font-normal opacity-70">
          {Math.round(a.noul * 100)}%
        </span>
      </span>
    );
  }
  if (a.type === "choice") {
    const opt = lens.options.find((o) => o.key === a.choice);
    const optLabel = (key: string) =>
      lens.options.find((o) => o.key === key)?.label ?? key;
    const ranked = Object.entries(a.probabilities).sort((x, y) => y[1] - x[1]);
    const top = ranked.slice(0, TOOLTIP_CHOICES);
    const more = ranked.length - top.length;
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge variant="secondary" className={cn("min-w-0 shrink font-normal tabular", text)}>
            <span className="min-w-0 truncate">{opt?.label ?? a.choice}</span>
            <span className="shrink-0 opacity-60">{Math.round(a.confidence * 100)}%</span>
          </Badge>
        </TooltipTrigger>
        <VerdictTip side={tipSide} align={tipAlign} offset={tipOffset}>
          {top.map(([k, v]) => (
            <div key={k} className="tabular">
              {optLabel(k)} · {Math.round(v * 100)}%
            </div>
          ))}
          {more > 0 && <div className="opacity-70">+{more} more</div>}
        </VerdictTip>
      </Tooltip>
    );
  }
  if (a.type === "multi") {
    const selected = lensSelectedKeys(lens, result);
    const shown = selected.slice(0, 2);
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className={cn("inline-flex cursor-default items-center gap-1", text)}>
            {shown.map((k) => (
              <Badge key={k} variant="secondary" className="font-normal">
                {lens.options.find((o) => o.key === k)?.label ?? k}
              </Badge>
            ))}
            {selected.length > 2 && (
              <Badge variant="secondary" className="font-normal tabular">
                +{selected.length - 2}
              </Badge>
            )}
            {!selected.length && (
              <span className="text-muted-foreground">None</span>
            )}
          </span>
        </TooltipTrigger>
        <VerdictTip side={tipSide} align={tipAlign} offset={tipOffset}>
          {lens.options.map((o) => (
            <div key={o.key} className="tabular">
              {o.label} · {Math.round((a.probabilities[o.key] ?? 0) * 100)}%
            </div>
          ))}
        </VerdictTip>
      </Tooltip>
    );
  }
  // score
  const max = Math.max(lens.levels.length - 1, 1);
  const filled = Math.round(a.score);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={cn("inline-flex cursor-default items-center gap-1.5", text)}>
          <span className="tabular font-medium">
            {a.score.toFixed(1)}
            <span className="text-muted-foreground"> / {max}</span>
          </span>
          <span className="flex gap-px">
            {lens.levels.map((_, i) => (
              <span
                key={i}
                className={cn(
                  "h-1.5 w-2.5 rounded-[2px]",
                  i < filled ? "bg-brand" : "bg-muted",
                )}
              />
            ))}
          </span>
        </span>
      </TooltipTrigger>
      <VerdictTip side={tipSide} align={tipAlign} offset={tipOffset}>
        {lens.levels.map((lv, i) => (
          <div key={i} className="tabular">
            {lv.label} · {Math.round((a.probabilities[String(i)] ?? 0) * 100)}%
          </div>
        ))}
      </VerdictTip>
    </Tooltip>
  );
}
