import { type ComponentProps, type RefObject, useRef } from "react";
import { ChevronDown, Copy, List, Pencil } from "lucide-react";
import { toast } from "sonner";
import { useContentVersions } from "../entities";
import { scrollBehavior } from "../lib/motion";
import type { Link } from "../types";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

export async function copyText(text: string, message: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(message);
  } catch {
    toast.error("Clipboard access denied.");
  }
}

export function ReaderAction({ label, ...props }: ComponentProps<typeof Button> & { label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon" className="size-11 text-muted-foreground md:size-8" aria-label={label} {...props} />
      </TooltipTrigger>
      <TooltipContent sideOffset={4}>{label}</TooltipContent>
    </Tooltip>
  );
}

export function ReaderIndex({ panel, count }: { panel: RefObject<HTMLDivElement | null>; count: number }) {
  const destination = useRef<string | null>(null);
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="size-11 text-muted-foreground md:size-8" aria-label="Jump to section"><List /></Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>Jump to section</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" className="w-40" onCloseAutoFocus={(event) => {
        const name = destination.current;
        destination.current = null;
        const container = panel.current;
        const section = container?.querySelector<HTMLElement>(`[aria-label="${name}"]`);
        if (!name || !container || !section) return;
        event.preventDefault();
        section.focus({ preventScroll: true });
        container.scrollTo({
          top: container.scrollTop + section.getBoundingClientRect().top - container.getBoundingClientRect().top,
          behavior: scrollBehavior(),
        });
      }}>
        {["Source", "Content", "Links", "Analysis", "Details"].map((name) => (
          <DropdownMenuItem key={name} className="min-h-11 md:min-h-8" onSelect={() => { destination.current = name; }}>
            {name}
            {name === "Links" && <span className="ml-auto text-xs text-muted-foreground">{count}</span>}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const sources: Record<string, string> = {
  web: "Page text", manual: "Manual edit", preview: "Metadata", youtube: "Transcript",
  "youtube-post": "YouTube post", "instagram-post": "Instagram post", "instagram-reel": "Instagram reel",
  "x-post": "X post", "tiktok-video": "TikTok video", "tiktok-photo": "TikTok photo",
};

export function ContentTools({ link, version, selectVersion, mode, setMode, markdown, edit }: {
  link: Link;
  version: number;
  selectVersion: (version: number) => void;
  mode: "preview" | "markdown";
  setMode: (mode: "preview" | "markdown") => void;
  markdown?: string;
  edit: () => void;
}) {
  const history = useContentVersions(link.id, link.content_version);
  const current = { version: link.content_version, source: link.content_source, saved_at: null };
  const versions = [current, ...(history.data ?? []).filter((item) => item.version < current.version)];
  const selected = versions.find((item) => item.version === version);
  const source = (value: string | null) => sources[value ?? ""] ?? "Saved text";
  const label = <span className="truncate">v{version}<span className="hidden @[350px]:inline"> {source(selected?.source ?? null)}</span></span>;
  return (
    <div className="sticky top-0 z-10 -mx-1 flex items-center gap-1 @[350px]:gap-2 border-y bg-background py-1 text-xs font-medium md:py-1.5">
      {history.isError && !history.data ? <Button variant="ghost" size="xs" className="px-1" aria-label="Retry loading version history" onClick={() => void history.refetch()}>v{version} ↻</Button> :
        versions.length === 1 ? <span className="min-w-0 truncate pl-1">{label}</span> : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="sm" className="h-11 min-w-0 shrink gap-0.5 px-1 md:h-8" aria-label={`Choose content version, v${version}`}>
                {label}<ChevronDown className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {versions.map((item) => (
                <DropdownMenuItem key={item.version} className="min-h-11 md:min-h-8" aria-current={item.version === version} onSelect={() => selectVersion(item.version)}>
                  v{item.version} · {source(item.source)}
                  <span className="ml-auto pl-3 text-2xs text-muted-foreground">
                    {item === current ? "Current" : item.saved_at && new Date(item.saved_at).toLocaleString()}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      <ToggleGroup type="single" aria-label="View content as" variant="outline" size="sm" value={mode}
        onValueChange={(value) => {
          if (value !== "preview" && value !== "markdown") return;
          setMode(value);
          localStorage.setItem("linklog.contentMode", value);
        }}>
        <ToggleGroupItem value="preview" aria-label="Preview" className="h-11 px-1.5 text-xs text-muted-foreground data-[state=on]:text-foreground md:h-8">Preview</ToggleGroupItem>
        <ToggleGroupItem value="markdown" aria-label="Markdown" className="h-11 px-1.5 text-xs text-muted-foreground data-[state=on]:text-foreground md:h-8">Markdown</ToggleGroupItem>
      </ToggleGroup>
      <div className="ml-auto flex md:gap-1">
        <ReaderAction label={`Copy v${version} Markdown`} disabled={!markdown}
          onClick={() => markdown && void copyText(markdown, `v${version} Markdown copied`)}><Copy /></ReaderAction>
        {version === current.version &&
          <ReaderAction label={`Edit v${version} Markdown`} disabled={!markdown || link.processing} onClick={edit}><Pencil /></ReaderAction>}
      </div>
    </div>
  );
}
