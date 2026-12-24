// The FAC-598 performance baseline: drives the web app on a seeded verify-linklog instance with Chromium
// (Playwright) and records one number per flow and profile. Method and results: docs/perf/2026-12-baseline.md.
//
//   bun .agents/skills/verify-linklog/scripts/verify.ts up
//   bun scripts/seed-perf-library.ts
//   bun scripts/perf/baseline.ts --profile desktop --runs 3          # results -> .cache/perf/<stamp>/
//   bun scripts/perf/baseline.ts --profile mobile --runs 3
//   bun scripts/perf/baseline.ts --profile mobile --traces           # also one traced run per flow
//   --flows load,scroll,search,filters,sidebar,inspector,refetch,mutation   (default: all)
//   --wait-idle <pct>  before each flow, wait (up to 10 s) until the machine's CPU has been at least this idle for 2 s, for a
//                      shared machine. `host` in the result records, for each measured flow, whether it finished, the CPU idle %
//                      and the wait. Traced runs do neither.
//   --returning-user   the browser has the signed-in hint a returning user's has (`linklog.signed-in` in localStorage),
//                      so the page reads its first page and library alongside the session check (FAC-599). Without it,
//                      each context carries only the session cookie, as a browser that never showed the library.
//
// Profiles (CDP): desktop = no CPU throttle, 10 Mbps / 40 ms RTT (Lighthouse's desktop preset), 1440x900;
//                 mobile  = 4x CPU throttle, 1.6 Mbps down / 750 Kbps up / 150 ms RTT (Lighthouse slow 4G), 390x844 @3x touch.
// Every run is a fresh browser context (cold HTTP cache), except `load-warm`, which reloads inside the cold run's context.
// Images are answered by the harness (the seed's `img.perf.example` is never resolved), so they cost CPU and decode
// but not network. All metrics come from the page itself (Event Timing, Long Tasks, rAF, CDP Network), never from video.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright-core";
import { startProxy } from "./proxy";

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1];
};
const flag = (name: string) => process.argv.includes(name);
const ROOT = resolve(import.meta.dir, "../..");
const PROFILE = (arg("--profile", "desktop") as "desktop" | "mobile");
const RUNS = Number(arg("--runs", "3"));
const FLOWS = (arg("--flows") ?? "load,scroll,search,filters,sidebar,inspector,refetch,mutation").split(",");
const TRACES = flag("--traces");
const RETURNING_USER = flag("--returning-user");
const WAIT_IDLE = Number(arg("--wait-idle", "0"));
const runDir = resolve(ROOT, arg("--run") ?? readFileSync(join(ROOT, ".cache/verify-linklog/current"), "utf8").trim());
const session = JSON.parse(readFileSync(join(runDir, "session.json"), "utf8")) as { ui: string; accounts: { email: string; cookie: string }[] };
const manifest = JSON.parse(readFileSync(join(runDir, "seed-manifest.json"), "utf8")) as { contentLinkIds: string[]; links: number; topTag: string };
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outDir = resolve(ROOT, arg("--out") ?? `.cache/perf/${stamp}`);
mkdirSync(outDir, { recursive: true });

const PROFILES = {
  desktop: { viewport: { width: 1440, height: 900 }, cpu: 1, latency: 40, down: 1_250_000, up: 1_250_000, mobile: false },
  mobile: { viewport: { width: 390, height: 844 }, cpu: 4, latency: 150, down: 200_000, up: 93_750, mobile: true },
}[PROFILE];

const COOKIES = session.accounts[0]!.cookie.split("; ").map((c) => {
  const i = c.indexOf("=");
  return { name: c.slice(0, i), value: c.slice(i + 1) };
});

/** A 96x64 noise PNG, ~25 KB: the weight of a small thumbnail, so decode and paint costs are realistic. */
function noisePng() {
  const w = 96, h = 64;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let a = 7;
  for (let y = 0; y < h; y++) for (let x = 0; x < w * 3; x++) { a = (a * 1103515245 + 12345) & 0x7fffffff; raw[y * (w * 3 + 1) + 1 + x] = 90 + ((a >> 16) % 80); }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(body)); return Buffer.concat([len, body, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", Buffer.from(Bun.deflateSync(raw))), chunk("IEND", Buffer.alloc(0))]);
}
const PNG = noisePng();
const FAVICON = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

/** Runs in the page before the app: observers and the helpers the flows call. */
const INIT = `(() => {
  const p = (window.__p = { longtasks: [], events: [], frames: [], firstRow: null, allRows: null, counts: null, errors: [] });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) p.longtasks.push([e.startTime, e.duration]); }).observe({ type: "longtask", buffered: true });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) p.events.push({ name: e.name, s: e.startTime, d: e.duration, ps: e.processingStart, pe: e.processingEnd, id: e.interactionId }); }).observe({ type: "event", durationThreshold: 16, buffered: true });
  for (const t of ["pointerdown", "keydown"]) addEventListener(t, (e) => { p.lastInput = e.timeStamp; }, true);
  const paint = (cb) => requestAnimationFrame(() => requestAnimationFrame(() => cb(performance.now())));
  p.settle = (pred, timeout = 20000) => new Promise((res, rej) => {
    const check = () => { try { if (!pred()) return false; } catch { return false; } paint(res); return true; };
    if (check()) return;
    const mo = new MutationObserver(() => { if (check()) mo.disconnect(); });
    mo.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    // Layout and transitions change what the predicate reads without touching the DOM, so it is also polled.
    const poll = setInterval(() => { if (check()) { mo.disconnect(); clearInterval(poll); } }, 40);
    setTimeout(() => { mo.disconnect(); clearInterval(poll); rej(new Error("settle timeout: " + pred)); }, timeout);
  });
  p.startFrames = () => { p.frames = []; p.sampling = true; let last = performance.now(); const tick = (t) => { if (!p.sampling) return; p.frames.push(t - last); last = t; requestAnimationFrame(tick); }; requestAnimationFrame(tick); };
  p.stopFrames = () => { p.sampling = false; return p.frames; };
  // Rows in the list: a virtual list says it in aria-setsize (FAC-599); a full list has every row in the DOM.
  p.rows = () => { const i = document.querySelector('main [role=listitem][aria-setsize]'); return i ? Number(i.getAttribute('aria-setsize')) : document.querySelectorAll('[data-pick-id]').length; };
})()`;

type Metrics = Record<string, number>;

/**
 * The "library part" of the traffic: what the list, its counts and its filters read (FAC-597's ≤ 60 KB bar). Before FAC-599
 * that was the whole library in one response; with a paged list it is the library without links, the list's pages,
 * the ids behind select all, rows read by id, lens verdicts, counts and domains. A dismiss is counted for the mutation flow.
 */
const LIBRARY_PART = /\/api\/(library(\?|$)|links(\?|$|\/ids|\/lookup)|links\/[^/]+\/dismiss|lenses\/[^/]+\/verdicts|counts|domains)/;

async function expectedCounts() {
  const library = (await (await fetch(`${session.ui}/api/library`, { headers: { Cookie: session.accounts[0]!.cookie } })).json()) as { links: { tags: unknown[]; attention_kind: string | null }[] };
  return { all: library.links.length, untagged: library.links.filter((l) => !l.tags.length).length, attention: library.links.filter((l) => l.attention_kind !== null).length };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const pct = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))] ?? 0;
const r1 = (n: number) => Math.round(n * 10) / 10;

const consoleLog = new Map<string, { type: string; text: string; location: string; flow: string; count: number }>();
const failedRequests = new Map<string, number>();

const cpuTimes = () => cpus().reduce((a, { times: t }) => ({ idle: a.idle + t.idle, all: a.all + t.user + t.nice + t.sys + t.idle + t.irq }), { idle: 0, all: 0 });
const idleSince = (from: ReturnType<typeof cpuTimes>) => { const to = cpuTimes(); return (100 * (to.idle - from.idle)) / Math.max(1, to.all - from.all); };
async function waitIdle() {
  const start = Date.now();
  for (let calm = 0; WAIT_IDLE && calm < 4 && Date.now() - start < 10_000; ) {
    const from = cpuTimes();
    await Bun.sleep(500);
    calm = idleSince(from) >= WAIT_IDLE ? calm + 1 : 0;
  }
  return Date.now() - start;
}

type Env = { browser: Browser; origin: string; counts: Awaited<ReturnType<typeof expectedCounts>> };
class Run {
  context!: BrowserContext;
  page!: Page;
  cdp!: CDPSession;
  flow = "load";
  net = { requests: 0, encoded: 0, decoded: 0, libraryEncoded: 0, libraryDecoded: 0, libraryMs: 0, libraryRequests: 0, byType: {} as Record<string, number> };
  private libStart = new Map<string, number>();
  private libIds = new Set<string>();
  private libOpen = new Set<string>();
  constructor(private env: Env) {}

  async open() {
    this.context = await this.env.browser.newContext({
      viewport: PROFILES.viewport,
      deviceScaleFactor: PROFILES.mobile ? 3 : 1,
      isMobile: PROFILES.mobile,
      hasTouch: PROFILES.mobile,
      acceptDownloads: false,
    });
    await this.context.addCookies(COOKIES.map((c) => ({ ...c, url: this.env.origin })));
    await this.context.addInitScript(INIT);
    if (RETURNING_USER) await this.context.addInitScript(`try { localStorage.setItem("linklog.signed-in", "1"); } catch {}`);
    this.page = await this.context.newPage();
    this.cdp = await this.context.newCDPSession(this.page);
    // Playwright turns the HTTP cache off while it intercepts requests; the warm load needs it on.
    await this.cdp.send("Network.enable");
    // The seed's image host is answered here, through CDP rather than Playwright's route: a route turns the HTTP cache off,
    // and the warm load needs it on.
    await this.cdp.send("Fetch.enable", { patterns: [{ urlPattern: "https://img.perf.example/*", requestStage: "Request" }] });
    this.cdp.on("Fetch.requestPaused", (e) => {
      const dead = e.request.url.includes("/f/") ? false : Number(e.request.url.match(/(\d+)\.jpg/)?.[1] ?? 0) % 33 === 7;
      const favicon = e.request.url.includes("/f/");
      // A small share of thumbnails is dead, as it is in a real library; the app falls back, and Chrome logs each one.
      void this.cdp.send("Fetch.fulfillRequest", { requestId: e.requestId, responseCode: dead ? 404 : 200, responseHeaders: [{ name: "Content-Type", value: "image/png" }, { name: "Cache-Control", value: "max-age=3600" }], body: (dead ? Buffer.alloc(0) : favicon ? FAVICON : PNG).toString("base64") }).catch(() => {});
    });
    await this.cdp.send("Network.setCacheDisabled", { cacheDisabled: false });
    await this.cdp.send("Network.emulateNetworkConditions", { offline: false, latency: PROFILES.latency, downloadThroughput: PROFILES.down, uploadThroughput: PROFILES.up });
    if (PROFILES.cpu > 1) await this.cdp.send("Emulation.setCPUThrottlingRate", { rate: PROFILES.cpu });
    this.cdp.on("Network.requestWillBeSent", (e) => {
      if (e.request.url.includes("img.perf.example")) return;
      this.net.requests++;
      if (LIBRARY_PART.test(e.request.url)) { this.libIds.add(e.requestId); this.libOpen.add(e.requestId); this.libStart.set(e.requestId, e.timestamp); }
    });
    if (flag("--debug-net")) this.cdp.on("Network.responseReceived", (e) => { if (!e.response.url.includes("img.perf")) console.log(`  [net ${this.flow}] ${e.response.status} cache=${e.response.fromDiskCache || false} ${e.response.url.replace(this.env.origin, "")}`); });
    this.cdp.on("Network.dataReceived", (e) => {
      this.net.decoded += e.dataLength;
      if (this.libIds.has(e.requestId)) this.net.libraryDecoded += e.dataLength;
    });
    this.cdp.on("Network.loadingFailed", (e) => void this.libOpen.delete(e.requestId));
    this.cdp.on("Network.loadingFinished", (e) => {
      this.libOpen.delete(e.requestId);
      this.net.encoded += e.encodedDataLength;
      if (this.libIds.has(e.requestId)) {
        this.net.libraryEncoded += e.encodedDataLength;
        this.net.libraryRequests++;
        this.net.libraryMs += (e.timestamp - (this.libStart.get(e.requestId) ?? e.timestamp)) * 1000;
      }
    });
    this.page.on("console", (m) => {
      if (!["error", "warning"].includes(m.type())) return;
      const l = m.location();
      const location = l.url ? `${l.url.replace(this.env.origin, "")}:${l.lineNumber}:${l.columnNumber}` : "";
      const key = `${m.type()}|${m.text()}|${location}`;
      const hit = consoleLog.get(key);
      if (hit) hit.count++;
      else consoleLog.set(key, { type: m.type(), text: m.text(), location, flow: this.flow, count: 1 });
    });
    this.page.on("pageerror", (e) => {
      const key = `pageerror|${e.message}`;
      const hit = consoleLog.get(key);
      if (hit) hit.count++;
      else consoleLog.set(key, { type: "pageerror", text: `${e.message}\n${(e.stack ?? "").split("\n").slice(1, 4).join("\n")}`, location: "", flow: this.flow, count: 1 });
    });
    this.page.on("requestfailed", (r) => { if (!r.url().includes("img.perf.example")) failedRequests.set(`${r.method()} ${r.url()} ${r.failure()?.errorText}`, 1); });
    this.page.on("response", (r) => { if (r.status() >= 400 && !r.url().includes("img.perf.example")) failedRequests.set(`${r.request().method()} ${r.url().replace(this.env.origin, "")} → ${r.status()}`, 1); });
  }

  resetNet() {
    this.net = { requests: 0, encoded: 0, decoded: 0, libraryEncoded: 0, libraryDecoded: 0, libraryMs: 0, libraryRequests: 0, byType: {} };
  }

  /** Waits until no long task has ended for `quiet` ms, and returns the long tasks since `since` (page time). */
  async quiet(since: number, quiet = 1500, max = 60_000) {
    const deadline = Date.now() + max;
    for (;;) {
      const { tasks, now } = await this.page.evaluate(() => ({ tasks: (window as any).__p.longtasks as number[][], now: performance.now() }));
      const last = tasks.filter(([s, d]) => s! + d! > since).at(-1);
      if (now - (last ? last[0]! + last[1]! : since) >= quiet || Date.now() > deadline) return tasks.filter(([s, d]) => s! + d! > since) as [number, number][];
      await Bun.sleep(150);
    }
  }

  async blocking(from: number, to = Infinity) {
    const tasks = (await this.page.evaluate(() => (window as any).__p.longtasks as number[][])).filter(([s]) => s! >= from && s! < to);
    return { tbt: tasks.reduce((a, [, d]) => a + Math.max(0, d! - 50), 0), longest: Math.max(0, ...tasks.map(([, d]) => d!)), count: tasks.length, busy: tasks.reduce((a, [, d]) => a + d!, 0) };
  }

  /** Interactions (Event Timing, one per interactionId, worst entry) that started after `from`. */
  async interactions(from: number) {
    const events = (await this.page.evaluate(() => (window as any).__p.events as { name: string; s: number; d: number; ps: number; id: number }[])).filter((e) => e.s >= from && e.id > 0);
    const byId = new Map<number, { d: number; delay: number; name: string }>();
    for (const e of events) {
      const cur = byId.get(e.id);
      if (!cur || e.d > cur.d) byId.set(e.id, { d: e.d, delay: e.ps - e.s, name: e.name });
    }
    return [...byId.values()];
  }

  async now() { return this.page.evaluate(() => performance.now()); }
  async settle(pred: string, action: () => Promise<unknown>, timeout = 25_000) {
    const wait = this.page.evaluate(([p, t]) => (window as any).__p.settle(new Function(`return (${p})`), t) as Promise<number>, [pred, timeout] as const);
    wait.catch(() => {});
    const t0 = await this.now();
    await action();
    const done = await wait;
    return { t0, done, ms: done - ((await this.page.evaluate(() => (window as any).__p.lastInput as number)) ?? t0) };
  }

  async load(kind: "cold" | "warm") {
    this.flow = `load-${kind}`;
    this.resetNet();
    const wantCounts = this.env.counts;
    const ready = `document.querySelector('[data-pick-id]')`;
    const countsOk = `(() => { const n = document.querySelector('nav[aria-label=Library]')?.textContent ?? ''; return n.includes('All links${wantCounts.all}Untagged${wantCounts.untagged}${wantCounts.attention ? `Needs attention${wantCounts.attention}` : ""}'); })()`;
    if (kind === "cold") {
      // Install the observers before the first paint, and read the app-level marks when they fire.
      await this.page.addInitScript(`(() => { const mark = (name, pred) => { const check = () => { try { if (!pred()) return false; } catch { return false; } requestAnimationFrame(() => requestAnimationFrame(() => { window.__p[name] = performance.now(); })); return true; }; const start = () => { if (check()) return; const mo = new MutationObserver(() => { if (check()) mo.disconnect(); }); mo.observe(document, { subtree: true, childList: true }); }; if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start(); }; mark('firstRow', () => ${ready}); mark('allRows', () => window.__p.rows() >= ${manifest.links}); ${PROFILES.mobile ? '' : `mark('counts', () => ${countsOk});`} })()`);
      await this.page.goto(this.env.origin, { waitUntil: "commit" });
    } else await this.page.reload({ waitUntil: "commit" });
    // On a phone the sidebar (and its counts) lives in a closed sheet: its numbers are measured by the sidebar flow.
    await this.page.waitForFunction(() => (window as any).__p?.allRows !== null, undefined, { timeout: 60_000, polling: 100 });
    // The counts come from their own request, which can land after the rows. A mark that never came stays null in `runsData`.
    if (!PROFILES.mobile) await this.page.waitForFunction(() => (window as any).__p.counts !== null, undefined, { timeout: 30_000, polling: 100 }).catch(() => {});
    const quietTasks = await this.quiet(0, 2000);
    // The page "responds": click the search box once the load settles, and read the delay of that input.
    const marks = await this.page.evaluate(() => ({ ...(window as any).__p }) as { firstRow: number; allRows: number; counts: number });
    const fcp = await this.page.evaluate(() => performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0);
    const nav = await this.page.evaluate(() => { const n = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming; return { ttfb: n.responseStart, dcl: n.domContentLoadedEventEnd, load: n.loadEventEnd }; });
    const heap = await this.cdp.send("Runtime.getHeapUsage");
    const dom = await this.page.evaluate(() => document.querySelectorAll("*").length);
    const tbt = quietTasks.filter(([s]) => s! >= fcp).reduce((a, [, d]) => a + Math.max(0, d! - 50), 0);
    const lastTask = quietTasks.at(-1);
    const m: Metrics = {
      ttfb_ms: nav.ttfb, fcp_ms: fcp, first_rows_ms: marks.firstRow, all_rows_ms: marks.allRows, ...(PROFILES.mobile ? {} : { counts_ms: marks.counts }),
      busy_until_ms: lastTask ? lastTask[0]! + lastTask[1]! : 0, tbt_ms: tbt, longest_task_ms: Math.max(0, ...quietTasks.map(([, d]) => d!)), long_tasks: quietTasks.length,
      requests: this.net.requests, transfer_kb: this.net.encoded / 1024, decoded_kb: this.net.decoded / 1024,
      library_transfer_kb: this.net.libraryEncoded / 1024, library_decoded_kb: this.net.libraryDecoded / 1024, library_ms: this.net.libraryMs,
      dom_nodes: dom, heap_mb: heap.usedSize / 1048576,
    };
    // Input delay of the first interaction after rows are visible.
    const before = await this.now();
    await this.page.locator('input[placeholder*="Search"]').first().click().catch(() => {});
    await Bun.sleep(300);
    const inter = await this.interactions(before - 1);
    if (inter.length) { m.first_input_delay_ms = inter[0]!.delay; m.first_input_duration_ms = inter[0]!.d; }
    await this.page.keyboard.press("Escape");
    return m;
  }

  async scroll() {
    this.flow = "scroll";
    await this.page.evaluate(() => (document.querySelector("[role=list]")!.parentElement as HTMLElement).scrollTo(0, 0));
    await Bun.sleep(400);
    const box = await this.page.evaluate(() => { const el = document.querySelector("[role=list]")!.parentElement as HTMLElement; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    // The end is drawn when the row whose position is the list's size is on the page (a full list: its last row).
    const atEnd = `(() => { const el = document.querySelector("[role=list]").parentElement; if (el.scrollHeight - el.scrollTop - el.clientHeight > 2) return false; const i = document.querySelector('main [role=listitem][aria-setsize]'); return !i || !!document.querySelector('main [role=listitem][aria-posinset="' + i.getAttribute('aria-setsize') + '"]'); })()`;
    const left = () => this.page.evaluate(() => { const el = document.querySelector("[role=list]")!.parentElement as HTMLElement; return el.scrollHeight - el.scrollTop - el.clientHeight; });
    const from = await this.now();
    await this.page.evaluate(() => (window as any).__p.startFrames());
    // A brisk flick, like a trackpad or a thumb (px/s); the gesture runs through the compositor like real input.
    // A paged list grows as it scrolls: flick again over what is left until the last row is drawn.
    let scrolled = 0, gestures = 0;
    const deadline = Date.now() + 120_000;
    while (!(await this.page.evaluate(atEnd)) && Date.now() < deadline) {
      const distance = await left();
      if (distance < 2) { await Bun.sleep(16); continue; }
      gestures++;
      scrolled += distance;
      await this.cdp.send("Input.synthesizeScrollGesture", { x: box.x, y: box.y, yDistance: -distance, speed: PROFILES.mobile ? 4500 : 5000, gestureSourceType: PROFILES.mobile ? "touch" : "mouse", preventFling: true });
    }
    const end = await this.now();
    const frames = (await this.page.evaluate(() => (window as any).__p.stopFrames())) as number[];
    if (!(await this.page.evaluate(atEnd))) throw new Error("scroll: the last row was not drawn after 120 s");
    const b = await this.blocking(from);
    const jank = frames.filter((f) => f > 33.4).length;
    const settled = frames.length ? frames : [0];
    const total = frames.reduce((a, f) => a + f, 0) || 1;
    return {
      scrolled_px: scrolled, gestures, to_end_ms: end - from, duration_s: total / 1000, fps_avg: (frames.length / total) * 1000, frame_p95_ms: pct(settled, 0.95), frame_max_ms: Math.max(...settled),
      dropped_frames: frames.reduce((a, f) => a + Math.max(0, Math.round(f / 16.7) - 1), 0), frames_over_33ms: jank, long_tasks: b.count, tbt_ms: b.tbt, longest_task_ms: b.longest,
    } as Metrics;
  }

  /** A virtual list draws only the rows near the viewport: scroll page by page until the row is drawn (a no-op on a full list). */
  async mountRow(selector: string, present = `!!document.querySelector(${JSON.stringify(selector)})`) {
    for (let i = 0; i < 400 && !(await this.page.evaluate(present)); i++) {
      await this.page.evaluate(() => { const el = document.querySelector("[role=list]")!.parentElement as HTMLElement; el.scrollTop += el.clientHeight * 0.8; });
      await Bun.sleep(50);
    }
  }

  async resetList() {
    await this.page.evaluate(() => (document.querySelector("[role=list]")?.parentElement as HTMLElement | null)?.scrollTo(0, 0));
    await Bun.sleep(300);
  }

  async search() {
    this.flow = "search";
    await this.resetList();
    const box = this.page.locator('input[placeholder*="Search"]').first();
    await box.click();
    await Bun.sleep(300);
    const from = await this.now();
    const word = "async cache";
    // A search that narrows the list as the user types; the last rows count is what the text should match.
    await this.page.keyboard.type(word, { delay: 120 });
    // The search waits for a pause in typing and then for the server: measure until its result is on screen, and clear only then.
    await this.page.waitForFunction((n) => (window as any).__p.rows() < n, manifest.links, { timeout: 10_000, polling: 50 });
    await this.quiet(from, 600);
    const typed = await this.interactions(from);
    const bt = await this.blocking(from);
    const rows = await this.page.locator("[data-pick-id]").count();
    const clearFrom = await this.now();
    const clear = await this.settle(`window.__p.rows() >= ${manifest.links}`, async () => { await this.page.keyboard.press("ControlOrMeta+A"); await this.page.keyboard.press("Backspace"); });
    await this.quiet(clearFrom, 600);
    const cleared = await this.interactions(clearFrom);
    const ds = typed.map((i) => i.d);
    return {
      keystrokes: word.length, matches: rows, key_p50_ms: median(ds), key_worst_ms: Math.max(0, ...ds), key_input_delay_max_ms: Math.max(0, ...typed.map((i) => i.delay)), tbt_ms: bt.tbt, long_tasks: bt.count, longest_task_ms: bt.longest,
      clear_to_all_rows_ms: clear.ms, clear_interaction_worst_ms: Math.max(0, ...cleared.map((i) => i.d)),
    } as Metrics;
  }

  async filters() {
    this.flow = "filters";
    await this.resetList();
    const durations: number[] = [];
    const settles: number[] = [];
    const firstId = await this.page.evaluate(() => document.querySelector("[data-pick-id]")!.getAttribute("data-pick-id"));
    const sortButton = () => this.page.locator('[aria-label*="ecently saved first"]').first();
    const stepsRun: [string, () => Promise<unknown>, string][] = [
      ["tag on", () => this.sidebarItem(manifest.topTag).click(), `window.__p.rows() < ${manifest.links}`],
      ["tag off", () => this.sidebarItem(manifest.topTag).click(), `window.__p.rows() >= ${manifest.links}`],
      ["untagged", () => this.sidebarItem("Untagged").click(), `window.__p.rows() === ${this.env.counts.untagged}`],
      ["attention", () => this.sidebarItem("Needs attention").click(), `window.__p.rows() === ${this.env.counts.attention}`],
      ["all links", () => this.sidebarItem("All links").click(), `window.__p.rows() >= ${manifest.links}`],
      // Mobile keeps sorting inside the Filter menu, which this baseline does not drive.
      ...(PROFILES.mobile ? [] : [
        ["sort", () => sortButton().click(), `document.querySelector('[data-pick-id]')?.getAttribute('data-pick-id') !== ${JSON.stringify(firstId)}`],
        ["sort back", () => sortButton().click(), `document.querySelector('[data-pick-id]')?.getAttribute('data-pick-id') === ${JSON.stringify(firstId)}`],
      ] as [string, () => Promise<unknown>, string][]),
    ];
    const per: Record<string, number> = {};
    for (const [name, act, pred] of stepsRun) {
      if (PROFILES.mobile) await this.openMobileMenuFor(name);
      const from = await this.now();
      const s = await this.settle(pred, async () => { await act().catch(() => {}); });
      await this.quiet(from, 500);
      const inter = await this.interactions(from);
      const d = Math.max(0, ...inter.map((i) => i.d));
      durations.push(d);
      settles.push(s.ms);
      per[`${name.replace(/ /g, "_")}_ms`] = s.ms;
      per[`${name.replace(/ /g, "_")}_inp_ms`] = d;
    }
    return { inp_worst_ms: Math.max(...durations), inp_median_ms: median(durations), settle_median_ms: median(settles), settle_worst_ms: Math.max(...settles), ...per } as Metrics;
  }

  private sidebarItem(name: string) {
    // CSS and text locators only: role and name matching makes Playwright compute accessible names across the whole DOM, which would land in the trace.
    const scope = PROFILES.mobile ? this.page.locator("[role=dialog]") : this.page.locator("aside").first();
    return scope.locator("nav button, button").filter({ hasText: new RegExp(`^${name}\\s*\\d*$`, "i") }).first();
  }
  private async openMobileMenuFor(_: string) {
    // The mobile sidebar is a sheet: opened here (not measured), and it closes itself when a view or tag is picked.
    await this.page.locator('[aria-label="Toggle sidebar"]').first().tap();
    await this.page.locator('[role=dialog] nav[aria-label=Library]').waitFor();
    await Bun.sleep(500);
  }

  async sidebar() {
    this.flow = "sidebar";
    await this.resetList();
    if (PROFILES.mobile) {
      const open = await this.timed(async () => {
        await this.page.evaluate(() => (window as any).__p.startFrames());
        const s = await this.settle(`(() => { const n = document.querySelector('[role=dialog][data-state=open] nav[aria-label=Library]')?.textContent ?? ''; return n.includes('All links${this.env.counts.all}Untagged${this.env.counts.untagged}Needs attention${this.env.counts.attention}'); })()`, () => this.page.locator('[aria-label="Toggle sidebar"]').first().tap());
        return s.ms;
      });
      await Bun.sleep(350);
      const openFrames = (await this.page.evaluate(() => (window as any).__p.stopFrames())) as number[];
      await Bun.sleep(600);
      const close = await this.timed(async () => {
        await this.page.evaluate(() => (window as any).__p.startFrames());
        const s = await this.settle(`!document.querySelector('[role=dialog]')`, async () => { await this.page.touchscreen.tap(370, 420); });
        return s.ms;
      });
      await Bun.sleep(350);
      const closeFrames = (await this.page.evaluate(() => (window as any).__p.stopFrames())) as number[];
      return { open_ms: open.value, open_inp_ms: open.inp, open_blocking_ms: open.tbt, open_frame_max_ms: Math.max(0, ...openFrames), open_frames_over_33ms: openFrames.filter((f) => f > 33.4).length, close_ms: close.value, close_inp_ms: close.inp, close_frame_max_ms: Math.max(0, ...closeFrames), close_frames_over_33ms: closeFrames.filter((f) => f > 33.4).length } as Metrics;
    }
    // Desktop: the sidebar collapses to the icon rail (⌘\) with a 200 ms width transition, and expands again.
    const toggle = async () => {
      await this.page.evaluate(() => (window as any).__p.startFrames());
      const before = await this.page.evaluate(() => (document.querySelector("aside") as HTMLElement).getBoundingClientRect().width);
      const s = await this.settle(`(() => { const a = document.querySelector('aside'); return Math.abs(a.getBoundingClientRect().width - ${before}) > 20; })()`, () => this.page.keyboard.press("Control+\\"));
      await Bun.sleep(350);
      const frames = (await this.page.evaluate(() => (window as any).__p.stopFrames())) as number[];
      return { ms: s.ms, frames };
    };
    const from = await this.now();
    const a = await toggle();
    await Bun.sleep(500);
    const b = await toggle();
    const inter = await this.interactions(from);
    const bt = await this.blocking(from);
    return { collapse_ms: a.ms, expand_ms: b.ms, collapse_frame_max_ms: Math.max(0, ...a.frames), expand_frame_max_ms: Math.max(0, ...b.frames), frames_over_33ms: a.frames.concat(b.frames).filter((f) => f > 33.4).length, inp_worst_ms: Math.max(0, ...inter.map((i) => i.d)), tbt_ms: bt.tbt, longest_task_ms: bt.longest } as Metrics;
  }

  private async timed(fn: () => Promise<number>) {
    const from = await this.now();
    const value = await fn();
    await this.quiet(from, 400);
    const inter = await this.interactions(from);
    const bt = await this.blocking(from);
    return { value, inp: Math.max(0, ...inter.map((i) => i.d)), tbt: bt.tbt };
  }

  private inspectorSignature = `(() => { const root = document.querySelector('main ~ aside') ?? document.querySelector('[role=dialog][data-state=open]'); if (!root) return ''; const h = [...root.querySelectorAll('h1,h2,h3,h4')]; return h.length >= 5 ? h.map((x) => x.textContent).join('|') : ''; })()`;
  async inspector() {
    this.flow = "inspector";
    const ids = manifest.contentLinkIds;
    const sig = this.inspectorSignature;
    const openOne = async (id: string, previous: string) => {
      // On a phone the inspector is a full-width sheet over the list: switching links means closing it first.
      if (PROFILES.mobile && (await this.page.locator("[role=dialog]").count())) {
        await this.page.keyboard.press("Escape");
        await this.page.waitForFunction(() => !document.querySelector("[role=dialog]"));
        await Bun.sleep(400);
      }
      const row = this.page.locator(`[data-pick-id="${id}"]`);
      await this.mountRow(`[data-pick-id="${id}"]`);
      await row.scrollIntoViewIfNeeded();
      await Bun.sleep(500);
      const w = (await row.boundingBox())!.width;
      const from = await this.now();
      const s = await this.settle(`(() => { const s = ${sig}; return s !== '' && s !== ${JSON.stringify(previous)}; })()`, async () => {
        if (PROFILES.mobile) await row.tap({ position: { x: Math.min(260, w * 0.5), y: 22 } });
        else await row.click({ position: { x: 300, y: 16 } });
      });
      await this.quiet(from, 500);
      const inter = await this.interactions(from);
      const bt = await this.blocking(from);
      const signature = await this.page.evaluate(`(${sig})`) as string;
      return { ms: s.ms, inp: Math.max(0, ...inter.map((i) => i.d)), tbt: bt.tbt, longest: bt.longest, signature };
    };
    const first = await openOne(ids[0]!, "");
    const switches: Awaited<ReturnType<typeof openOne>>[] = [];
    let prev = first.signature;
    for (const id of ids.slice(1, 6)) {
      const s = await openOne(id, prev);
      switches.push(s);
      prev = s.signature;
    }
    const closeFrom = await this.now();
    await this.settle(`!document.querySelector('main ~ aside') && !document.querySelector('[role=dialog][data-state=open]')`, async () => { await this.page.keyboard.press("Escape"); }).catch(() => {});
    await this.quiet(closeFrom, 400);
    const closeInter = await this.interactions(closeFrom);
    return {
      open_ms: first.ms, open_inp_ms: first.inp, open_tbt_ms: first.tbt, open_longest_task_ms: first.longest,
      switch_median_ms: median(switches.map((s) => s.ms)), switch_worst_ms: Math.max(...switches.map((s) => s.ms)), switch_inp_worst_ms: Math.max(...switches.map((s) => s.inp)), switch_tbt_median_ms: median(switches.map((s) => s.tbt)),
      close_inp_ms: Math.max(0, ...closeInter.map((i) => i.d)),
    } as Metrics;
  }

  async refetch() {
    this.flow = "refetch";
    await this.resetList();
    this.resetNet();
    const from = await this.now();
    // The same refetch the 1.8 s poll and every window refocus run: the cache is stale, TanStack Query fetches the library again.
    await this.page.evaluate(() => { Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true }); document.dispatchEvent(new Event("visibilitychange", { bubbles: true })); Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true }); document.dispatchEvent(new Event("visibilitychange", { bubbles: true })); });
    await this.page.waitForFunction(() => true);
    for (let i = 0; i < 100 && this.net.libraryRequests === 0; i++) await Bun.sleep(100);
    if (!this.net.libraryRequests) throw new Error("no refetch finished in 10 s");
    // A scrolled list refetches its pages one after another: wait until none has been open for half a second.
    for (let i = 0, calm = 0; calm < 5; i++) {
      if (i > 300) throw new Error("the refetch did not end in 30 s");
      await Bun.sleep(100);
      calm = this.libOpen.size ? 0 : calm + 1;
    }
    const tasks = await this.quiet(from, 1000);
    const bt = await this.blocking(from);
    return { library_requests: this.net.libraryRequests, library_transfer_kb: this.net.libraryEncoded / 1024, library_decoded_kb: this.net.libraryDecoded / 1024, library_ms: this.net.libraryMs, long_tasks: tasks.length, tbt_ms: bt.tbt, busy_ms: bt.busy, longest_task_ms: bt.longest } as Metrics;
  }

  private dismissed = 0;
  async mutation() {
    this.flow = "mutation";
    await this.page.evaluate(() => (document.querySelector("[role=list]")!.parentElement as HTMLElement).scrollTo(0, 0));
    // A Needs attention link: Dismiss is a POST that answers with the whole library.
    const attention = this.page.locator("[data-pick-id]", { has: this.page.locator("button", { hasText: /^Dismiss$/ }) });
    const row = attention.first();
    await this.mountRow(`[data-pick-id]:has(button)`, `[...document.querySelectorAll('[data-pick-id]')].some((r) => [...r.querySelectorAll('button')].some((b) => b.textContent?.trim() === 'Dismiss'))`);
    await row.scrollIntoViewIfNeeded();
    await Bun.sleep(400);
    this.resetNet();
    const expected = this.env.counts.attention - 1 - this.dismissed;
    const from = await this.now();
    const dismissButtons = `[...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Dismiss').length`;
    const before = (await this.page.evaluate(dismissButtons)) as number;
    // Desktop shows the counts in the sidebar; on a phone they sit in a closed sheet, so the row's own Dismiss button leaving is the signal.
    const s = await this.settle(PROFILES.mobile ? `${dismissButtons} < ${before}` : `document.querySelector('nav[aria-label=Library]')?.textContent?.includes('Needs attention${expected}')`, async () => {
      if (PROFILES.mobile) await row.locator("button", { hasText: /^Dismiss$/ }).tap();
      else await row.locator("button", { hasText: /^Dismiss$/ }).click();
    });
    this.dismissed++;
    this.env.counts = { ...this.env.counts, attention: this.env.counts.attention };
    await this.quiet(from, 800);
    const inter = await this.interactions(from);
    const bt = await this.blocking(from);
    return { click_to_counts_ms: s.ms, inp_ms: Math.max(0, ...inter.map((i) => i.d)), response_transfer_kb: this.net.libraryEncoded / 1024, response_decoded_kb: this.net.libraryDecoded / 1024, tbt_ms: bt.tbt, longest_task_ms: bt.longest } as Metrics;
  }

  async other() {
    // One pass through the screens FAC-603 lists, for the console only: Browser view, Activity, Settings.
    this.flow = "browser-view";
    const sidebar = PROFILES.mobile ? async () => { await this.page.getByRole("button", { name: "Toggle sidebar" }).first().tap(); await this.page.getByRole("dialog").waitFor(); return this.page.getByRole("dialog"); } : async () => this.page.locator("aside").first();
    let scope = await sidebar();
    await scope.getByRole("button", { name: /^Browser/ }).first().click();
    await Bun.sleep(1500);
    this.flow = "activity";
    scope = await sidebar();
    await scope.getByRole("button", { name: /^Activity/ }).first().click();
    await Bun.sleep(1500);
    await this.page.keyboard.press("Escape");
    this.flow = "settings";
    scope = await sidebar();
    await scope.getByRole("button", { name: /linklog\.test/ }).first().click();
    await this.page.getByRole("menuitem", { name: "Settings" }).click();
    await Bun.sleep(2000);
  }

  async trace(path: string, name: string, fn: () => Promise<unknown>) {
    await this.env.browser.startTracing(this.page, { screenshots: false, categories: ["-*", "devtools.timeline", "disabled-by-default-devtools.timeline", "disabled-by-default-devtools.timeline.frame", "v8.execute", "blink.user_timing", "loading", "latencyInfo", "disabled-by-default-v8.cpu_profiler"] });
    try { await fn(); } finally {
      const buffer = await this.env.browser.stopTracing();
      writeFileSync(join(path, `${name}.json.gz`), gzipSync(buffer, { level: 9 }));
    }
  }
  async close() { await this.context.close(); }
}

async function main() {
  const proxy = startProxy(session.ui);
  const counts = await expectedCounts();
  // The bundle's source map, so analyze-trace.ts can name the src/ line behind a minified frame.
  const chunk = (await (await fetch(session.ui)).text()).match(/src="[./]*(\/?chunk-[^"]+\.js)"/)?.[1];
  if (chunk) writeFileSync(join(outDir, "app.js.map"), await (await fetch(`${session.ui}/${chunk.replace(/^\//, "")}.map`)).text());
  const browser = await chromium.launch({ args: ["--disable-features=Translate", "--enable-precise-memory-info"] });
  const browserVersion = browser.version();
  const env: Env = { browser, origin: proxy.origin, counts };
  const results: Record<string, Metrics[]> = {};
  const host: { run: number; flow: string; ok: boolean; at: string; idle_pct: number; waited_ms: number; load1: number }[] = [];
  let run = 1;
  /** Runs one flow on a calm machine and records its metrics with how idle the CPU was meanwhile. */
  const record = async (flow: string, measure: () => Promise<Metrics>) => {
    const waited_ms = await waitIdle();
    const from = cpuTimes(), at = new Date().toISOString();
    let ok = false;
    try {
      const m = await measure();
      (results[flow] ??= []).push(m);
      ok = true;
    } finally { host.push({ run, flow, ok, at, idle_pct: r1(idleSince(from)), waited_ms, load1: r1(loadavg()[0]!) }); }
  };
  console.log(`profile=${PROFILE} runs=${RUNS} flows=${FLOWS.join(",")} out=${outDir}`);
  try {
    for (; run <= RUNS; run++) {
      const r = new Run({ ...env, counts: await expectedCounts() });
      await r.open();
      if (FLOWS.includes("load")) await record("load-cold", () => r.load("cold"));
      else { await r.page.goto(proxy.origin); await r.page.waitForSelector("[data-pick-id]"); await Bun.sleep(3000); }
      if (FLOWS.includes("load")) await record("load-warm", () => r.load("warm"));
      for (const flow of ["scroll", "search", "filters", "sidebar", "inspector", "refetch", "mutation"] as const) {
        if (!FLOWS.includes(flow)) continue;
        await r.page.keyboard.press("Escape");
        await r.page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        try { await record(flow, () => r[flow]()); } catch (e) { console.error(`run ${run} ${flow} failed: ${(e as Error).message.split("\n")[0]}`); await r.page.screenshot({ path: join(outDir, `failed-${PROFILE}-${flow}-${run}.png`) }).catch(() => {}); }
        await Bun.sleep(500);
      }
      if (run === 1) await r.other().catch((e) => console.error("other screens:", e.message));
      await r.close();
      console.log(`run ${run} done`);
    }
    if (TRACES) {
      const traceDir = join(outDir, "traces");
      mkdirSync(traceDir, { recursive: true });
      for (const flow of FLOWS) {
        const r = new Run({ ...env, counts: await expectedCounts() });
        await r.open();
        if (flow === "load") await r.trace(traceDir, `${PROFILE}-load-cold`, async () => { await r.load("cold"); });
        else {
          await r.page.goto(proxy.origin);
          await r.page.waitForSelector("[data-pick-id]");
          await Bun.sleep(3000);
          await r.trace(traceDir, `${PROFILE}-${flow}`, async () => { await (r as any)[flow](); });
        }
        await r.close();
        console.log(`trace ${flow} saved`);
      }
    }
  } finally {
    await browser.close();
    proxy.stop();
  }
  const summary = Object.fromEntries(Object.entries(results).map(([flow, runs]) => [flow, Object.fromEntries(Object.keys(runs[0]!).map((k) => [k, r1(median(runs.flatMap((m) => m[k] ?? [])))]))]));
  writeFileSync(join(outDir, `${PROFILE}.json`), JSON.stringify({ profile: PROFILE, settings: PROFILES, returningUser: RETURNING_USER, runs: RUNS, waitIdle: WAIT_IDLE, browser: `Chromium ${browserVersion}, headless`, host, expected: counts, runsData: results, median: summary, console: [...consoleLog.values()], failedRequests: [...failedRequests.keys()] }, null, 2));
  console.log(JSON.stringify(summary, null, 1));
  console.log(`console entries: ${consoleLog.size}; failed requests: ${failedRequests.size}\nwrote ${join(outDir, `${PROFILE}.json`)}`);
}

await main();
