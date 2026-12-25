import { FolderOpen } from "lucide-react";
import type { BrowserWorkspace, Destination } from "../../browser/useBrowserWorkspace";
import { lensIcon } from "../Sidebar";
import { RailButton } from "../RailButton";
import { Rule } from "../SidebarRail";
import { cn } from "../../lib/utils";
import { GROUP_STYLE, groupTitle } from "./groups";

type RailWorkspace = Pick<
  BrowserWorkspace,
  "browser" | "tabs" | "destinations" | "groupFilter" | "toggleGroupFilter" | "browserLenses" | "activeIds" | "toggleLens"
>;

/**
 * Browser mode's middle of the 48px rail: the window's groups as colour dots (a click filters the tab list,
 * the tooltip says the name and how many tabs), then the browser lenses as toggles. Row menus and the New
 * group / New lens buttons are for the expanded sidebar.
 */
export function BrowserRail({
  ws,
  onEditDestination,
}: {
  ws: RailWorkspace;
  onEditDestination: (d: Destination) => void;
}) {
  const connected = !!ws.browser.snapshot;
  const tabsIn = (groupId: number | null) => ws.tabs.filter((t) => t.groupId === groupId).length;
  return (
    <>
      {(ws.destinations.length > 0 || connected) && <Rule />}
      {ws.destinations.map((d) => {
        const color = GROUP_STYLE[d.kind === "group" ? d.group.color : d.pinned.color].dot;
        const open = d.kind === "group";
        const on = open && ws.groupFilter.includes(d.group.groupId);
        return (
          <RailButton
            key={d.key}
            label={open ? groupTitle(d.group.title) : d.pinned.name}
            count={open ? tabsIn(d.group.groupId) : "not open"}
            active={on}
            pressed={open ? on : undefined}
            onClick={() => (open ? ws.toggleGroupFilter(d.group.groupId) : onEditDestination(d))}
          >
            <span
              aria-hidden
              className="size-2 rounded-full"
              style={open ? { background: color } : { boxShadow: `inset 0 0 0 1.5px ${color}` }}
            />
          </RailButton>
        );
      })}
      {connected && (
        <RailButton
          label="Ungrouped"
          count={tabsIn(null)}
          active={ws.groupFilter.includes("none")}
          pressed={ws.groupFilter.includes("none")}
          onClick={() => ws.toggleGroupFilter("none")}
        >
          <FolderOpen className="size-4" />
        </RailButton>
      )}
      {ws.browserLenses.length > 0 && <Rule />}
      {ws.browserLenses.map((lens) => {
        const on = ws.activeIds.includes(lens.id);
        return (
          <RailButton key={lens.id} label={lens.name} active={on} pressed={on} onClick={() => ws.toggleLens(lens.id)}>
            {lensIcon(lens.type, cn("size-4", on && "text-brand"))}
          </RailButton>
        );
      })}
    </>
  );
}
