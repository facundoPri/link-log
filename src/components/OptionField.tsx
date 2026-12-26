import type { ReactNode } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";

/** A checkbox with its name and, under it, what ticking it means. */
export function Check({ id, checked, onChange, label, help }: { id: string; checked: boolean; onChange: (on: boolean) => void; label: string; help?: string }) {
  return (
    <div className="flex items-start gap-2">
      <Checkbox id={id} className="mt-0.5" checked={checked} onCheckedChange={(on) => onChange(on === true)} aria-describedby={help && `${id}-help`} />
      <OptionText id={id} label={label} help={help} />
    </div>
  );
}

export const OptionText = ({ id, label, help }: { id: string; label: ReactNode; help?: string }) => (
  <div className="flex min-w-0 flex-col gap-0.5">
    <Label htmlFor={id} className="leading-snug font-normal">{label}</Label>
    {help && <p id={`${id}-help`} className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{help}</p>}
  </div>
);
