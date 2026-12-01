import { describe, expect, test } from "bun:test";
import { clampSidebar, parseStored, serialize, stepKey } from "../src/lib/sidebar-width";

// FAC-561 S1: the sidebar is 168–216px wide. The helpers are pure so the drag can write the DOM directly.
describe("clampSidebar", () => {
  test("never goes below 168, whatever the pointer does", () => {
    for (const raw of [-50, 0, 119, 120, 167]) expect(clampSidebar(raw)).toBe(168);
  });
  test("keeps the bounds and the values between them", () => {
    for (const raw of [168, 190, 216]) expect(clampSidebar(raw)).toBe(raw);
  });
  test("never goes above 216", () => {
    for (const raw of [217, 300, 5000]) expect(clampSidebar(raw)).toBe(216);
  });
  test("rounds to whole pixels", () => expect(clampSidebar(190.4)).toBe(190));
  test("a NaN pointer falls back to the full width", () => expect(clampSidebar(Number.NaN)).toBe(216));
});

describe("stepKey", () => {
  test("← narrows by 8", () => expect(stepKey(216, "ArrowLeft")).toBe(208));
  test("→ widens by 8", () => expect(stepKey(180, "ArrowRight")).toBe(188));
  test("stops at the bounds", () => {
    expect(stepKey(170, "ArrowLeft")).toBe(168);
    expect(stepKey(168, "ArrowLeft")).toBe(168);
    expect(stepKey(216, "ArrowRight")).toBe(216);
    expect(stepKey(212, "ArrowRight")).toBe(216);
  });
  test("ignores other keys", () => {
    for (const key of ["ArrowUp", "Enter", "a"]) expect(stepKey(200, key)).toBe(200);
  });
});

describe("parseStored / serialize", () => {
  test("round-trips every width in range", () => {
    for (let w = 168; w <= 216; w++) expect(parseStored(serialize(w))).toBe(w);
  });
  test("serialize clamps and rounds", () => {
    expect(serialize(500)).toBe("216");
    expect(serialize(100)).toBe("168");
    expect(serialize(190.6)).toBe("191");
  });
  test("garbage, empty or missing falls back to 216", () => {
    for (const raw of ["abc", "", "  ", null, "NaN", "Infinity", "12px"]) expect(parseStored(raw)).toBe(216);
  });
  test("an out-of-range stored width is clamped", () => {
    expect(parseStored("100")).toBe(168);
    expect(parseStored("9000")).toBe(216);
  });
});
