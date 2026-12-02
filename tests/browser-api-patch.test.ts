// FAC-600 slice 1: a write from Browser asks for the patch reply, like every other write, and the client merges it.
import { afterEach, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { call, catalogQuery } from "../src/browser/api";
import { api } from "../src/api";
import { countsKey, emptyLibrary, libraryKey, patchLibrary } from "../src/library";
import { listed, seedList } from "./support/list-cache";
import type { Library, LibraryPatch, Link } from "../src/types";

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

const link = (id: string, over: Partial<Link> = {}): Link =>
  ({ id, title: id, tags: [], evaluations: [], lens_results: [], created_at: "2026-01-01", last_saved_at: null, attention_kind: null, processing: false, ...over }) as unknown as Link;

/** The request headers of every fetch made while `run` goes, with `reply` as the answer. */
async function sent(run: () => Promise<unknown>, reply: unknown) {
  const seen: { method: string; headers: Headers }[] = [];
  globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ method: String(init?.method), headers: new Headers(init?.headers) });
    return Response.json(reply);
  }) as typeof fetch;
  await run();
  return seen;
}

test("a Browser write sends x-linklog-patch: 1, as the web app's writes do", async () => {
  for (const method of ["POST", "PATCH", "PUT", "DELETE"] as const) {
    const [request] = await sent(() => call("/browser/save", method, { urls: ["https://example.com"] }), {});
    expect(request!.method).toBe(method);
    expect(request!.headers.get("x-linklog-patch")).toBe("1");
  }
});

test("a Browser read does not send it", async () => {
  const [read] = await sent(() => queryClient.fetchQuery(catalogQuery), {});
  expect(read!.method).toBe("GET");
  expect(read!.headers.get("x-linklog-patch")).toBeNull();
});

test("both transports ask the same way", async () => {
  const [web] = await sent(() => api("/links/l1/dismiss", "POST"), {});
  const [browser] = await sent(() => call("/links/l1/dismiss", "POST"), {});
  expect(browser!.headers.get("x-linklog-patch")).toBe(web!.headers.get("x-linklog-patch"));
});

test("the patch a Browser save answers with lands in the list and refreshes the counts", async () => {
  const client = new QueryClient();
  const old = link("old");
  client.setQueryData(libraryKey, emptyLibrary satisfies Library);
  seedList(client, [old]);
  client.setQueryData(countsKey, { all: 1 });
  const reply = { links: [link("saved", { created_at: "2026-02-01" })], removed: [], batches: [], results: [{ url: "https://example.com", status: "saved" }] };
  const { data } = await (async () => {
    globalThis.fetch = (async (..._args: unknown[]) => Response.json(reply)) as unknown as typeof fetch;
    return call<typeof reply>("/browser/save", "POST", { urls: ["https://example.com"] });
  })();
  const { results: _results, ...patch } = data;
  patchLibrary(client, patch as unknown as LibraryPatch);
  expect(listed(client).map((l) => l.id)).toEqual(["saved", "old"]);
  expect(client.getQueryState(countsKey)!.isInvalidated).toBe(true);
});
