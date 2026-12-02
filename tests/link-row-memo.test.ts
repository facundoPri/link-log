import { describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { rowPropsEqual, type RowActions, type RowProps } from "../src/components/LinkRow";
import { keepKnown } from "../src/lib/keepKnown";
import { emptyLibrary, libraryKey, patchLibrary } from "../src/library";
import { listKey } from "../src/linkList";
import { allLinks, listed, seedList } from "./support/list-cache";
import type { Lens, Library, Link, WireLink } from "../src/types";

// A library row re-renders only when something it shows changed. The comparator below is what React.memo
// asks on every App render (a poll every 1.8 s, a filter click, a toast), for every row.

const link = (id: string, over: Partial<Link> = {}) =>
  ({ id, url: `https://example.com/${id}`, title: id, tags: [], evaluations: [], lens_results: [], ...over }) as unknown as Link;

const actions = {} as RowActions;
const props = (over: Partial<RowProps> = {}): RowProps => ({
  link: link("a"),
  job: undefined,
  lens: null,
  active: false,
  picked: false,
  actions,
  ...over,
});

describe("rowPropsEqual", () => {
  test("the same props are equal", () => {
    const p = props();
    expect(rowPropsEqual(p, { ...p })).toBe(true);
  });

  test("another row becoming active or picked doesn't touch this row: its own props are unchanged", () => {
    const p = props({ active: false, picked: false });
    expect(rowPropsEqual(p, props({ link: p.link, actions: p.actions }))).toBe(true);
  });

  test("a job rebuilt by a poll with the same kind, status and step is equal; a changed step is not", () => {
    const p = props({ job: { kind: "extract", status: "running", step: "fetch" } });
    expect(rowPropsEqual(p, { ...p, job: { kind: "extract", status: "running", step: "fetch" } })).toBe(true);
    expect(rowPropsEqual(p, { ...p, job: { kind: "extract", status: "running", step: "parse" } })).toBe(false);
    expect(rowPropsEqual(p, { ...p, job: { kind: "extract", status: "waiting", step: "fetch" } })).toBe(false);
    expect(rowPropsEqual(p, { ...p, job: { kind: "autotag", status: "running", step: "fetch" } })).toBe(false);
  });

  test("a job appearing or disappearing is a change; a missing step equals a null step", () => {
    const p = props();
    expect(rowPropsEqual(p, { ...p, job: { kind: "extract", status: "queued" } })).toBe(false);
    const q = props({ job: { kind: "extract", status: "queued" } });
    expect(rowPropsEqual(q, { ...q, job: undefined })).toBe(false);
    expect(rowPropsEqual(q, { ...q, job: { kind: "extract", status: "queued", step: null } })).toBe(true);
  });

  test("its own link, active state, picked state, lens or actions changing re-renders it", () => {
    const p = props();
    expect(rowPropsEqual(p, { ...p, link: link("a", { title: "new" }) })).toBe(false);
    expect(rowPropsEqual(p, { ...p, active: true })).toBe(false);
    expect(rowPropsEqual(p, { ...p, picked: true })).toBe(false);
    expect(rowPropsEqual(p, { ...p, lens: { id: "l1" } as Lens })).toBe(false);
    expect(rowPropsEqual(p, { ...p, actions: {} as RowActions })).toBe(false);
  });
});

describe("a write that changes one link keeps the identity of the others", () => {
  const holding = (links: Link[]) => {
    const client = new QueryClient();
    client.setQueryData<Library>(libraryKey, emptyLibrary);
    seedList(client, links);
    return client;
  };

  test("patchLibrary shares unchanged links with the list it replaces", () => {
    const one = (id: string, title: string) => link(id, { title });
    const client = holding([one("a", "A"), one("b", "B"), one("c", "C")]);
    const stored = listed(client);
    patchLibrary(client, { links: [one("b", "B edited") as unknown as WireLink], removed: [] });
    const after = listed(client);
    expect(after[0]).toBe(stored[0]!);
    expect(after[1]).not.toBe(stored[1]!);
    expect(after[2]).toBe(stored[2]!);
  });

  test("a patch whose rows equal the cached ones leaves the whole list untouched", () => {
    const rows = [link("a"), link("b")];
    const client = holding(rows);
    const stored = client.getQueryData(listKey(allLinks));
    // A fresh parse of the reply: equal contents, new objects.
    patchLibrary(client, { links: JSON.parse(JSON.stringify(rows)), removed: [] });
    expect(client.getQueryData<unknown>(listKey(allLinks))).toBe(stored);
  });

  test("a row removed above others keeps theirs (rows are shared by id, not by position)", () => {
    const rows = [link("a"), link("b"), link("c")];
    const client = holding(rows);
    const stored = listed(client);
    patchLibrary(client, { links: [], removed: ["a"] });
    expect(listed(client)).toEqual([stored[1]!, stored[2]!]);
    expect(listed(client)[0]).toBe(stored[1]!);
    expect(listed(client)[1]).toBe(stored[2]!);
  });
});

describe("keepKnown", () => {
  test("returns the same array when every id is still known, so the state update is a no-op", () => {
    const ids = ["a", "b"];
    expect(keepKnown(ids, new Set(["a", "b", "c"]))).toBe(ids);
  });

  test("drops the ids that are gone", () => {
    expect(keepKnown(["a", "b", "c"], new Set(["a", "c"]))).toEqual(["a", "c"]);
  });
});
