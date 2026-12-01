import { describe, expect, test } from "bun:test";
import {
  clampSidebar,
  dragState,
  keyState,
  parseRail,
  parseStored,
  resetState,
  serialize,
  serializeRail,
  settleDrag,
  shownWidth,
  stepKey,
  toggleRail,
} from "../src/lib/sidebar-width";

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

// FAC-561 S2: the icon rail. Below 120px a drag collapses the sidebar; the rail returns to the last width.
describe("dragState", () => {
  test("a drag below 120 holds the sidebar at 168 and collapses on release", () => {
    for (const raw of [-10, 0, 60, 119]) expect(dragState(raw, false)).toEqual({ rail: false, width: 168, holding: true });
  });
  test("from 120 up it only resizes, 168–216, and never collapses", () => {
    expect(dragState(120, false)).toEqual({ rail: false, width: 168, holding: false });
    expect(dragState(190, false)).toEqual({ rail: false, width: 190, holding: false });
    expect(dragState(900, false)).toEqual({ rail: false, width: 216, holding: false });
  });
  test("dragging the rail stays a rail below 120 and expands from 120", () => {
    expect(dragState(80, true)).toEqual({ rail: true, width: 48, holding: false });
    expect(dragState(119, true)).toEqual({ rail: true, width: 48, holding: false });
    expect(dragState(120, true)).toEqual({ rail: false, width: 168, holding: false });
    expect(dragState(200, true)).toEqual({ rail: false, width: 200, holding: false });
  });
  test("a NaN pointer is the full width", () => expect(dragState(Number.NaN, false).width).toBe(216));
});

describe("settleDrag", () => {
  const open = { rail: false, width: 200 };
  test("releasing while holding collapses and remembers the width from before the drag", () => {
    expect(settleDrag(open, dragState(50, false))).toEqual({ rail: true, width: 200 });
  });
  test("a plain resize keeps the new width", () => {
    expect(settleDrag(open, dragState(180, false))).toEqual({ rail: false, width: 180 });
  });
  test("a rail drag past 120 expands to where it was released", () => {
    expect(settleDrag({ rail: true, width: 200 }, dragState(176, true))).toEqual({ rail: false, width: 176 });
  });
  test("a rail drag that never reaches 120 stays the rail and keeps the last width", () => {
    expect(settleDrag({ rail: true, width: 200 }, dragState(90, true))).toEqual({ rail: true, width: 200 });
  });
});

describe("toggleRail", () => {
  test("switches between the sidebar and the rail, and expands back to the last width", () => {
    const rail = toggleRail({ rail: false, width: 184 });
    expect(rail).toEqual({ rail: true, width: 184 });
    expect(toggleRail(rail)).toEqual({ rail: false, width: 184 });
  });
});

describe("keyState", () => {
  test("← and → step 8px while expanded, like stepKey", () => {
    expect(keyState({ rail: false, width: 216 }, "ArrowLeft")).toEqual({ rail: false, width: 208 });
    expect(keyState({ rail: false, width: 168 }, "ArrowLeft")).toEqual({ rail: false, width: 168 });
  });
  test("Enter toggles the rail", () => {
    expect(keyState({ rail: false, width: 190 }, "Enter")).toEqual({ rail: true, width: 190 });
    expect(keyState({ rail: true, width: 190 }, "Enter")).toEqual({ rail: false, width: 190 });
  });
  test("→ on the rail expands to the last width; ← does nothing", () => {
    expect(keyState({ rail: true, width: 190 }, "ArrowRight")).toEqual({ rail: false, width: 190 });
    expect(keyState({ rail: true, width: 190 }, "ArrowLeft")).toEqual({ rail: true, width: 190 });
  });
  test("other keys change nothing", () => {
    const s = { rail: false, width: 190 };
    expect(keyState(s, "a")).toBe(s);
  });
});

describe("resetState", () => {
  test("a double-click expands the rail to 216", () => {
    expect(resetState()).toEqual({ rail: false, width: 216 });
  });
});

describe("shownWidth", () => {
  test("is 48 on the rail and the width otherwise", () => {
    expect(shownWidth({ rail: true, width: 200 })).toBe(48);
    expect(shownWidth({ rail: false, width: 200 })).toBe(200);
  });
});

describe("parseRail / serializeRail", () => {
  test("a stored 'closed' from before the rail migrates to the rail", () => expect(parseRail("closed")).toBe(true));
  test("'rail' is the rail and 'open' is the sidebar", () => {
    expect(parseRail("rail")).toBe(true);
    expect(parseRail("open")).toBe(false);
  });
  test("missing or junk is the sidebar", () => {
    for (const raw of [null, "", "banana", "OPEN"]) expect(parseRail(raw)).toBe(false);
  });
  test("round-trips", () => {
    expect(parseRail(serializeRail(true))).toBe(true);
    expect(parseRail(serializeRail(false))).toBe(false);
    expect(serializeRail(true)).toBe("rail");
  });
});
