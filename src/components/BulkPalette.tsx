import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import type { ActionMeta, ActionState } from "../bulkActions";
import { Kbd } from "@/components/ui/kbd";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { cn } from "@/lib/utils";
import { plural } from "../lib/format";
import { clipboardUrls } from "../url";
import { LinkEntryRows, LinkEntrySummary, togglePick } from "./LinkEntryPage";
import type { EntryPick, LinkEntry, PaletteCommand, Picker, SelectionNoun } from "./SelectionSurface";

// The palette is the most frequent keyboard surface: it opens in the key press's own frame and closes the same way.
export const PALETTE_INSTANT = "data-[state=open]:animate-none! data-[state=closed]:animate-none!";

const gutter = (group: string) =>
  cn(
    "grid grid-cols-[4.5rem_1fr] items-start !px-1.5 !py-1",
    "[&_[cmdk-group-heading]]:col-start-1 [&_[cmdk-group-heading]]:row-start-1 [&_[cmdk-group-heading]]:pt-2.5 [&_[cmdk-group-heading]]:text-2xs [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-wide",
    "[&_[cmdk-group-items]]:col-start-2 [&_[cmdk-group-items]]:row-start-1",
    group === "Danger" && "[&_[cmdk-group-heading]]:text-destructive",
  );

/** Consecutive actions of the same group, in registry order. */
function byGroup(states: ActionState[]) {
  const groups: { group: string; states: ActionState[] }[] = [];
  for (const s of states) {
    const last = groups.at(-1);
    if (last?.group === s.action.group) last.states.push(s);
    else groups.push({ group: s.action.group, states: [s] });
  }
  return groups;
}

// ⌘K in every view. One row per action with its skip reason trailing the label and groups in a left gutter, so
// today's actions fit without a scrollbar, then the view's commands (Add links, Open links). With nothing
// selected only the commands are listed. Links pasted into the input, or anywhere outside a field, open the links
// page: the links, the view's tags or groups, and one row that saves or opens them.
export function BulkPalette({
  open,
  onOpenChange,
  page,
  onPage,
  picker,
  noun,
  selected,
  states,
  commands,
  onInvoke,
  onCommand,
  entry,
  links,
  onLinks,
  onSubmitLinks,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The picker action whose choices replace the action list, or null. */
  page: ActionMeta | null;
  onPage: (action: ActionMeta | null) => void;
  picker: Picker | null;
  noun: SelectionNoun;
  selected: number;
  states: ActionState[];
  commands: PaletteCommand[];
  onInvoke: (action: ActionMeta, detail?: string) => void;
  onCommand: (command: PaletteCommand) => void;
  entry: LinkEntry;
  /** The links page's links, or null on any other page. */
  links: string[] | null;
  onLinks: (urls: string[]) => void;
  onSubmitLinks: (urls: string[], picks: EntryPick[]) => void;
}) {
  const [search, setSearch] = useState("");
  const [picks, setPicks] = useState<EntryPick[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const onLinksPage = links !== null;
  useEffect(() => {
    setSearch("");
    setPicks([]);
  }, [page, open, onLinksPage]);
  const addLinks = (urls: string[]) => {
    setSearch("");
    onLinks(urls);
  };
  const pick = (p: EntryPick) => {
    setSearch("");
    setPicks((cur) => togglePick(cur, p, !!entry.choice?.multiple));
  };
  const submitLinks = () => {
    if (links?.length && !entry.problem(links, picks)) onSubmitLinks(links, picks);
  };
  // A new page remounts the input, and the dialog's autofocus doesn't reach it.
  useEffect(() => {
    if (open) input.current?.focus();
  }, [open, onLinksPage]);
  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Commands"
      commandKey={onLinksPage ? "links" : "commands"}
      shouldFilter={!onLinksPage}
      description={selected ? `Act on ${plural(selected, noun)}` : "Commands for this view"}
      showCloseButton={false}
      className={`top-[18%] translate-y-0 sm:max-w-[600px] ${PALETTE_INSTANT}`}
      overlayClassName={PALETTE_INSTANT}
    >
      <div className="flex items-center gap-2 border-b px-3 py-2 text-[12px] text-muted-foreground">
        {onLinksPage ? (
          <>
            {/* Out of the tab order so the dialog's autofocus lands in the input, where the tags are typed. */}
            <button type="button" tabIndex={-1} className="flex-1 text-left hover:text-foreground" onClick={() => onPage(null)}>
              ← {entry.command.label.replace("…", "")}
            </button>
            {links.length > 0 && <span>{plural(links.length, "link")}</span>}
          </>
        ) : page ? (
          <button type="button" className="hover:text-foreground" onClick={() => onPage(null)}>
            ← {page.label} on {plural(selected, noun)}
          </button>
        ) : selected ? (
          <>
            <span className="flex-1">
              Acting on <b className="tabular text-foreground">{selected} selected</b>
            </span>
            <span>Keys work without opening this menu</span>
          </>
        ) : (
          <span className="flex-1">Nothing selected · select {noun}s to act on them</span>
        )}
      </div>
      <CommandInput
        ref={input}
        value={search}
        onValueChange={setSearch}
        placeholder={
          onLinksPage
            ? links.length
              ? (entry.choice?.placeholder ?? "Paste more links…")
              : "Paste or type links…"
            : picker
              ? picker.placeholder
              : "Type a command or paste links…"
        }
        onPaste={(e) => {
          const urls = clipboardUrls(e.clipboardData);
          if (!urls.length) return;
          e.preventDefault();
          addLinks(urls);
        }}
        onKeyDown={(e) => {
          if (onLinksPage) {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              submitLinks();
            } else if (e.key === "Backspace" && !search && picks.length) setPicks(picks.slice(0, -1));
          } else if (page && e.key === "Backspace" && !search) onPage(null);
        }}
      />
      {onLinksPage && <LinkEntrySummary entry={entry} links={links} picks={picks} onUnpick={pick} />}
      <CommandList className="max-h-[60vh]">
        {!onLinksPage && <CommandEmpty>{picker ? picker.empty : "No matching command"}</CommandEmpty>}
        {onLinksPage ? (
          <LinkEntryRows
            entry={entry}
            links={links}
            search={search}
            picks={picks}
            onPick={pick}
            onLinks={addLinks}
            onSubmit={submitLinks}
          />
        ) : page && picker ? (
          <>
            <CommandGroup>
              {picker.choices.map((c) => (
                <CommandItem key={c.id} value={`${c.label} ${c.id}`} onSelect={() => onInvoke(page, c.id)}>
                  {c.icon}
                  <span className="min-w-0">
                    <span className="block truncate">{c.label}</span>
                    {c.description && <span className="block truncate text-2xs text-muted-foreground">{c.description}</span>}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
            <CommandGroup>
              <CommandItem value={picker.newLabel} forceMount onSelect={picker.onNew}>
                <Plus className="size-4" />
                {picker.newLabel}
              </CommandItem>
            </CommandGroup>
          </>
        ) : (
          <>
            {selected > 0 &&
              byGroup(states).map(({ group, states: rows }) => (
                <CommandGroup key={group} heading={group} className={gutter(group)}>
                  {rows.map((s) => {
                    const a = s.action;
                    const Icon = a.icon;
                    return (
                      <CommandItem key={a.id} value={a.label} disabled={s.disabled} onSelect={() => onInvoke(a)} className="!py-1.5">
                        <Icon className="!size-4" />
                        <span className="whitespace-nowrap">{a.label}</span>
                        {s.reason && (
                          <span className="min-w-0 truncate text-2xs text-muted-foreground" title={s.reason}>
                            {s.reason}
                          </span>
                        )}
                        <span className="ml-auto pl-2 text-[12px] tabular text-muted-foreground">
                          {s.availability.blocked ? "–" : `${s.availability.eligible.length}/${selected}`}
                        </span>
                        {a.shortcut && <Kbd className="min-w-6">{a.shortcut}</Kbd>}
                      </CommandItem>
                    );
                  })}
                </CommandGroup>
              ))}
            <CommandGroup heading="View" className={gutter("View")}>
              {commands.map((c) => {
                const Icon = c.icon;
                return (
                  <CommandItem key={c.id} value={`${c.label} ${c.description}`} disabled={!!c.disabled} onSelect={() => onCommand(c)} className="!py-1.5">
                    <Icon className="!size-4" />
                    <span className="whitespace-nowrap">{c.label}</span>
                    <span className="min-w-0 truncate text-2xs text-muted-foreground" title={c.disabled ?? c.description}>
                      {c.disabled ?? c.description}
                    </span>
                    {c.shortcut && <Kbd className="ml-auto min-w-6">{c.shortcut}</Kbd>}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </>
        )}
      </CommandList>
    </CommandDialog>
  );
}
