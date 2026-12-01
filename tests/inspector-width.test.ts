import { describe, expect, test } from "bun:test";
import { clampInspectorWidth, storedInspectorWidth } from "../src/lib/inspector-width";

// FAC-560: the clamp and the stored width are pure, so the drag can write the DOM directly.
describe("clampInspectorWidth", () => {
  test("never goes below 320", () => expect(clampInspectorWidth(1400, 1500)).toBe(320));
  test("never goes above 720 on a wide window", () => expect(clampInspectorWidth(0, 2000)).toBe(720));
  test("never goes above 60% of a narrow window", () => expect(clampInspectorWidth(0, 1100)).toBe(660));
  test("follows the pointer between the bounds", () => expect(clampInspectorWidth(1000, 1500)).toBe(500));
});

describe("storedInspectorWidth", () => {
  test("keeps a valid stored width", () => expect(storedInspectorWidth("500")).toBe(500));
  test("keeps the bounds", () => {
    expect(storedInspectorWidth("320")).toBe(320);
    expect(storedInspectorWidth("720")).toBe(720);
  });
  test("falls back to 400 for junk, empty, missing or out of range", () => {
    for (const raw of ["abc", "", null, "100", "9000"]) expect(storedInspectorWidth(raw)).toBe(400);
  });
});
