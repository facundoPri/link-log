import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { BrowserRail } from "../src/components/browser/BrowserRail";
import { SidebarRail } from "../src/components/SidebarRail";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { Library } from "../src/types";

// FAC-561 S3: in Browser mode the rail lists the window's groups as colour dots and the browser lenses as icons.
// It has no text, so every control still needs a name; the lenses report their state with aria-pressed.
const tab = (tabId: number, groupId: number | null) => ({ tabId, groupId });
const group = (groupId: number, title: string, color: string) => ({ kind: "group", key: `g:${groupId}`, group: { groupId, title, color }, pinned: null });
const lens = (id: string, name: string, type = "choice") => ({ id, name, type, scope: "browser" });

const ws = (over: Record<string, unknown> = {}) =>
  ({
    browser: { snapshot: {} },
    tabs: [tab(1, 10), tab(2, 10), tab(3, 11), tab(4, null)],
    destinations: [
      group(10, "Research", "blue"),
      group(11, "", "red"),
      { kind: "pinned", key: "p:1", pinned: { id: "1", name: "Reading list", color: "green" } },
    ],
    groupFilter: [10],
    toggleGroupFilter: () => {},
    browserLenses: [lens("a", "Worth keeping?"), lens("b", "Open questions", "noul")],
    activeIds: ["b"],
    toggleLens: () => {},
    ...over,
  }) as unknown as Parameters<typeof BrowserRail>[0]["ws"];

const render = (over: Record<string, unknown> = {}) =>
  renderToStaticMarkup(
    <TooltipProvider>
      <BrowserRail ws={ws(over)} onEditDestination={() => {}} />
    </TooltipProvider>,
  );
const buttons = (html: string) => [...html.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]);
const button = (html: string, name: string) => buttons(html).find((b) => b.includes(`aria-label="${name}"`)) ?? "";

describe("BrowserRail", () => {
  test("every button has an aria-label", () => {
    const all = buttons(render());
    expect(all).toHaveLength(6);
    for (const b of all) expect(b).toMatch(/aria-label="[^"]+"/);
  });
  test("groups are named with their tab count; an untitled one is Unnamed group", () => {
    const html = render();
    for (const name of ["Research, 2", "Unnamed group, 1", "Reading list, not open", "Ungrouped, 1"])
      expect(html).toContain(`aria-label="${name}"`);
  });
  test("a group in the filter is pressed, one that isn't is not, and a pinned group not open has no state", () => {
    const html = render();
    expect(button(html, "Research, 2")).toContain('aria-pressed="true"');
    expect(button(html, "Unnamed group, 1")).toContain('aria-pressed="false"');
    expect(button(html, "Ungrouped, 1")).toContain('aria-pressed="false"');
    expect(button(html, "Reading list, not open")).not.toContain("aria-pressed");
  });
  test("the Ungrouped filter is pressed when it is on", () => {
    expect(button(render({ groupFilter: ["none"] }), "Ungrouped, 1")).toContain('aria-pressed="true"');
  });
  test("every lens button carries aria-pressed, true only for an active lens", () => {
    const html = render();
    expect(button(html, "Worth keeping?")).toContain('aria-pressed="false"');
    expect(button(html, "Open questions")).toContain('aria-pressed="true"');
  });
  test("the group dot has the group's colour", () => {
    expect(render()).toContain("oklch(0.62 0.16 255)");
  });
  test("row menus and create buttons are for the expanded sidebar", () => {
    const html = render();
    for (const text of ["options for", "Edit group", "Ungroup tabs", "New group", "New browser lens"]) expect(html).not.toContain(text);
  });
  test("while the extension isn't connected there are no groups to show, only the lenses", () => {
    const html = render({ browser: { snapshot: null }, destinations: [], tabs: [] });
    expect(html).not.toContain("Ungrouped");
    expect(buttons(html)).toHaveLength(2);
  });
});

describe("SidebarRail in Browser mode", () => {
  const library = { links: [], tags: [{ id: "t1", name: "Design systems", description: "", threshold: 0.5, version: 1 }], lenses: [], batches: [], capabilities: {} } as unknown as Library;
  const noop = () => {};
  const rail = (view: "all" | "browser") =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}><TooltipProvider>
        <SidebarRail
          library={library}
          view={view}
          tagIds={[]}
          activity={{ open: false, running: false, failed: false }}
          browserCount={4}
          account={{ email: "maria@example.com" }}
          onView={noop}
          onToggleTag={noop}
          onOpenLens={noop}
          onActivity={noop}
          onSignOut={noop}
          onSettings={noop} onFeedback={noop}
          browserPanel={<BrowserRail ws={ws()} onEditDestination={noop} />}
        />
      </TooltipProvider></QueryClientProvider>,
    );
  test("Browser mode puts the browser's groups and lenses in the middle, in place of tags", () => {
    const html = rail("browser");
    expect(html).toContain('aria-label="Research, 2"');
    expect(html).toContain('aria-label="Open questions"');
    expect(html).not.toContain("Design systems");
    for (const b of buttons(html)) expect(b).toMatch(/aria-label="[^"]+"/);
  });
  test("library mode shows the tags and no browser groups", () => {
    const html = rail("all");
    expect(html).toContain("Design systems");
    expect(html).not.toContain("Research");
  });
});
