import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { countsKey } from "../src/library";
import { SidebarRail } from "../src/components/SidebarRail";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { Counts, Library } from "../src/types";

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

const zero: Counts = { all: 0, untagged: 0, attention: 0, tags: {}, lenses: {} };
const noop = () => {};
// The rail reads its numbers from the counts query, so each render gets a cache that holds them (or not yet).
const render = (over: Partial<Parameters<typeof SidebarRail>[0]> & { counts?: Counts | undefined } = {}) => {
  const { counts: given, ...props } = over;
  const counts = "counts" in over ? given : zero;
  const client = new QueryClient();
  if (counts) client.setQueryData(countsKey, counts);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}><TooltipProvider>
      <SidebarRail
        library={library}
        view="all"
        tagIds={["t2"]}
        activity={{ open: false, running: false, failed: false }}
        browserCount={null}
        account={{ email: "maria@example.com" }}
        onView={noop}
        onToggleTag={noop}
        onOpenLens={noop}
        onActivity={noop}
        onSignOut={noop}
        onSettings={noop} onFeedback={noop}
        {...props}
      />
    </TooltipProvider></QueryClientProvider>,
  );
};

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
  test("Activity says that something runs or failed, never how much: that waits in its panel", () => {
    const html = render({ activity: { open: false, running: true, failed: true } });
    expect(html).toContain('aria-label="Activity: running, needs attention"');
    expect(html).toContain("animate-spin");
    expect(render({ activity: { open: true, running: false, failed: false } })).toMatch(/<button[^>]*aria-label="Activity"[^>]*aria-expanded="true"/);
  });
  test("in Browser mode the rail keeps the views and the footer and drops the library tags (the groups are tests/browser-rail.test.tsx)", () => {
    const html = render({ view: "browser" });
    expect(html).toContain('aria-label="Browser');
    expect(html).not.toContain("Design systems");
    expect(html).toContain('aria-label="maria@example.com"');
    for (const b of buttons(html)) expect(b).toMatch(/aria-label="[^"]+"/);
  });
});

// FAC-600: the numbers come from GET /api/counts, for the whole library, not from the links the page holds.
describe("SidebarRail counts", () => {
  test("shows the server's numbers, including a tag's and a lens's, though the library holds no links", () => {
    const html = render({ counts: { all: 1500, untagged: 180, attention: 55, tags: { t1: 42 }, lenses: { l1: { total: 9, buckets: {} } } } });
    for (const name of ["All links, 1500", "Untagged, 180", "Needs attention, 55", "Design systems, 42", "Read later, 0", "Worth reading?, 9"])
      expect(html).toContain(`aria-label="${name}"`);
  });
  test("names the buttons without a number until the counts arrive", () => {
    const html = render({ counts: undefined });
    for (const name of ["All links", "Untagged", "Design systems", "Worth reading?"]) expect(html).toContain(`aria-label="${name}"`);
    expect(html).not.toContain("Needs attention");
  });
});
