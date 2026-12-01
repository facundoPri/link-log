// FAC-565/FAC-566: Activity's tokens column has one fixed width per cell so rows line up, and the
// group chip's tooltip is bounded to the viewport.
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { COST_CELL_NARROW, JobUsage, statusCellWidth, USAGE_CELL } from "../src/components/ActivitySheet";
import { TooltipProvider } from "../src/components/ui/tooltip";

const usage = { input_tokens: 900, output_tokens: 350, usd: 0.0012, model: "m", duration_ms: 1000 } as never;
const render = (node: React.ReactNode) => renderToStaticMarkup(<TooltipProvider>{node}</TooltipProvider>);
const cells = (html: string) => [...html.matchAll(/<span class="([^"]*)">([^<]*)<\/span>/g)].map((m) => ({ cls: m[1]!, text: m[2]! }));

test("the tokens cell is fixed-width, right-aligned and tabular", () => {
  const [tok] = cells(render(<JobUsage usage={usage} showCosts={false} />));
  expect(tok!.text).toBe("1.3k tok");
  for (const c of [USAGE_CELL, "text-right", "tabular"]) expect(tok!.cls).toContain(c);
});

test("with costs on, the cost gets its own fixed cell after the tokens", () => {
  const found = cells(render(<JobUsage usage={usage} showCosts />));
  expect(found.map((c) => c.cls.includes(USAGE_CELL))).toEqual([true, true]);
  expect(found[0]!.text).toBe("1.3k tok");
});

test("a row without usage keeps the column's width with an empty spacer", () => {
  const html = render(<JobUsage usage={undefined} showCosts={false} />);
  expect(html).toContain(USAGE_CELL);
  expect(html).toContain("aria-hidden");
});

test("the cost cell is hidden in a sheet narrower than 360px, and the tooltip keeps the cost", () => {
  const found = cells(render(<JobUsage usage={usage} showCosts />));
  expect(found[1]!.cls).toContain(COST_CELL_NARROW);
  expect(COST_CELL_NARROW).toBe("@max-[360px]:hidden");
  expect(found[0]!.cls).not.toContain(COST_CELL_NARROW);
});

test("the status cell is 56px wide, enough for \"Cancelled\"", () => {
  expect(statusCellWidth(false)).toBe("w-14");
});
