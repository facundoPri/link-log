// FAC-563: the Usage table shows no dollar amount while "Show costs" is off. With it on, the AI cost shows in
// dollars; rendering and OCR rows show a dash, and the total is the AI cost.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FeatureTable } from "../src/components/SettingsPage";
import type { Usage } from "../src/types";

const month: Usage["month"] = {
  start: "2026-12-01T00:00:00.000Z",
  links: 3,
  web: 3,
  apiKeys: [],
  slack: [],
  features: [
    { key: "extract", label: "Extract (preview)", runs: 3, inputTokens: 0, outputTokens: 0, browserMs: 0, usd: 0, unknownCostCalls: 0 },
    { key: "content", label: "Content (browser)", runs: 3, inputTokens: 0, outputTokens: 0, browserMs: 36_000, usd: null, unknownCostCalls: 0 },
    { key: "lens", label: "Lenses", runs: 1, inputTokens: 1_000_000, outputTokens: 40, browserMs: 0, usd: 0.042, unknownCostCalls: 0 },
    { key: "ocr", label: "OCR (images)", runs: 2, inputTokens: 1200, outputTokens: 200, browserMs: 0, usd: null, unknownCostCalls: 0 },
  ],
  total: { usd: 0.042, unknownCostCalls: 0 },
};
const html = (showCosts: boolean) => renderToStaticMarkup(<FeatureTable month={month} showCosts={showCosts} />);

describe("Usage table", () => {
  test("off: no dollar sign, no cost column, no total", () => {
    const off = html(false);
    expect(off).not.toMatch(/\$/);
    expect(off).not.toContain("Est. cost");
    expect(off).not.toContain("Est. AI cost");
    expect(off).toContain("Lenses"); // what was done stays
    expect(off).toContain("1M tokens");
    expect(off).toContain("36 s");
  });

  test("on: the AI cost in dollars, the total as the AI cost, a dash for rendering and OCR", () => {
    const on = html(true);
    expect(on).toContain("$0.042");
    expect(on).toContain("Est. AI cost");
    expect(on.match(/\$/g)).toHaveLength(2); // the Lenses row and the total, nothing else
    const row = (label: string) => on.match(new RegExp(`${label}.*?</tr>`, "s"))![0];
    expect(row("Content \\(browser\\)")).not.toMatch(/\$/);
    expect(row("OCR \\(images\\)")).not.toMatch(/\$/);
  });
});
