// FAC-599 infinite scroll, PR B: the page no longer holds every link, so the Browser view's saved badges and the link
// panels' related links ask the server which URLs are saved (`POST /api/links/lookup`, 60 a minute per user). The
// client waits for a burst of new URLs to settle (300 ms) and asks only for URLs it has not looked up yet, so tabs
// opening, closing and navigating stay far under the limit.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { holdSavedLinks, LOOKUP_DEBOUNCE_MS, SavedLinks, savedLinksFor, savedLinksOf, stopSavedLinks } from "../src/browser/saved";
import { emptyLibrary, invalidateLibrary, libraryKey } from "../src/library";
import { IDS_PER_READ, readRows } from "../src/linkRows";
import { pendingStates, actionStates, barLabelOf, BULK_ACTIONS, pendingReason } from "../src/bulkActions";
import type { Link, SavedUrl } from "../src/types";

let asked: string[][];
let store: SavedLinks;
const saved = new Map<string, string>([["https://saved.test/a", "link-a"]]);
beforeEach(() => {
  asked = [];
  store = new SavedLinks(async (urls) => {
    asked.push(urls);
    return { links: urls.flatMap((u): SavedUrl[] => (saved.has(u) ? [{ id: saved.get(u)!, url: u, original_url: u }] : [])) };
  });
});
afterEach(() => store.stop());

const settle = () => Bun.sleep(LOOKUP_DEBOUNCE_MS + 60);

test("a burst of new URLs is one lookup, after the burst settles", async () => {
  store.want(["https://saved.test/a", "https://b.test/"]);
  await Bun.sleep(100);
  store.want(["https://b.test/", "https://c.test/"]);
  await Bun.sleep(100);
  expect(asked).toEqual([]);
  await settle();
  expect(asked).toEqual([["https://saved.test/a", "https://b.test/", "https://c.test/"]]);
  expect(store.idOf("https://saved.test/a")).toBe("link-a");
  expect(store.idOf("https://b.test/")).toBeNull();
  expect(store.idOf("https://d.test/")).toBeUndefined();
});

test("only URLs it has not looked up are asked for; known ones ask nothing", async () => {
  store.want(["https://saved.test/a", "https://b.test/"]);
  await settle();
  store.want(["https://saved.test/a", "https://b.test/"]);
  await settle();
  expect(asked).toHaveLength(1);
  store.want(["https://saved.test/a", "https://b.test/", "https://new.test/"]);
  await settle();
  expect(asked).toEqual([["https://saved.test/a", "https://b.test/"], ["https://new.test/"]]);
});

test("a URL is not asked for again while its lookup is on the way", async () => {
  let release!: () => void;
  const slow = new SavedLinks(async (urls) => {
    asked.push(urls);
    await new Promise<void>((r) => (release = r));
    return { links: [] };
  });
  slow.want(["https://a.test/"]);
  await settle();
  slow.want(["https://a.test/"]);
  await settle();
  release();
  await Bun.sleep(5);
  expect(asked).toEqual([["https://a.test/"]]);
  slow.stop();
});

test("tab churn (a tab every 50 ms for 3 s, most URLs repeating) stays one lookup, far under 60 a minute", async () => {
  const open = ["https://saved.test/a", "https://b.test/"];
  for (let i = 0; i < 60; i++) {
    // Switching, closing and reopening tabs repeats URLs; every fifth change opens a new one.
    if (i % 5 === 0) open.push(`https://new.test/${i}`);
    store.want(i % 2 ? open : [...open].reverse());
    await Bun.sleep(50);
  }
  await settle();
  expect(asked).toHaveLength(1);
  expect(new Set(asked.flat()).size).toBe(asked.flat().length);
  expect(asked[0]).toHaveLength(open.length);
});

test("a write's rows keep it current: a saved link's URLs name it, a deleted one's name nothing", async () => {
  store.want(["https://b.test/"]);
  await settle();
  expect(store.idOf("https://b.test/")).toBeNull();
  store.patch([{ id: "link-b", url: "https://b.test/", original_url: "https://b.test/?ref=x" }], []);
  expect(store.idOf("https://b.test/")).toBe("link-b");
  store.patch([], ["link-b"]);
  expect(store.idOf("https://b.test/")).toBeNull();
  expect(asked).toHaveLength(1);
});

test("selected rows are read 100 at a time with at most 4 requests in flight", async () => {
  const realFetch = globalThis.fetch;
  let open = 0, most = 0;
  const sizes: number[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const ids = new URLSearchParams(String(input).split("?")[1]).get("ids")!.split(",");
    sizes.push(ids.length);
    most = Math.max(most, ++open);
    await Bun.sleep(5);
    open--;
    return Response.json({ links: ids.map((id) => ({ id, tags: [] })), removed: [] });
  }) as typeof fetch;
  try {
    const ids = Array.from({ length: 1500 }, (_, i) => `l${i}`);
    const { links } = await readRows(ids, new AbortController().signal);
    expect(links).toHaveLength(1500);
    expect(sizes).toEqual(Array(15).fill(IDS_PER_READ));
    expect(most).toBe(4);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("while selected rows load, every bulk action waits with how many are loading", () => {
  const link = { id: "a", content_key: "k", content_state: "ready", tags: [], processing: false } as unknown as Link;
  const ctx = { tags: [], jevReason: null, running: false, openReason: null, opening: false, deleting: false };
  const states = actionStates(BULK_ACTIONS, [link], ctx);
  expect(pendingStates(states, 0, false)).toBe(states);
  const waiting = pendingStates(states, 1450, false);
  expect(waiting.every((s) => s.disabled && s.reason === "Loading 1450 links…" && !s.badge)).toBe(true);
  expect(pendingStates(states, 3, true)[0]!.reason).toBe("Couldn't load 3 selected links. Select them again to retry.");
});

// Review round 1 on #112: everything the lookup starts ends, and its answers are asked again when the library is.
test("a lookup that keeps failing retries on its timer until stop(); after stop() nothing runs", async () => {
  let tries = 0;
  const failing = new SavedLinks(async () => {
    tries++;
    throw new Error("429");
  }, undefined, 5, 30);
  failing.subscribe(() => {}); // a view shows its answers
  failing.want(["https://a.test/"]);
  await Bun.sleep(80);
  expect(tries).toBeGreaterThanOrEqual(2);
  failing.stop();
  const after = tries;
  await Bun.sleep(100);
  expect(tries).toBe(after);
});

test("stop() aborts the rows read for found links, not only the lookup", async () => {
  let rowsSignal: AbortSignal | undefined;
  const found = new SavedLinks(
    async (urls) => ({ links: urls.map((u) => ({ id: "link-a", url: u, original_url: u })) }),
    (_ids, signal) => void (rowsSignal = signal),
    5,
  );
  found.want(["https://saved.test/a"]);
  await Bun.sleep(30);
  expect(rowsSignal?.aborted).toBe(false);
  found.stop();
  expect(rowsSignal?.aborted).toBe(true);
});

test("refresh() asks again for every URL looked up, in one lookup, keeping the answers until the new ones come", async () => {
  store.subscribe(() => {});
  store.want(["https://saved.test/a", "https://b.test/"]);
  await settle();
  saved.set("https://b.test/", "link-b");
  store.refresh();
  expect(store.idOf("https://saved.test/a")).toBe("link-a");
  expect(store.idOf("https://b.test/")).toBeNull();
  await settle();
  expect(asked).toHaveLength(2);
  expect(asked[1]!.sort()).toEqual(["https://b.test/", "https://saved.test/a"]);
  expect(store.idOf("https://b.test/")).toBe("link-b");
  saved.delete("https://b.test/");
});

test("the account's lookup stops with its client, and invalidating the library asks the looked-up URLs again", async () => {
  const client = new QueryClient();
  const s = savedLinksFor(client);
  let refreshed = 0;
  const realRefresh = s.refresh.bind(s);
  s.refresh = () => void (refreshed++, realRefresh());
  client.setQueryData(libraryKey, emptyLibrary);
  await invalidateLibrary(client);
  expect(refreshed).toBe(1);
  let stopped = false;
  const realStop = s.stop.bind(s);
  s.stop = () => void ((stopped = true), realStop());
  stopSavedLinks(client);
  expect(stopped).toBe(true);
  expect(savedLinksOf(client)).toBeUndefined();
});

test("React's development double mount (StrictMode: setup, cleanup, setup) keeps the store the children hold working", async () => {
  // AccountData's effect, as StrictMode runs it: no DOM renderer here, so the effect's own sequence is replayed.
  const client = new QueryClient();
  const held = savedLinksFor(client); // what the children got while rendering
  const stopped: string[] = [];
  const realStop = held.stop.bind(held);
  held.stop = () => void (stopped.push("stop"), realStop());
  const cleanup = holdSavedLinks(client);
  cleanup();
  const cleanupAgain = holdSavedLinks(client);
  await Bun.sleep(10);
  expect(stopped).toEqual([]);
  expect(savedLinksOf(client)).toBe(held);
  // A real unmount (the account's client going away) still stops it.
  cleanupAgain();
  await Bun.sleep(10);
  expect(stopped).toEqual(["stop"]);
  expect(savedLinksOf(client)).toBeUndefined();
});

// QA of #112 round 1 (R3): no lookup goes out once no view shows saved badges.
test("with no view showing its answers, a failed lookup's retry and a refresh wait for the next view instead of asking", async () => {
  let tries = 0;
  let fail = true;
  const s = new SavedLinks(async (urls) => {
    tries++;
    if (fail) throw new Error("500");
    return { links: urls.map((u) => ({ id: "x", url: u, original_url: u })) };
  }, undefined, 5, 30);
  const off = s.subscribe(() => {});
  s.want(["https://a.test/"]);
  await Bun.sleep(20);
  expect(tries).toBe(1);
  // The Browser view is left: its retry comes due with nobody to show it, and the window regains focus.
  off();
  await Bun.sleep(60);
  s.refresh();
  await Bun.sleep(30);
  expect(tries).toBe(1);
  // The view comes back: what waited is asked, once.
  fail = false;
  s.subscribe(() => {});
  await Bun.sleep(30);
  expect(tries).toBe(2);
  expect(s.idOf("https://a.test/")).toBe("x");
  s.stop();
});

// QA of #112 round 1 (the phone's Actions sheet): while selected rows load, the sheet says so, and no label counts part of them.
test("while selected rows load, the actions' surfaces say why and Delete doesn't count the loaded part", () => {
  const link = { id: "a", content_key: "k", content_state: "ready", tags: [], processing: false } as unknown as Link;
  const ctx = { tags: [], jevReason: null, running: false, openReason: null, opening: false, deleting: false };
  const states = actionStates(BULK_ACTIONS, Array.from({ length: 50 }, (_, i) => ({ ...link, id: `l${i}` })), ctx);
  const del = (xs: typeof states) => xs.find((x) => x.action.id === "delete")!;
  expect(pendingReason(states)).toBeNull();
  expect(barLabelOf(del(states))).toBe("Delete 50 links");
  const waiting = pendingStates(states, 1458, false);
  expect(pendingReason(waiting)).toBe("Loading 1458 links…");
  expect(barLabelOf(del(waiting))).toBe("Delete");
  expect(pendingReason(pendingStates(states, 3, true))).toBe("Couldn't load 3 selected links. Select them again to retry.");
});

// QA of #112 round 1 (4c): a refused lookup retries once, not for ever; asking for the URL again tries again.
test("a lookup refused twice gives up until its URLs are asked for again", async () => {
  let tries = 0;
  const s = new SavedLinks(async () => {
    tries++;
    throw new Error("500");
  }, undefined, 5, 30);
  s.subscribe(() => {});
  s.want(["https://a.test/"]);
  await Bun.sleep(150);
  expect(tries).toBe(2);
  // Asked for again (the tabs changed): it starts over, a try and one retry, then waits again.
  s.want(["https://a.test/"]);
  await Bun.sleep(150);
  expect(tries).toBe(4);
  s.stop();
});
