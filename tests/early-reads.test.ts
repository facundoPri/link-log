// The first page and the library are read at page load, alongside the session check (FAC-599): the first query that
// asks for one takes its answer once; a failed one (signed out) is read again the usual way.
import { afterEach, expect, test } from "bun:test";
import { apiRead, forgetEarlyReads, startEarlyReads } from "../src/api";
import { firstReads } from "../src/linkList";

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

const signal = () => new AbortController().signal;

test("a read started at page load answers the first query for its path, once", async () => {
  const asked: string[] = [];
  let n = 0;
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    return Response.json({ n: ++n });
  }) as typeof fetch;
  startEarlyReads(["/links?limit=50"]);
  expect(asked).toEqual(["/api/links?limit=50"]);
  expect(await apiRead<{ n: number }>("/links?limit=50", signal())).toEqual({ n: 1 });
  expect(await apiRead<{ n: number }>("/links?limit=50", signal())).toEqual({ n: 2 });
  expect(asked).toEqual(["/api/links?limit=50", "/api/links?limit=50"]);
});

test("an early read that failed is read again", async () => {
  const asked: string[] = [];
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    return asked.length === 1 ? Response.json({ error: "Unauthorized" }, { status: 401 }) : Response.json({ ok: true });
  }) as typeof fetch;
  startEarlyReads(["/library?links=0"]);
  expect(await apiRead<{ ok: boolean }>("/library?links=0", signal())).toEqual({ ok: true });
  expect(asked).toHaveLength(2);
});

test("the early reads are the paths the first view asks for", () => {
  expect(firstReads()).toEqual(["/links?limit=50", "/library?links=0"]);
});

test("reads started before a sign-in screen are forgotten: the next user reads their own", async () => {
  let n = 0;
  globalThis.fetch = (async (_url: string) => Response.json({ n: ++n })) as typeof fetch;
  startEarlyReads(["/links?limit=50"]);
  forgetEarlyReads();
  expect(await apiRead<{ n: number }>("/links?limit=50", signal())).toEqual({ n: 2 });
});

test("a query cancelled while its early read was on the way leaves the answer to the next read", async () => {
  let n = 0;
  globalThis.fetch = (async (_url: string) => Response.json({ n: ++n })) as typeof fetch;
  startEarlyReads(["/links?limit=50"]);
  const first = new AbortController();
  const cancelled = apiRead("/links?limit=50", first.signal);
  first.abort();
  await expect(cancelled).rejects.toThrow();
  expect(await apiRead<{ n: number }>("/links?limit=50", signal())).toEqual({ n: 1 });
});
