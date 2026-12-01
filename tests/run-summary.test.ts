// FAC-563: the run toast's description shows tokens always, and dollars only for the AI cost and only when
// "Show costs" is on.
import { describe, expect, test } from "bun:test";
import { runSummary } from "../src/sessionRuns";
import type { Batch, BatchUsage } from "../src/types";

const usage = (over: Partial<BatchUsage> = {}): BatchUsage => ({ input_tokens: 0, output_tokens: 0, browser_ms: 0, model: null, usd: null, unknown_cost_calls: 0, ocr: null, ...over });
const batch = (u: BatchUsage | undefined): Batch => ({ id: "b", kind: "autotag", config: "{}", created_at: "now", total: 1, done: 1, failed: 0, retryable_failed: 0, cancelled: 0, active: 0, waiting: 0, usage: u }) as Batch;

describe("runSummary", () => {
  const tagged = [batch(usage({ input_tokens: 1000, output_tokens: 234, usd: 0.042 }))];

  test("off: tokens only, no dollar sign anywhere", () => {
    const text = runSummary(tagged, false);
    expect(text).toBe("1.2k tokens");
    expect(text).not.toMatch(/\$/);
  });

  test("on: the AI cost first, then tokens", () => {
    expect(runSummary(tagged, true)).toBe("$0.0420 · 1.2k tokens");
  });

  test("on, a run with no AI cost (an extraction) shows no dollars", () => {
    const extracted = [batch(usage({ browser_ms: 36_000, ocr: { images: 2, input_tokens: 1200, output_tokens: 200, model: "gemma" } }))];
    expect(runSummary(extracted, true)).toBeUndefined();
    expect(runSummary(extracted, false)).toBeUndefined();
  });

  test("on, a run where some batch has no AI cost shows tokens, not a partial sum", () => {
    const mixed = [...tagged, batch(usage({ input_tokens: 10 }))];
    expect(runSummary(mixed, true)).toBe("1.2k tokens");
  });

  test("tokens add up across the run's batches", () => {
    const two = [batch(usage({ input_tokens: 1000, usd: 0.01 })), batch(usage({ input_tokens: 1000, usd: 0.02 }))];
    expect(runSummary(two, true)).toBe("$0.0300 · 2.0k tokens");
    expect(runSummary(two, false)).toBe("2.0k tokens");
  });

  test("a batch without usage yet gives nothing", () => {
    expect(runSummary([batch(undefined)], true)).toBeUndefined();
  });
});
