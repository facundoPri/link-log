// FAC-576 criterion 4: journey helpers (width sweep with an overflow check, sign-in + Connect for the extension, a settle after
// dialogs) and one journey that uses them. A fake page records what the helpers ask of Playwright, so nothing here starts a
// browser; the in-page functions run against fake globals. The converted journey itself is proven on a live instance.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PROTOCOL_VERSION } from "@linklog/browser-protocol";
import { connectExtension, installExtensionBridge, libraryStatus, measureOverflow, settle, storeBridgeMode, waitForQuiet, WIDTHS, widthSweep } from "../.agents/skills/verify-linklog/scripts/helpers";

const g = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const setGlobal = (name: string, value: unknown) => {
  if (!(name in saved)) saved[name] = g[name];
  g[name] = value;
};
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete g[k];
    else g[k] = v;
    delete saved[k];
  }
});

type Overflow = { viewport: number; scrollWidth: number; offenders: string[] };

/** A page that logs every call. `evaluate` returns what the test scripted for the in-page function it is given. */
function fakePage(opts: { overflow?: (width: number) => Overflow; status?: number } = {}) {
  const events: string[] = [];
  let width = 1000;
  const page = {
    events,
    scripts: [] as unknown[],
    routes: [] as { url: string; status: number }[],
    async setViewportSize(size: { width: number; height: number }) {
      width = size.width;
      events.push(`viewport ${size.width}x${size.height}`);
    },
    viewportSize: () => ({ width: 1000, height: 700 }),
    async evaluate(fn: (arg?: unknown) => unknown, arg?: unknown) {
      if (fn === measureOverflow) {
        events.push("measure");
        return opts.overflow ? opts.overflow(width) : { viewport: width, scrollWidth: width, offenders: [] };
      }
      if (fn === waitForQuiet) {
        events.push("settle");
        return undefined;
      }
      if (fn === libraryStatus) return opts.status ?? 200;
      events.push(`evaluate ${fn.name || "fn"}`);
      return fn(arg);
    },
    async reload() {
      events.push("reload");
    },
    async addInitScript(script: unknown) {
      page.scripts.push(script);
      events.push("addInitScript");
    },
    async route(url: string, handler: (r: { fulfill: (o: { status: number }) => Promise<void> }) => unknown) {
      events.push(`route ${url}`);
      await handler({ fulfill: async (o) => void page.routes.push({ url, status: o.status }) });
    },
    getByRole(role: string, o: { name: RegExp | string }) {
      return { click: async () => void events.push(`click ${role} ${o.name}`) };
    },
    async waitForTimeout() {
      events.push("sleep"); // settle must not be a fixed sleep
    },
  };
  return page;
}
const fakeCtx = (page: ReturnType<typeof fakePage>): never => ({
  page: page as never,
  async check(name: string, fn: () => unknown) {
    page.events.push(`check ${name}`);
    try {
      const v = await fn();
      if (v) return v;
      throw new Error("still false");
    } catch (e) {
      throw new Error(`${name}: ${(e as Error).message}`); // as the real check reports a failure
    }
  },
  async shot(name: string) {
    page.events.push(`shot ${name}`);
  },
  async note(name: string, data: unknown) {
    page.events.push(`note ${name} ${JSON.stringify(data)}`);
  },
}) as never;

describe("widthSweep", () => {
  test("sweeps 1280, 390 and 320 by default", () => {
    expect([...WIDTHS]).toEqual([1280, 390, 320]);
  });

  test("at each width: resize, settle, measure, capture, check, in that order (a failing width keeps its capture)", async () => {
    const page = fakePage();
    await widthSweep(fakeCtx(page), "library");
    const per = (w: number) => {
      const from = page.events.findIndex((e) => e.startsWith(`viewport ${w}x`));
      return page.events.slice(from, page.events.findIndex((e, i) => i > from && e.startsWith("check ")) + 1);
    };
    for (const w of [1280, 390, 320]) {
      expect(per(w).map((e) => e.replace(/ .*/, ""))).toEqual(["viewport", "settle", "measure", "shot", "check"]);
      expect(per(w)).toContain(`check library: no horizontal overflow at ${w}px`);
    }
    expect(page.events.indexOf("viewport 1280x820")).toBeLessThan(page.events.indexOf("viewport 390x820"));
    expect(page.events.indexOf("viewport 390x820")).toBeLessThan(page.events.indexOf("viewport 320x820"));
    expect(page.events).not.toContain("sleep");
  });

  test("a page wider than the viewport fails the check and keeps the measurement with the offenders", async () => {
    const page = fakePage({ overflow: (w) => (w === 320 ? { viewport: 320, scrollWidth: 412, offenders: ['div[aria-label="Selected link actions"]'] } : { viewport: w, scrollWidth: w, offenders: [] }) });
    await expect(widthSweep(fakeCtx(page), "library")).rejects.toThrow(/no horizontal overflow at 320px: the document is 412px wide in a 320px viewport; reaching past the edge: div\[aria-label="Selected link actions"\]/);
    const noted = page.events.find((e) => e.startsWith("note library-320-overflow"));
    expect(noted).toContain("412");
    expect(noted).toContain("Selected link actions");
    expect(page.events).toContain("shot library-390"); // the earlier widths were captured
    expect(page.events).toContain("shot library-320"); // and so was the one that failed
  });

  test("one pixel of rounding is not an overflow", async () => {
    const page = fakePage({ overflow: (w) => ({ viewport: w, scrollWidth: w + 1, offenders: [] }) });
    await widthSweep(fakeCtx(page), "library");
  });

  test("takes its own widths and height, and puts the viewport back", async () => {
    const page = fakePage();
    await widthSweep(fakeCtx(page), "inspector", { widths: [768], height: 900 });
    expect(page.events.filter((e) => e.startsWith("viewport"))).toEqual(["viewport 768x900", "viewport 1000x700"]);
  });

  test("puts the viewport back when a width fails, and waits for the page to settle in it", async () => {
    const page = fakePage({ overflow: (w) => ({ viewport: w, scrollWidth: w + 50, offenders: [] }) });
    await expect(widthSweep(fakeCtx(page), "x", { widths: [390] })).rejects.toThrow();
    expect(page.events.at(-2)).toBe("viewport 1000x700");
    expect(page.events.at(-1)).toMatch(/^settle/);
  });
});

describe("measureOverflow (in the page)", () => {
  const el = (tag: string, rect: { left: number; right: number }, extra: { id?: string; label?: string; position?: string } = {}) => ({
    tagName: tag.toUpperCase(),
    id: extra.id ?? "",
    getAttribute: (n: string) => (n === "aria-label" ? extra.label ?? null : null),
    getBoundingClientRect: () => ({ ...rect, width: rect.right - rect.left }),
    position: extra.position ?? "static",
  });
  const page = (scrollWidth: number, innerWidth: number, els: ReturnType<typeof el>[]) => {
    setGlobal("window", { innerWidth });
    setGlobal("document", { documentElement: { scrollWidth, clientWidth: innerWidth }, body: { querySelectorAll: () => els } });
    setGlobal("getComputedStyle", (e: ReturnType<typeof el>) => ({ position: e.position }));
  };

  test("reports the viewport and document width", () => {
    page(320, 320, []);
    expect(measureOverflow()).toEqual({ viewport: 320, scrollWidth: 320, offenders: [] });
  });

  test("names the elements that reach past the right edge", () => {
    page(412, 320, [el("div", { left: 0, right: 300 }), el("div", { left: 10, right: 412 }, { label: "Selected link actions" }), el("table", { left: 0, right: 500 }, { id: "usage" })]);
    expect(measureOverflow().offenders).toEqual(['div[aria-label="Selected link actions"]', "table#usage"]);
  });

  test("ignores fixed elements and invisible ones", () => {
    page(320, 320, [el("div", { left: 400, right: 500 }, { position: "fixed" }), el("div", { left: 400, right: 400 })]);
    expect(measureOverflow().offenders).toEqual([]);
  });

  test("lists at most ten", () => {
    page(900, 320, Array.from({ length: 30 }, () => el("p", { left: 0, right: 900 })));
    expect(measureOverflow().offenders.length).toBe(10);
  });
});

describe("settle", () => {
  const animation = (iterations: number, finishAfterMs?: number) => ({
    playState: finishAfterMs === undefined ? "running" : "running",
    effect: { getTiming: () => ({ iterations }) },
    finished: finishAfterMs === undefined ? new Promise(() => {}) : new Promise((r) => setTimeout(r, finishAfterMs)),
  });
  const inPage = (animations: unknown[]) => {
    setGlobal("document", { getAnimations: () => animations, fonts: { ready: Promise.resolve() } });
    setGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 0));
  };

  test("waits for a finite animation to finish, then a frame", async () => {
    inPage([animation(1, 60)]);
    const t0 = Date.now();
    await waitForQuiet(2000);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
  });

  test("does not wait for an animation that never ends (a spinner)", async () => {
    inPage([animation(Infinity)]);
    const t0 = Date.now();
    await waitForQuiet(2000);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  test("gives up at the timeout rather than hanging a journey", async () => {
    inPage([animation(1)]); // finite, but it never finishes
    const t0 = Date.now();
    await waitForQuiet(150);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  test("settle(page) runs the in-page wait, not a fixed sleep", async () => {
    const page = fakePage();
    await settle(page as never);
    expect(page.events).toEqual(["settle"]);
  });
});

describe("connectExtension", () => {
  test("installExtensionBridge injects the bridge and keeps GitHub off the network", async () => {
    const page = fakePage();
    const bridge = () => {};
    await installExtensionBridge(page as never, bridge);
    expect(page.scripts).toEqual([bridge]);
    expect(page.routes).toEqual([{ url: "https://api.github.com/**", status: 404 }]);
  });

  test("checks the page is signed in, stores the mode with the current protocol and reloads", async () => {
    const store = new Map<string, string>([["fakeOpenLog", "[1]"]]);
    setGlobal("sessionStorage", { setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k), getItem: (k: string) => store.get(k) ?? null });
    const page = fakePage();
    await connectExtension(page as never, { protocol: PROTOCOL_VERSION, caps: ["tabs", "open"], open: "partial" });
    expect(JSON.parse(store.get("fakeBridge")!)).toEqual({ protocol: PROTOCOL_VERSION, caps: ["tabs", "open"], open: "partial" });
    expect(store.has("fakeOpenLog")).toBe(false); // each connection starts with an empty open log
    expect(page.events.at(-1)).toBe("reload");
  });

  test("null removes the fake: no extension", async () => {
    const store = new Map<string, string>([["fakeBridge", "{}"]]);
    setGlobal("sessionStorage", { setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k), getItem: () => null });
    await connectExtension(fakePage() as never, null);
    expect(store.has("fakeBridge")).toBe(false);
  });

  test("openBrowser clicks the Browser nav after the reload", async () => {
    setGlobal("sessionStorage", { setItem() {}, removeItem() {}, getItem: () => null });
    const page = fakePage();
    await connectExtension(page as never, { protocol: PROTOCOL_VERSION }, { openBrowser: true });
    const tail = page.events.slice(-2);
    expect(tail[0]).toBe("reload");
    expect(tail[1]).toMatch(/^click button .*Browser/);
  });

  test("fails fast, naming the problem, when the page is not signed in", async () => {
    const page = fakePage({ status: 401 });
    await expect(connectExtension(page as never, { protocol: PROTOCOL_VERSION })).rejects.toThrow(/not signed in/i);
    expect(page.events).not.toContain("reload");
  });

  test("refuses a mode without a protocol number: a literal or missing one puts the page on the update screen", async () => {
    await expect(connectExtension(fakePage() as never, { caps: [] } as never)).rejects.toThrow(/PROTOCOL_VERSION/);
  });

  test("storeBridgeMode is what runs in the page", () => {
    const store = new Map<string, string>();
    setGlobal("sessionStorage", { setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    storeBridgeMode({ protocol: 9 });
    expect(store.get("fakeBridge")).toBe('{"protocol":9}');
  });
});

describe("the converted journey", () => {
  const journey = readFileSync(resolve(import.meta.dir, "../.agents/skills/verify-linklog/journeys/bulk-open.ts"), "utf8");

  test("bulk-open uses the shared helpers instead of its own copies", () => {
    expect(journey).toContain('from "../scripts/helpers"');
    for (const name of ["connectExtension", "installExtensionBridge", "settle", "widthSweep"]) expect(journey).toContain(name);
    expect(journey).not.toContain('sessionStorage.setItem("fakeBridge"');
    expect(journey).not.toContain('page.route("https://api.github.com');
  });

  test("it still imports the protocol, so CI keeps selecting it (browser-journeys.yml)", () => {
    expect(journey).toContain("@linklog/browser-protocol");
    expect(journey).toMatch(/protocol: PROTOCOL_VERSION/);
  });
});
