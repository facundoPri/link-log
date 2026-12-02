import { describe, expect, test } from "bun:test";
import { clampInspectorWidth, maxInspectorWidth, storedInspectorWidth } from "../src/lib/inspector-width";

// FAC-560: the clamp and the stored width are pure, so the drag can write the DOM directly.
describe("clampInspectorWidth", () => {
  test("never goes below 320", () => expect(clampInspectorWidth(1400, 1500)).toBe(320));
  test("never goes above 720 on a wide window", () => expect(clampInspectorWidth(0, 2000)).toBe(720));
  test("never goes above 60% of a narrow window", () => expect(clampInspectorWidth(0, 1100, 0)).toBe(660));
  test("follows the pointer between the bounds", () => expect(clampInspectorWidth(1000, 1500)).toBe(500));
});

// FAC-568: the panel may not take the room the list toolbar needs.
describe("maxInspectorWidth", () => {
  test("leaves the list 420px beside the sidebar", () => expect(maxInspectorWidth(1100, 216)).toBe(464));
  test("a rail gives the room back to the panel", () => expect(maxInspectorWidth(1100, 48)).toBe(632));
  test("stays 720 on a wide window", () => expect(maxInspectorWidth(2000, 216)).toBe(720));
  test("never drops below the 320 minimum", () => expect(maxInspectorWidth(800, 216)).toBe(320));
  test("clampInspectorWidth stops a drag at that maximum", () => expect(clampInspectorWidth(0, 1100, 216)).toBe(464));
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
