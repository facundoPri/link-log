// FAC-563: Activity shows dollars only with "Show costs" on, and only the AI cost. OCR lines and the batch tooltip
// never carry an amount; with costs off the header leads with tokens.
import { describe, expect, test } from "bun:test";
import { activityHeader, batchChip, batchUsageTip, money } from "../src/components/ActivitySheet";
import type { Batch, BatchUsage, UsageTotals } from "../src/types";

const usage = (over: Partial<BatchUsage> = {}): BatchUsage => ({ input_tokens: 0, output_tokens: 0, browser_ms: 0, model: null, usd: null, unknown_cost_calls: 0, ocr: null, ...over });
const batch = (u: BatchUsage) => ({ id: "b", kind: "autotag", usage: u }) as Batch;
const totals = (over: Partial<UsageTotals> = {}): UsageTotals => ({ usd: null, input_tokens: 0, output_tokens: 0, browser_ms: 0, calls: 0, unknown_cost_calls: 0, ...over });

describe("money", () => {
  test("a dollar amount only with costs on and an amount to show", () => {
    expect(money(0.042, true)).toBe("$0.0420");
    expect(money(0.042, false)).toBeNull();
    expect(money(null, true)).toBeNull();
    expect(money(undefined, true)).toBeNull();
  });
});

describe("batch row", () => {
  const tagged = batch(usage({ input_tokens: 1000, output_tokens: 234, usd: 0.042 }));
  test("on: the AI cost; a batch with none shows a dash", () => {
    expect(batchChip(tagged, true)).toBe("$0.0420");
    expect(batchChip(batch(usage({ browser_ms: 5000 })), true)).toBe("—");
  });
  test("off: tokens, never money; nothing when it used none", () => {
    expect(batchChip(tagged, false)).toBe("1.2k tok");
    expect(batchChip(batch(usage({ browser_ms: 5000 })), false)).toBeNull();
  });
  test("the tooltip has units and the OCR images, never a dollar sign", () => {
    const extracted = batch(usage({ browser_ms: 36_000, ocr: { images: 2, input_tokens: 1200, output_tokens: 200, model: "gemma" } }));
    const tip = batchUsageTip(extracted)!;
    expect(tip).toContain("OCR: 2 images/previews");
    expect(tip).toContain("36s browser");
    expect(tip).not.toMatch(/\$/);
    expect(batchUsageTip(tagged)).not.toMatch(/\$/);
  });
});

describe("header", () => {
  const t = totals({ usd: 0.042, input_tokens: 1000, output_tokens: 234, browser_ms: 5000, calls: 7 });
  test("on: the AI cost leads, tokens and calls below", () => {
    expect(activityHeader(t, true)).toEqual({ lead: "$0.0420", detail: "1.2k tokens · 5s browser · 7 calls" });
    expect(activityHeader(totals({ calls: 2 }), true).lead).toBe("—");
  });
  test("off: tokens lead, calls below, no dollar sign", () => {
    const header = activityHeader(t, false);
    expect(header).toEqual({ lead: "1.2k tokens", detail: "5s browser · 7 calls" });
    expect(JSON.stringify(header)).not.toMatch(/\$/);
  });
});
