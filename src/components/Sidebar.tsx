import {
  Activity,
  CircleAlert,
  CircleDot,
  CircleHelp,
  Ellipsis,
  Gauge,
  Globe,
  Inbox,
  Link2,
  ListChecks,
  LogOut,
  MessageSquare,
  Plus,
  Settings,
  Tag,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTakesFeedback } from "../feedbackData";
import { useCounts } from "../library";
import type { Counts, Lens, Library, Tag as TagType } from "../types";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { LabelTip } from "./LabelTip";
import { TagDot } from "./TagChip";
import { cn } from "../lib/utils";
import { FadeScroll } from "./FadeScroll";

export type View =
  | "all"
  | "untagged"
  | "attention"
  | "browser"
  | { kind: "lens"; id: string };

export function lensIcon(type: Lens["type"], className = "size-4") {
  return type === "noul" ? (
    <CircleHelp className={className} />
  ) : type === "choice" ? (
    <CircleDot className={className} />
  ) : type === "multi" ? (
    <ListChecks className={className} />
  ) : (
    <Gauge className={className} />
  );
}

/** The numbers the sidebar and the rail show next to each view, tag and lens: from `GET /api/counts`, blank until it answers. */
export function shownCounts(counts: Counts | undefined) {
  const when = (n: number | undefined) => (counts ? (n ?? 0) : null);
  return {
    all: when(counts?.all),
    untagged: when(counts?.untagged),
    attention: counts?.attention ?? 0,
    tag: (id: string) => when(counts?.tags[id]),
    lens: (id: string) => when(counts?.lenses[id]?.total),
  };
}

/** The account menu, opened from the sidebar's footer and from the rail's avatar. */
export function AccountMenuContent({ onSettings, onFeedback, onSignOut }: { onSettings: () => void; onFeedback: () => void; onSignOut: () => void }) {
  const takesFeedback = useTakesFeedback();
  return (
    <DropdownMenuContent side="top" align="start" className="w-56">
      <DropdownMenuItem onClick={onSettings}>
        <Settings className="size-4" />
        Settings
      </DropdownMenuItem>
      {takesFeedback && (
        <DropdownMenuItem onClick={onFeedback}>
          <MessageSquare className="size-4" />
          Send feedback
        </DropdownMenuItem>
      )}
      <DropdownMenuItem onClick={onSignOut}>
        <LogOut className="size-4" />
        Sign out
      </DropdownMenuItem>
    </DropdownMenuContent>
  );
}

export function Sidebar({
  library,
  view,
  tagIds,
  activeBatch,
  onView,
  onToggleTag,
  onNewTag,
  onEditTag,
  onDeleteTag,
  onOpenLens,
  onNewLens,
  onEditLens,
  onDeleteLens,
  onActivity,
  account,
  onSignOut,
  onSettings,
  onFeedback,
  browserCount,
  browserPanel,
}: {
  /** Tabs in this window, or null while the extension isn't connected. */
  browserCount: number | null;
  /** Groups and lens toggles shown instead of Tags/Lenses in Browser mode. */
  browserPanel: ReactNode;
  library: Library;
  view: View;
  tagIds: string[];
  activeBatch: { label: string } | null;
  onView: (v: View) => void;
  onToggleTag: (id: string) => void;
  onNewTag: () => void;
  onEditTag: (tag: TagType) => void;
  onDeleteTag: (tag: TagType) => void;
  onOpenLens: (id: string) => void;
  onNewLens: () => void;
  onEditLens: (lens: Lens) => void;
  onDeleteLens: (lens: Lens) => void;
  onActivity: () => void;
  account: { email: string };
  onSignOut: () => void;
  onSettings: () => void;
  onFeedback: () => void;
}) {
  const { all: allCount, untagged: untaggedCount, attention: attentionCount, tag: tagCount, lens: lensCount } = shownCounts(useCounts().data);
  const item =
    "h-7 w-full justify-start gap-2 px-2 text-[13px] font-normal text-sidebar-foreground data-[active=true]:bg-accent data-[active=true]:font-medium";
  const count = "ml-auto shrink-0 text-2xs text-muted-foreground tabular";
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-12 items-center gap-2 px-4">
        <span className="flex size-5 items-center justify-center rounded-md bg-brand">
          <Link2 className="size-3 text-brand-foreground" strokeWidth={2.5} />
        </span>
        <span className="text-sm font-semibold tracking-tight">Linklog</span>
      </div>
      <nav className="flex shrink-0 flex-col gap-0.5 px-2" aria-label="Library">
        <LabelTip text="All links">
          <Button
            variant="ghost"
            className={item}
            data-active={view === "all" && !tagIds.length}
            onClick={() => onView("all")}
          >
            <Inbox className="size-4" />
            <span data-label className="truncate">All links</span>
            <span className={count}>{allCount ?? ""}</span>
          </Button>
        </LabelTip>
        <LabelTip text="Untagged">
          <Button
            variant="ghost"
            className={item}
            data-active={view === "untagged"}
            onClick={() => onView("untagged")}
          >
            <Tag className="size-4" />
            <span data-label className="truncate">Untagged</span>
            <span className={count}>{untaggedCount ?? ""}</span>
          </Button>
        </LabelTip>
        {attentionCount > 0 && (
          <LabelTip text="Needs attention">
            <Button
              variant="ghost"
              className={item}
              data-active={view === "attention"}
              onClick={() => onView("attention")}
            >
              <CircleAlert className="size-4" />
              <span data-label className="truncate">Needs attention</span>
              <span className={count}>{attentionCount}</span>
            </Button>
          </LabelTip>
        )}
        <LabelTip text="Browser">
          <Button
            variant="ghost"
            className={item}
            data-active={view === "browser"}
            onClick={() => onView("browser")}
          >
            <Globe className="size-4" />
            <span data-label className="truncate">Browser</span>
            <span className={count}>{browserCount ?? ""}</span>
          </Button>
        </LabelTip>
      </nav>
      {view === "browser" ? (
        browserPanel
      ) : (
        <>
      <div className="mt-3 flex h-7 shrink-0 items-center justify-between px-4">
        <span className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
          Tags
        </span>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="New tag"
              onClick={onNewTag}
            >
              <Plus className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>New tag</TooltipContent>
        </Tooltip>
      </div>
      <FadeScroll className="scroll-fade flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-2">
        {library.tags.map((t) => (
          <div key={t.id} className="group relative">
            <LabelTip text={t.name}>
              <Button
                variant="ghost"
                className={cn(item, "pr-8")}
                data-active={tagIds.includes(t.id)}
                onClick={() => onToggleTag(t.id)}
                onContextMenu={(e) => e.preventDefault()}
              >
                <TagDot name={t.name} />
                <span data-label className="truncate">{t.name}</span>
                <span className={count}>{tagCount(t.id) ?? ""}</span>
              </Button>
            </LabelTip>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Tag options for ${t.name}`}
                  className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"
                >
                  <Ellipsis className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" side="right">
                <DropdownMenuItem onClick={() => onEditTag(t)}>
                  Edit tag…
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => onToggleTag(t.id)}>
                  Filter by tag
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => onDeleteTag(t)}
                >
                  Delete tag…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ))}
        {!library.tags.length && (
          <div className="px-2 py-1.5 text-xs text-muted-foreground">
            No tags yet.{" "}
            <Button
              variant="link"
              size="sm"
              className="h-auto px-0 text-xs"
              onClick={onNewTag}
            >
              Create one
            </Button>
          </div>
        )}
        <div className="mt-3 flex h-7 items-center justify-between px-2">
          <span className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
            Lenses
          </span>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="New lens"
                onClick={onNewLens}
              >
                <Plus className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>New lens</TooltipContent>
          </Tooltip>
        </div>
        {library.lenses.filter((lens) => lens.scope !== "browser").map((lens) => (
          <div key={lens.id} className="group relative">
            <LabelTip text={lens.name}>
              <Button
                variant="ghost"
                className={cn(item, "pr-8")}
                data-active={
                  typeof view === "object" && view.id === lens.id
                }
                onClick={() => onOpenLens(lens.id)}
                onContextMenu={(e) => e.preventDefault()}
              >
                {lensIcon(lens.type)}
                <span data-label className="truncate">{lens.name}</span>
                <span className={count}>{lensCount(lens.id) ?? ""}</span>
              </Button>
            </LabelTip>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Lens options for ${lens.name}`}
                  className="absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"
                >
                  <Ellipsis className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" side="right">
                <DropdownMenuItem onClick={() => onEditLens(lens)}>
                  Edit lens…
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => onOpenLens(lens.id)}>
                  Open lens view
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  onClick={() => onDeleteLens(lens)}
                >
                  Delete lens…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ))}
      </FadeScroll>
        </>
      )}
      <div className="flex shrink-0 flex-col gap-0.5 border-t p-2">
        <LabelTip text={activeBatch ? activeBatch.label : "Activity"}>
          <Button variant="ghost" className={item} onClick={onActivity}>
            <Activity className="size-4" />
            <span data-label className="truncate">{activeBatch ? activeBatch.label : "Activity"}</span>
            {activeBatch && <span className="ml-auto size-1.5 shrink-0 rounded-full bg-brand animate-pulse" />}
          </Button>
        </LabelTip>
        <DropdownMenu>
          <LabelTip text={account.email}>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" className={item}>
                <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-2xs font-medium uppercase">
                  {account.email.slice(0, 1)}
                </span>
                <span data-label className="truncate">{account.email}</span>
              </Button>
            </DropdownMenuTrigger>
          </LabelTip>
          <AccountMenuContent onSettings={onSettings} onFeedback={onFeedback} onSignOut={onSignOut} />
        </DropdownMenu>
      </div>
    </div>
  );
}
