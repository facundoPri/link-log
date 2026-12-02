// FAC-599 infinite scroll, PR B: the page no longer holds every link, so the Browser view's saved badges and the link
// panels' related links ask the server which URLs are saved (`POST /api/links/lookup`, 60 a minute per user). The
// client waits for a burst of new URLs to settle (300 ms) and asks only for URLs it has not looked up yet, so tabs
// opening, closing and navigating stay far under the limit.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { LOOKUP_DEBOUNCE_MS, SavedLinks } from "../src/browser/saved";
import { IDS_PER_READ, readRows } from "../src/linkRows";
import { pendingStates, actionStates, BULK_ACTIONS } from "../src/bulkActions";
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
