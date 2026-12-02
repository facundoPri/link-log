import { describe, expect, test } from "bun:test";
import { keepMounted } from "../src/lib/keepMounted";

// The virtual list draws only the rows near the viewport. The row that holds focus and the row open in the inspector
// stay drawn wherever the list scrolls, so focus is not lost and the active row keeps its state.
const range = (startIndex: number, endIndex: number, count = 1500, overscan = 0) => ({ startIndex, endIndex, count, overscan });

describe("keepMounted", () => {
  test("without pinned rows it is the visible range", () => {
    expect(keepMounted(range(10, 14))).toEqual([10, 11, 12, 13, 14]);
  });

  test("the range includes the overscan on both sides, clamped to the list", () => {
    expect(keepMounted(range(0, 2, 5, 2))).toEqual([0, 1, 2, 3, 4]);
    expect(keepMounted(range(10, 11, 1500, 2))).toEqual([8, 9, 10, 11, 12, 13]);
  });

  test("a focused or active row far from the viewport stays mounted, in index order", () => {
    expect(keepMounted(range(500, 502), 3, 900)).toEqual([3, 500, 501, 502, 900]);
  });

  test("a pinned row inside the range is not repeated, and missing or out-of-list rows are ignored", () => {
    expect(keepMounted(range(10, 12), 11, -1, undefined, 1500, 11)).toEqual([10, 11, 12]);
  });
});
