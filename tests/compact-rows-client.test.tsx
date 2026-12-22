// FAC-600 slice 3, the web app's side: it holds compact rows (a tag is `[id, origin, p]` on the wire and the tag
// itself in the cache), asks for them with `x-linklog-rows`, and the link panel reads its own details, kept per link
// and read again when a patch names the link.
import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { countsKey, emptyLibrary, hydrateLibrary, hydrateLink, libraryKey, linkDetailsKey, mergePatch, patchLibrary } from "../src/library";
import { LinkRow, type RowActions } from "../src/components/LinkRow";
import { DetailsError, DetailsSkeleton, Inspector } from "../src/components/Inspector";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { Lens, Library, Link, LinkDetails, Tag, WireLibrary, WireLink } from "../src/types";
import { listed, seedList } from "./support/list-cache";

const tag = (id: string, name = id, version = 1): Tag => ({ id, name, description: `about ${name}`, threshold: 0.8, version });
const wireLink = (id: string, over: Partial<WireLink> = {}): WireLink =>
  ({ id, title: `Title ${id}`, description: "", url: `https://${id}.example/`, original_url: `https://${id}.example/`, domain: `${id}.example`, image: null, favicon: null, status: "ready", created_at: "2026-01-01", last_saved_at: null, attention_kind: null, processing: false, previewing: false, content_key: null, content_version: 1, content_source: null, content_state: "missing", tags: [], lens_results: [], ...over }) as unknown as WireLink;
const wireLibrary = (over: Partial<WireLibrary> = {}): WireLibrary => ({ ...emptyLibrary, links: [], ...over });
const details = (over: Partial<LinkDetails> = {}): LinkDetails => ({ evaluations: [], lens_results: [], media: [], hidden_related_urls: [], content_details: null, original_metadata: null, metadata_error: null, content_updated_at: null, ...over });

describe("a row's tags", () => {
  test("[id, origin, p] becomes the tag with the link's origin and confidence", () => {
    const row = hydrateLink(wireLink("a", { tags: [["t1", "auto", 0.91], ["t2", "manual", null]] }), new Map([tag("t1", "reading"), tag("t2", "ai")].map((t) => [t.id, t])));
    expect(row.tags).toEqual([
      { ...tag("t1", "reading"), origin: "auto", probability: 0.91 },
      { ...tag("t2", "ai"), origin: "manual", probability: null },
    ]);
  });

  test("a tag the list does not have is left out", () => {
    const row = hydrateLink(wireLink("a", { tags: [["gone", "manual", null], ["t1", "manual", null]] }), new Map([[ "t1", tag("t1")]]));
    expect(row.tags.map((t) => t.id)).toEqual(["t1"]);
  });

  test("the whole library is hydrated against its own tag list, and a row keeps the rest of its fields", () => {
    const library = hydrateLibrary(wireLibrary({ tags: [tag("t1")], links: [wireLink("a", { tags: [["t1", "manual", null]], lens_results: [{ lens_id: "l1", answer: { type: "noul", noul: 0.9 } }] })] }));
    expect(library.links[0]!.tags[0]).toMatchObject({ id: "t1", name: "t1", origin: "manual" });
    expect(library.links[0]!.lens_results).toEqual([{ lens_id: "l1", answer: { type: "noul", noul: 0.9 } }]);
    expect(library.links[0]!.title).toBe("Title a");
  });
});

describe("merging a patch of compact rows", () => {
  /** A client holding this library, its rows the loaded list of All links. */
  const holding = (wire: WireLibrary) => {
    const client = new QueryClient();
    const { links, ...library } = hydrateLibrary(wire);
    client.setQueryData<Library>(libraryKey, library);
    seedList(client, links);
    return client;
  };

  test("its rows are hydrated against the tag list, the patch's own when it carries one", () => {
    const client = holding(wireLibrary({ tags: [tag("t1")] }));
    patchLibrary(client, { links: [wireLink("a", { tags: [["t1", "manual", null], ["t2", "auto", 0.5]] })], removed: [], tags: [tag("t1"), tag("t2", "new")] });
    expect(listed(client)[0]!.tags.map((t) => [t.name, t.probability])).toEqual([["t1", null], ["new", 0.5]]);
  });

  test("a rename keeps each link's origin and confidence", () => {
    const client = holding(wireLibrary({ tags: [tag("t1", "old")], links: [wireLink("a", { tags: [["t1", "auto", 0.9]] })] }));
    patchLibrary(client, { links: [], removed: [], tags: [tag("t1", "renamed", 2)] });
    expect(listed(client)[0]!.tags[0]).toMatchObject({ name: "renamed", version: 2, origin: "auto", probability: 0.9 });
  });

  test("rows the patch does not name keep their identity", () => {
    const client = holding(wireLibrary({ tags: [tag("t1")], links: [wireLink("a", { tags: [["t1", "manual", null]] }), wireLink("b")] }));
    const a = listed(client)[0]!;
    patchLibrary(client, { links: [wireLink("b", { title: "Changed" })], removed: [] });
    expect(listed(client).find((l) => l.id === "a")).toBe(a);
    expect(listed(client).find((l) => l.id === "b")!.title).toBe("Changed");
  });
});

describe("the link panel's details in the cache", () => {
  const seeded = () => {
    const client = new QueryClient();
    const { links, ...library } = hydrateLibrary(wireLibrary({ tags: [tag("t1")], links: [wireLink("a"), wireLink("b"), wireLink("c")] }));
    client.setQueryData<Library>(libraryKey, library);
    seedList(client, links);
    client.setQueryData(countsKey, { all: 3 });
    for (const id of ["a", "b", "c"]) client.setQueryData(linkDetailsKey(id), details());
    return client;
  };

  test("a patch that names a link reads its details again, and leaves the others alone", () => {
    const client = seeded();
    patchLibrary(client, { links: [wireLink("a")], removed: [] });
    expect(client.getQueryState(linkDetailsKey("a"))!.isInvalidated).toBe(true);
    expect(client.getQueryState(linkDetailsKey("b"))!.isInvalidated).toBe(false);
  });

  test("a deleted link's details leave the cache", () => {
    const client = seeded();
    patchLibrary(client, { links: [], removed: ["c"] });
    expect(client.getQueryData(linkDetailsKey("c"))).toBeUndefined();
    expect(client.getQueryData(linkDetailsKey("b"))).toBeDefined();
  });

  test("a patch that carries a tag the cache does not list reads the library again", () => {
    const client = seeded();
    patchLibrary(client, { links: [wireLink("a", { tags: [["created-elsewhere", "manual", null]] })], removed: [] });
    expect(client.getQueryState(libraryKey)!.fetchStatus).toBe("fetching");
  });

  test("a patch of known tags does not", () => {
    const client = seeded();
    patchLibrary(client, { links: [wireLink("a", { tags: [["t1", "manual", null]] })], removed: [] });
    expect(client.getQueryState(libraryKey)!.fetchStatus).toBe("idle");
  });
});

describe("every request asks for compact rows", () => {
  const realFetch = globalThis.fetch;
  const seen: Record<string, string>[] = [];
  beforeEach(() => {
    seen.length = 0;
    globalThis.fetch = mock(async (_url: unknown, init?: RequestInit) => {
      seen.push(init?.headers as Record<string, string>);
      return Response.json({ links: [], removed: [] });
    }) as unknown as typeof fetch;
  });
  afterEach(() => void (globalThis.fetch = realFetch));

  test("a read and a write send x-linklog-rows: compact, and only the write sends the patch header", async () => {
    const { api, apiRead } = await import("../src/api");
    await apiRead("/library", new AbortController().signal);
    await api("/links/a/dismiss", "POST");
    expect(seen[0]).toMatchObject({ "x-linklog-rows": "compact" });
    expect(seen[0]).not.toHaveProperty("x-linklog-patch");
    expect(seen[1]).toMatchObject({ "x-linklog-rows": "compact", "x-linklog-patch": "1" });
  });
});

describe("what a row shows", () => {
  const lens: Lens = { id: "l1", name: "Worth it", type: "noul", scope: "library", question: "?", options: [], levels: [], criteria: { yes: "", no: "" }, threshold: 0.8, version: 1, created_at: "2026-01-01" };
  const noop = () => {};
  const actions: RowActions = { onActivate: noop, onPicked: noop, onToggleTagFilter: noop, onDomainFilter: noop, onEditTags: noop, onExtract: noop, onRetry: noop, onDismiss: noop, onUsePreview: noop, onDelete: noop, onCopyUrl: noop };
  const render = (link: Link, activeLens: Lens | null) =>
    renderToStaticMarkup(
      <TooltipProvider>
        <LinkRow link={link} lens={activeLens} active={false} picked={false} actions={actions} />
      </TooltipProvider>,
    );

  test("the tags and the lens verdict come from the compact row", () => {
    const library = hydrateLibrary(wireLibrary({ tags: [tag("t1", "reading")], links: [wireLink("a", { tags: [["t1", "auto", 0.91]], lens_results: [{ lens_id: "l1", answer: { type: "noul", noul: 0.9 } }] })] }));
    const html = render(library.links[0]!, lens);
    expect(html).toContain("reading");
    expect(html).toContain("Yes");
    expect(html).toContain("90%");
  });

  test("a link with no result for the lens shows no verdict", () => {
    const library = hydrateLibrary(wireLibrary({ links: [wireLink("a")] }));
    expect(render(library.links[0]!, lens)).not.toContain("Yes");
  });
});

describe("the link panel", () => {
  // The panel reads its content mode from localStorage when it mounts.
  beforeAll(() => void ((globalThis as { localStorage?: unknown }).localStorage ??= { getItem: () => null, setItem: () => {} }));
  const noop = () => {};
  const lens: Lens = { id: "l1", name: "Worth it", type: "noul", scope: "library", question: "?", options: [], levels: [], criteria: { yes: "", no: "" }, threshold: 0.8, version: 1, created_at: "2026-01-01" };
  const library = hydrateLibrary(wireLibrary({ tags: [tag("t1", "reading")], links: [wireLink("a", { content_state: "ready", tags: [["t1", "auto", 0.91]], lens_results: [{ lens_id: "l1", answer: { type: "noul", noul: 0.9 } }] })] }));
  const render = (client: QueryClient) =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <Inspector setDraft={() => {}} link={library.links[0]!} tags={library.tags} lenses={[lens]} onClose={noop} onChange={noop} onDeleted={noop} onRunLens={noop} onOpenLens={noop} onToggleTag={noop} onAutoTag={noop} onExtract={noop} onSelectTrack={noop} onRetry={noop} onRetryContent={noop} onSaveRelated={async () => {}} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

  test("opens with the row's own fields, before the details have loaded", () => {
    const html = render(new QueryClient());
    expect(html).toContain("Title a");
    expect(html).toContain("reading");
    expect(html).not.toContain("Post media");
  });

  test("then shows what the details add: a post's media", () => {
    const client = new QueryClient();
    client.setQueryData(linkDetailsKey("a"), details({
      media: [{ media_key: "m1", position: 0, kind: "image", url: "https://img.example/1.png", preview_url: "https://img.example/1.png", ocr_state: "done", ocr_text: "hi", ocr_error: null, ocr_model: null }],
    }));
    const html = render(client);
    expect(html).toContain("Post media");
    expect(html).toContain("1 media");
  });

  test("a link whose details hold no media shows none", () => {
    const client = new QueryClient();
    client.setQueryData(linkDetailsKey("a"), details());
    expect(render(client)).not.toContain("Post media");
  });
});

describe("the details loading and error states", () => {
  test("the error is one message with a Retry that is the app's link button", () => {
    const html = renderToStaticMarkup(<DetailsError onRetry={() => {}} />);
    expect(html.match(/Couldn&#x27;t load the details/g)).toHaveLength(1);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain("text-primary underline-offset-4 hover:underline");
    expect(html).toContain("focus-visible:ring-[3px]");
    expect(html).toContain("h-auto px-0 text-xs");
  });

  test("the skeleton is a status the journeys can find", () => {
    expect(renderToStaticMarkup(<DetailsSkeleton />)).toContain('aria-label="Loading details"');
  });

  test("a panel with no details yet shows no skeleton and no none-yet text before the delay", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <Inspector setDraft={() => {}} link={hydrateLibrary(wireLibrary({ links: [wireLink("a", { content_state: "ready" })] })).links[0]!} tags={[]} lenses={[]} onClose={() => {}} onChange={() => {}} onDeleted={() => {}} onRunLens={() => {}} onOpenLens={() => {}} onToggleTag={() => {}} onAutoTag={() => {}} onExtract={() => {}} onSelectTrack={() => {}} onRetry={() => {}} onRetryContent={() => {}} onSaveRelated={async () => {}} />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    expect(html).not.toContain("Loading details");
    expect(html).not.toContain("Not auto-tagged yet");
    expect(html).not.toContain("No lenses applied yet");
  });
});
