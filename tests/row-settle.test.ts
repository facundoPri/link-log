import { afterEach, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { batchJobsOptions } from "../src/entities";
import { countsKey, libraryKey } from "../src/library";
import type { Link } from "../src/types";
import { listed, seedList } from "./support/list-cache";

// A row shows "In progress…" from its batch's jobs and its tags and verdicts from the library, two polls on their
// own clocks. When a job finishes, the list must already hold its result before the job leaves "In progress…",
// or the row shows neither for up to a poll. The result is read for just the links whose jobs finished
// (`GET /api/links?ids=`), not the whole library, and the counts are read again only then.

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

function server(jobStatus: () => string, libraryDown = () => false, processing = true) {
  const log: string[] = [];
  let tagged = false;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    if (path === "/api/batches/b1") {
      const status = jobStatus();
      // The job and its result settle in one transaction.
      if (status === "done") tagged = true;
      log.push(`jobs:${status}`);
      return Response.json({ jobs: [{ id: "j1", link_id: "l1", status, step: status }] });
    }
    if (path === "/api/library") {
      log.push("library");
      return Response.json({ batches: [], lenses: [], tags: [{ id: "t1", name: "topic", description: "", threshold: 0.8, version: 1 }] });
    }
    if (path === "/api/counts") {
      log.push("counts");
      return Response.json({ all: 1 });
    }
    if (path === "/api/links?ids=l1") {
      if (libraryDown()) {
        log.push("links:error");
        return Response.json({ error: "Unavailable" }, { status: 503 });
      }
      log.push(`links:${tagged ? "tagged" : "untagged"}`);
      return Response.json({ links: [{ id: "l1", tags: tagged ? [["t1", "auto", 0.9]] : [], processing: false }], removed: [] });
    }
    throw new Error(`unexpected ${path}`);
  }) as typeof fetch;
  return log;
}

async function primed(status: () => string, libraryDown?: () => boolean, processing = true) {
  const log = server(status, libraryDown, processing);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // The library and counts queries as the app registers them, so a refetch knows how to load them.
  await client.fetchQuery({ queryKey: libraryKey, queryFn: async () => (await fetch("/api/library")).json() });
  await client.fetchQuery({ queryKey: countsKey, queryFn: async () => (await fetch("/api/counts")).json() });
  seedList(client, [{ id: "l1", tags: [], lens_results: [], created_at: "2026-01-01", processing } as unknown as Link]);
  await client.fetchQuery({ ...batchJobsOptions("b1"), staleTime: 0 });
  return { client, log };
}

const fetched = (log: string[]) => log.slice(2);

test("a job seen finishing is published only after the list holds its result", async () => {
  let status = "running";
  const { client, log } = await primed(() => status);
  status = "done";
  await client.fetchQuery({ ...batchJobsOptions("b1"), staleTime: 0 });
  expect(fetched(log)).toEqual(["jobs:running", "jobs:done", "links:tagged"]);
  expect(listed(client)[0]!.tags.map((t) => t.name)).toEqual(["topic"]);
});

test("the counts are read again when a job settles, not on a poll that found nothing", async () => {
  let status = "running";
  const { client } = await primed(() => status);
  await client.fetchQuery({ ...batchJobsOptions("b1"), staleTime: 0 });
  expect(client.getQueryState(countsKey)!.isInvalidated).toBe(false);
  status = "done";
  await client.fetchQuery({ ...batchJobsOptions("b1"), staleTime: 0 });
  expect(client.getQueryState(countsKey)!.isInvalidated).toBe(true);
});

test("the result is read for the settled links only, never the whole library", async () => {
  let status = "running";
  const { client, log } = await primed(() => status);
  status = "done";
  await client.fetchQuery({ ...batchJobsOptions("b1"), staleTime: 0 });
  expect(log.filter((l) => l === "library")).toHaveLength(1);
});

test("a poll where no job finished reads neither the library nor the counts", async () => {
  const { client, log } = await primed(() => "running");
  await client.fetchQuery({ ...batchJobsOptions("b1"), staleTime: 0 });
  expect(fetched(log)).toEqual(["jobs:running", "jobs:running"]);
});

test("the first load of a batch that already finished reads no link when none of its links is still processing", async () => {
  const { client, log } = await primed(() => "done", undefined, false);
  expect(fetched(log)).toEqual(["jobs:done"]);
  expect(client.getQueryState(countsKey)!.isInvalidated).toBe(false);
});

test("the first load of a batch that finished while its link still reads processing reads that link", async () => {
  let status = "running";
  const { client, log } = await primed(() => status);
  client.removeQueries({ queryKey: ["batch", "b1"] });
  status = "done";
  await client.fetchQuery({ ...batchJobsOptions("b1"), staleTime: 0 });
  expect(fetched(log)).toEqual(["jobs:running", "jobs:done", "links:tagged"]);
});

test("when the links can't be loaded, the job stays in progress until a poll can load its result", async () => {
  let status = "running", down = false;
  const { client, log } = await primed(() => status, () => down);
  status = "done";
  down = true;
  const held = await client.fetchQuery({ ...batchJobsOptions("b1"), staleTime: 0 });
  expect(held.map((j) => j.status)).toEqual(["running"]);
  down = false;
  const settled = await client.fetchQuery({ ...batchJobsOptions("b1"), staleTime: 0 });
  expect(settled.map((j) => j.status)).toEqual(["done"]);
  expect(fetched(log)).toEqual(["jobs:running", "jobs:done", "links:error", "jobs:done", "links:tagged"]);
});

test("a first load that can't read its links fails, so the next poll tries again", async () => {
  let status = "running", down = false;
  const { client } = await primed(() => status, () => down);
  client.removeQueries({ queryKey: ["batch", "b1"] });
  status = "done";
  down = true;
  await expect(client.fetchQuery({ ...batchJobsOptions("b1"), staleTime: 0 })).rejects.toThrow("Unavailable");
});
