// FAC-559: an autogroup run's job result names pinned groups by their page key (`p:<uuid>`, `g:<id>`,
// `none`), so Activity needs the run's own lens re-keyed the same way to show the group names.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { activityLens } from "../src/lib/activity-lens";
import { LensVerdict } from "../src/components/LensVerdict";
import { TooltipProvider } from "../src/components/ui/tooltip";
import type { Batch, Lens, LensResult } from "../src/types";

const lens = (): Lens => ({
  id: "autogroup",
  name: "Autogroup",
  type: "choice",
  scope: "browser",
  question: "Which group?",
  options: [
    { key: "g0", label: "News", description: "" },
    { key: "g1", label: "Reading list", description: "" },
    { key: "other", label: "Don't group", description: "" },
  ],
  levels: [],
  criteria: { yes: "", no: "" },
  threshold: 0.5,
  version: 1,
  created_at: "",
});
const uuid = "a10a9324-7b6c-4a79-af7e-a3f5f06964db";
const batch = (kind: Batch["kind"], config: object): Batch =>
  ({ id: "b", kind, config: JSON.stringify(config), created_at: "", total: 1, done: 1, failed: 0, retryable_failed: 0, cancelled: 0, active: 0, waiting: 0 }) as Batch;
const autogroup = batch("browser-autogroup", { lens: lens(), destinations: { g0: `p:${uuid}`, g1: "g:local-7", other: "none" }, browser: true });
const result = (l: Lens, choice: string, probabilities: Record<string, number>): LensResult => ({
  lens_id: l.id,
  answer: { type: "choice", choice, confidence: probabilities[choice]!, probabilities },
  lens_version: 1,
  content_version: 0,
  model: "jev",
  evaluated_at: "",
  batch_id: "b",
});
const render = (l: Lens, r: LensResult) =>
  renderToStaticMarkup(
    <TooltipProvider>
      <LensVerdict lens={l} result={r} size="sm" />
    </TooltipProvider>,
  );

test("an autogroup run's lens is keyed by the page's group keys and keeps the group names", () => {
  const keyed = activityLens(autogroup)!;
  expect(keyed.options.map((o) => [o.key, o.label])).toEqual([
    [`p:${uuid}`, "News"],
    ["g:local-7", "Reading list"],
    ["none", "Don't group"],
  ]);
});

test("a pinned group, a local group and no group all read as names, never as ids", () => {
  const keyed = activityLens(autogroup)!;
  const probabilities = { [`p:${uuid}`]: 0.3, "g:local-7": 0.6, none: 0.1 };
  for (const [choice, name] of [[`p:${uuid}`, "News"], ["g:local-7", "Reading list"], ["none", "Don't group"]] as const) {
    const html = render(keyed, result(keyed, choice, probabilities));
    expect(html).toContain(name.replace("'", "&#x27;"));
    expect(html).not.toContain("p:");
    expect(html).not.toContain("g:local");
  }
});

test("a lens the page didn't rewrite is returned as it is", () => {
  const plain = batch("lens", { lens: lens() });
  expect(activityLens(plain)).toEqual(lens());
  expect(activityLens(batch("extract", {}))).toBeUndefined();
  expect(activityLens({ ...plain, config: "not json" })).toBeUndefined();
});

test("the chip truncates its name and keeps the percentage visible", () => {
  const keyed = activityLens(autogroup)!;
  const html = render(keyed, result(keyed, `p:${uuid}`, { [`p:${uuid}`]: 0.3, "g:local-7": 0.6, none: 0.1 }));
  const name = html.match(/<span class="[^"]*">News<\/span>/)?.[0] ?? "";
  expect(name).toContain("truncate");
  expect(html.match(/<span class="[^"]*">30%<\/span>/)?.[0]).toContain("shrink-0");
});
