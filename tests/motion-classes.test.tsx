import { describe, expect, test } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { scrollBehavior } from "../src/lib/motion";
import { Button } from "../src/components/ui/button";
import { CommandDialog } from "../src/components/ui/command";
import { DialogContent, DialogOverlay } from "../src/components/ui/dialog";
import { AlertDialogContent } from "../src/components/ui/alert-dialog";
import { PALETTE_INSTANT } from "../src/components/BulkPalette";
import { SheetContent } from "../src/components/ui/sheet";
import { TooltipContent } from "../src/components/ui/tooltip";
import { Switch } from "../src/components/ui/switch";
import { TabsTrigger } from "../src/components/ui/tabs";

// FAC-604: the motion lives in class strings, and Radix portals render nothing on the server. These tests walk the
// element tree a component returns, rendering only the wrapper components it is told to (the overlays) and reading
// children for the rest, so the classes each surface ends up with can be asserted without a DOM.
type El = ReactElement<{ children?: ReactNode; className?: string; "data-slot"?: string }>;
const classesOf = (root: ReactNode, slot: string, expand: unknown[] = []): string => {
  const walk = (node: ReactNode): string | undefined => {
    if (Array.isArray(node)) return node.map(walk).find((c) => c !== undefined);
    if (!isValidElement(node)) return undefined;
    const el = node as El;
    if (el.props["data-slot"] === slot) return el.props.className ?? "";
    const inner = expand.includes(el.type) ? (el.type as (p: unknown) => ReactNode)(el.props) : undefined;
    return walk(inner) ?? walk(el.props.children);
  };
  const found = walk(root);
  if (found === undefined) throw new Error(`no element with data-slot="${slot}"`);
  return found;
};
const has = (classes: string, ...wanted: string[]) => wanted.every((c) => classes.split(/\s+/).includes(c));

describe("Sheet (mobile sidebar, narrow link panel, Activity)", () => {
  const content = classesOf(SheetContent({ side: "left", children: null }), "sheet-content");
  test("opens in 300 ms and closes in 200 ms on the drawer curve", () => {
    expect(has(content, "data-[state=open]:duration-300", "data-[state=closed]:duration-200", "ease-drawer")).toBe(true);
    expect(content).not.toContain("ease-in-out");
    expect(content).not.toContain("duration-500");
    expect(has(content, "data-[state=open]:slide-in-from-left", "data-[state=closed]:slide-out-to-left")).toBe(true);
  });
});

describe("Dialog and AlertDialog", () => {
  test("keep zoom and fade, use the strong curve, close in 150 ms", () => {
    for (const classes of [
      classesOf(DialogContent({ children: null }), "dialog-content"),
      classesOf(AlertDialogContent({}), "alert-dialog-content"),
    ]) {
      expect(has(classes, "data-[state=open]:zoom-in-95", "data-[state=open]:fade-in-0", "ease-out-strong")).toBe(true);
      expect(has(classes, "data-[state=open]:duration-200", "data-[state=closed]:duration-150")).toBe(true);
      expect(classes.split(/\s+/)).not.toContain("duration-200");
    }
  });
});

describe("⌘K palette", () => {
  const tree = CommandDialog({ open: true, className: PALETTE_INSTANT, overlayClassName: PALETTE_INSTANT, children: null });
  test("its content and overlay do not animate on open or close", () => {
    const content = classesOf(tree, "dialog-content", [DialogContent]);
    const overlay = classesOf(tree, "dialog-overlay", [DialogContent, DialogOverlay]);
    for (const classes of [content, overlay]) {
      // Important, because the dialog's own animate-in and animate-out share the variant and Tailwind's merge keeps both.
      expect(has(classes, "data-[state=open]:animate-none!", "data-[state=closed]:animate-none!")).toBe(true);
    }
  });
});

describe("Button", () => {
  const html = renderToStaticMarkup(<Button>Go</Button>);
  test("transitions scale, not transform, so the press has its 150 ms", () => {
    expect(html).toContain("transition-[color,background-color,border-color,box-shadow,scale]");
    expect(html).not.toContain("box-shadow,transform");
    expect(html).toContain("press");
  });
});

describe("Tooltip", () => {
  const classes = classesOf(TooltipContent({ children: null }), "tooltip-content");
  test("the next tooltip opens with no animation, and the first uses the strong curve and a 4 px slide", () => {
    expect(has(classes, "data-[state=instant-open]:animate-none", "ease-out-strong")).toBe(true);
    expect(has(classes, "data-[side=bottom]:slide-in-from-top-1", "data-[side=right]:slide-in-from-left-1")).toBe(true);
    expect(classes).not.toContain("slide-in-from-top-2");
  });
});

describe("Switch and tab triggers", () => {
  test("list the properties they change instead of transition-all", () => {
    const list = "transition-[color,background-color,border-color,box-shadow]";
    expect(classesOf(Switch({}), "switch")).toContain(list);
    expect(classesOf(TabsTrigger({ value: "a" }), "tabs-trigger")).toContain(list);
    expect(classesOf(Switch({}), "switch")).not.toContain("transition-all");
    expect(classesOf(TabsTrigger({ value: "a" }), "tabs-trigger")).not.toContain("transition-all");
  });
});

describe("Stylesheet", () => {
  const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
  const reduced = css.slice(css.indexOf("prefers-reduced-motion: reduce"));
  test("defines the drawer curve for the sheets", () => {
    expect(css).toContain("--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1)");
    expect(css).toContain("--ease-drawer: var(--ease-drawer)");
  });
  test("reduced motion plays each animation once, stops smooth scrolling, and leaves spinners turning", () => {
    expect(reduced).toContain("animation-iteration-count: 1 !important");
    expect(reduced).toContain("scroll-behavior: auto !important");
    expect(reduced).toMatch(/\.animate-spin\s*{[^}]*animation-duration: 1s !important[^}]*animation-iteration-count: infinite !important/);
  });
});

describe("scrollBehavior (the Inspector's jump to a media section)", () => {
  const withMedia = (reduce: boolean, run: () => void) => {
    const was = (globalThis as { matchMedia?: unknown }).matchMedia;
    (globalThis as { matchMedia?: unknown }).matchMedia = (q: string) => ({ matches: reduce && q.includes("reduce") });
    try {
      run();
    } finally {
      (globalThis as { matchMedia?: unknown }).matchMedia = was;
    }
  };
  test("is auto under prefers-reduced-motion, because the CSS rule doesn't reach scrollTo", () => {
    withMedia(true, () => expect(scrollBehavior()).toBe("auto"));
    withMedia(false, () => expect(scrollBehavior()).toBe("smooth"));
  });
});
