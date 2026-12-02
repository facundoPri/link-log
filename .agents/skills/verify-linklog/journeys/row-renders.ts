// row-renders: a library row re-renders only when its own link changes (FAC-599 PR 1). Opening a row, picking one,
// a refetch that returns the same library and a poll that changes one link must not re-render the other rows.
// The page counts renders by watching React's commits through the devtools hook: a row rendered again when its
// <article> got new props. The hook is installed before the app loads, so it sees the first mount too.
import type { Journey } from "../scripts/journey";

type Counts = Record<string, number>;

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  const urls = Array.from({ length: 4 }, (_, i) => fixture("article", `rr${i}`));

  await step("Seed four links and wait for them to settle");
  await api.send("POST", "/tags", { name: "renders" }).catch(() => undefined);
  for (const url of urls) await api.send("POST", "/links", { url });
  const links = await check(
    "API: four links ready",
    async () => {
      const found = await Promise.all(urls.map((u) => api.link(u)));
      return found.every((l) => l && !l.processing && l.status === "ready") && found;
    },
    { timeout: 60_000 },
  );
  type Saved = { id: string; title: string };
  const [a, b, c, d] = links as [Saved, Saved, Saved, Saved];

  await step("Count row renders from the first load");
  await page.addInitScript(() => {
    const w = window as unknown as { __renders: Counts };
    w.__renders = {};
    const last = new WeakMap<object, unknown>();
    const visit = (root: any) => {
      let f = root.current;
      while (f) {
        const id = f.tag === 5 && f.type === "article" ? f.memoizedProps?.["data-pick-id"] : undefined;
        if (id && last.get(f.stateNode) !== f.memoizedProps) {
          last.set(f.stateNode, f.memoizedProps);
          w.__renders[id] = (w.__renders[id] ?? 0) + 1;
        }
        if (id) {
          // A row is a leaf for counting; skip its subtree.
          while (f && !f.sibling) f = f.return;
          f = f?.sibling;
        } else if (f.child) f = f.child;
        else {
          while (f && !f.sibling) f = f.return;
          f = f?.sibling;
        }
      }
    };
    (window as any).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
      supportsFiber: true,
      renderers: new Map(),
      inject() {
        return 1;
      },
      onCommitFiberRoot: (_: number, root: unknown) => visit(root),
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
      checkDCE() {},
    };
  });
  await page.reload();
  for (const l of links) await check(`Row "${l.title}" is listed`, () => page.getByRole("checkbox", { name: `Select ${l.title}` }).isVisible());

  const counts = () => page.evaluate(() => ({ ...(window as unknown as { __renders: Counts }).__renders }));
  const reset = () => page.evaluate(() => void ((window as unknown as { __renders: Counts }).__renders = {}));
  /** After `act`, the rows that rendered again, with how many times. Waits for the page to go quiet first. */
  const rendered = async (name: string, act: () => Promise<unknown>) => {
    await reset();
    await act();
    await page.waitForTimeout(600);
    const seen = await counts();
    const byTitle = Object.fromEntries(Object.entries(seen).map(([id, n]) => [links.find((l) => l.id === id)?.title ?? id, n]));
    await note(name, byTitle);
    return seen;
  };
  const only = (seen: Counts, ...ids: string[]) => Object.keys(seen).every((id) => ids.includes(id));

  await step("Open one row: it and nothing else renders");
  const first = await rendered("open-row-b", () => page.getByRole("checkbox", { name: `Select ${b.title}` }).locator("xpath=ancestor::article").click());
  await check("Only row B rendered when it became active", () => only(first, b.id) && first[b.id]! >= 1);
  await shot("01-b-open");

  await step("Open another row: the row that stops being active and the new one render, no one else");
  const second = await rendered("open-row-c", () => page.getByRole("checkbox", { name: `Select ${c.title}` }).locator("xpath=ancestor::article").click());
  await check("Only rows B and C rendered", () => only(second, b.id, c.id) && second[c.id]! >= 1);

  await step("Pick one row: only it renders");
  const picked = await rendered("pick-row-a", () => page.getByRole("checkbox", { name: `Select ${a.title}` }).click());
  await check("Only row A rendered", () => only(picked, a.id) && picked[a.id]! >= 1);

  await step("A refetch that returns the same library renders no row");
  const same = await rendered("refetch-same", async () => {
    const refetched = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/library" && r.request().method() === "GET");
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await refetched;
  });
  await check("No row rendered", () => Object.keys(same).length === 0);

  await step("A refetch after one link changed renders only that link's row");
  await api.send("PATCH", `/links/${d.id}`, { tags: ["renders"] });
  const changed = await rendered("refetch-one-changed", async () => {
    const refetched = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/library" && r.request().method() === "GET");
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await refetched;
  });
  await check("Only row D rendered", () => only(changed, d.id) && changed[d.id]! >= 1);
  await check("Row D shows its new tag", () => page.getByRole("button", { name: "renders" }).first().isVisible());
  await shot("02-d-tagged");
}) satisfies Journey;
