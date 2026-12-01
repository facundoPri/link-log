import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SidebarRail } from "../src/components/SidebarRail";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { Library } from "../src/types";

// FAC-561 S2: the rail has no text, so every control it renders must still have a name.
const tag = (id: string, name: string) => ({ id, name, description: "", threshold: 0.5, version: 1 });
const lens = (id: string, name: string, scope: "library" | "browser" = "library") =>
  ({ id, name, type: "choice", scope }) as unknown as Library["lenses"][number];
const library = {
  links: [],
  tags: [tag("t1", "Design systems"), tag("t2", "Read later")],
  lenses: [lens("l1", "Worth reading?"), lens("l2", "Open tabs", "browser")],
  batches: [],
  capabilities: {},
} as unknown as Library;

const noop = () => {};
const render = (over: Partial<Parameters<typeof SidebarRail>[0]> = {}) =>
  renderToStaticMarkup(
    <TooltipProvider>
      <SidebarRail
        library={library}
        view="all"
        tagIds={["t2"]}
        activeBatch={null}
        browserCount={null}
        account={{ email: "maria@example.com" }}
        onView={noop}
        onToggleTag={noop}
        onOpenLens={noop}
        onActivity={noop}
        onSignOut={noop}
        onSettings={noop}
        {...over}
      />
    </TooltipProvider>,
  );

const buttons = (html: string) => [...html.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]);

describe("SidebarRail", () => {
  test("every button has an aria-label", () => {
    const all = buttons(render());
    expect(all).toHaveLength(8);
    for (const b of all) expect(b).toMatch(/aria-label="[^"]+"/);
  });
  test("every button is named after its target and carries the count", () => {
    const html = render();
    for (const name of ["All links, 0", "Untagged, 0", "Browser", "Design systems, 0", "Worth reading?, 0", "Activity", "maria@example.com"])
      expect(html).toContain(`aria-label="${name}"`);
  });
  test("browser lenses are not library lenses, so they are not on the rail", () => {
    expect(render()).not.toContain("Open tabs");
  });
  test("the rail has no create buttons: New tag, New lens and New group are for the expanded sidebar", () => {
    const html = render();
    for (const name of ["New tag", "New lens", "New group"]) expect(html).not.toContain(name);
  });
  test("an active batch shows its pulsing dot and names it", () => {
    const html = render({ activeBatch: { label: "Tagging 14 links…" } });
    expect(html).toContain('aria-label="Tagging 14 links…"');
    expect(html).toContain("animate-pulse");
  });
  test("in Browser mode the rail keeps the views and the footer and drops the library tags (the groups are tests/browser-rail.test.tsx)", () => {
    const html = render({ view: "browser" });
    expect(html).toContain('aria-label="Browser');
    expect(html).not.toContain("Design systems");
    expect(html).toContain('aria-label="maria@example.com"');
    for (const b of buttons(html)) expect(b).toMatch(/aria-label="[^"]+"/);
  });
});
