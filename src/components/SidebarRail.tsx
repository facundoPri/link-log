import { Globe, Inbox, Link2, CircleAlert, Tag } from "lucide-react";
import type { ComponentType, ReactNode } from "react";
import { useCounts } from "../library";
import type { Library } from "../types";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ActivityButton, type ActivityMark } from "./ActivityPanel";
import { RailButton } from "./RailButton";
import { AccountMenuContent, lensIcon, shownCounts, type View } from "./Sidebar";
import { TagDot } from "./TagChip";
import { FadeScroll } from "./FadeScroll";

export const Rule = () => <div role="separator" className="mx-2 my-1 h-px shrink-0 self-stretch bg-border" />;

/**
 * The 48px sidebar: the same views, tags, lenses, Activity and account as the expanded one, as icons.
 * The logo, views and footer stay put and the tags and lenses between them scroll. Creating and editing
 * (New tag, New lens, row menus) is for the expanded sidebar. In Browser mode the middle is `browserPanel`: the
 * window's groups and the browser lenses (FAC-561 S3).
 */
export function SidebarRail({
  library,
  view,
  tagIds,
  activity,
  browserCount,
  browserPanel,
  account,
  onView,
  onToggleTag,
  onOpenLens,
  onActivity,
  onSignOut,
  onSettings,
  onFeedback,
}: {
  library: Library;
  view: View;
  tagIds: string[];
  activity: ActivityMark;
  /** Tabs in this window, or null while the extension isn't connected. */
  browserCount: number | null;
  /** Browser mode's groups and lenses, in place of tags and lenses. */
  browserPanel?: ReactNode;
  account: { email: string };
  onView: (v: View) => void;
  onToggleTag: (id: string) => void;
  onOpenLens: (id: string) => void;
  onActivity: () => void;
  onSignOut: () => void;
  onSettings: () => void;
  onFeedback: () => void;
}) {
  const counts = shownCounts(useCounts().data);
  const views: { view: View; label: string; count: number | null; icon: ComponentType<{ className?: string }>; show: boolean }[] = [
    { view: "all", label: "All links", count: counts.all, icon: Inbox, show: true },
    { view: "untagged", label: "Untagged", count: counts.untagged, icon: Tag, show: true },
    { view: "attention", label: "Needs attention", count: counts.attention, icon: CircleAlert, show: counts.attention > 0 },
    { view: "browser", label: "Browser", count: browserCount, icon: Globe, show: true },
  ];
  const browser = view === "browser";
  const lenses = library.lenses.filter((lens) => lens.scope !== "browser");
  return (
    <div className="flex h-full w-12 flex-col items-center">
      <div className="flex h-12 shrink-0 items-center">
        <span aria-hidden className="flex size-5 items-center justify-center rounded-md bg-brand">
          <Link2 className="size-3 text-brand-foreground" strokeWidth={2.5} />
        </span>
      </div>
      <nav className="flex shrink-0 flex-col gap-0.5" aria-label="Library">
        {views
          .filter((v) => v.show)
          .map((v) => (
            <RailButton
              key={typeof v.view === "string" ? v.view : v.view.id}
              label={v.label}
              count={v.count}
              active={v.view === "all" ? view === "all" && !tagIds.length : view === v.view}
              onClick={() => onView(v.view)}
            >
              <v.icon className="size-4" />
            </RailButton>
          ))}
      </nav>
      <FadeScroll className="scroll-fade flex min-h-0 w-full flex-1 flex-col items-center gap-0.5 overflow-y-auto pb-2">
        {browser ? (
          browserPanel
        ) : (
          <>
            {library.tags.length > 0 && <Rule />}
            {library.tags.map((t) => (
              <RailButton
                key={t.id}
                label={t.name}
                count={counts.tag(t.id)}
                active={tagIds.includes(t.id)}
                pressed={tagIds.includes(t.id)}
                onClick={() => onToggleTag(t.id)}
              >
                <TagDot name={t.name} className="size-2" />
              </RailButton>
            ))}
            {lenses.length > 0 && <Rule />}
            {lenses.map((lens) => (
              <RailButton
                key={lens.id}
                label={lens.name}
                count={counts.lens(lens.id)}
                active={typeof view === "object" && view.id === lens.id}
                onClick={() => onOpenLens(lens.id)}
              >
                {lensIcon(lens.type)}
              </RailButton>
            ))}
          </>
        )}
      </FadeScroll>
      <div className="flex w-full shrink-0 flex-col items-center gap-0.5 border-t py-2">
        <ActivityButton rail {...activity} onClick={onActivity} />
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" data-account className="size-8 shrink-0" aria-label={account.email}>
                  <span
                    aria-hidden
                    className="flex size-4 items-center justify-center rounded-full bg-muted text-2xs font-medium uppercase"
                  >
                    {account.email.slice(0, 1)}
                  </span>
                </Button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent side="right" className="break-words">
              {account.email}
            </TooltipContent>
          </Tooltip>
          <AccountMenuContent onSettings={onSettings} onFeedback={onFeedback} onSignOut={onSignOut} />
        </DropdownMenu>
      </div>
    </div>
  );
}
