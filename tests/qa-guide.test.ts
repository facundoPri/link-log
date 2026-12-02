// FAC-576 criteria 1 and 5: the verify-linklog skill tells a QA worker how to test each kind of thing, which validations
// are always required, and never to capture the whole screen. The guide is prose, so these tests pin the decisions a
// worker acts on, not the wording.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const skill = readFileSync(resolve(import.meta.dir, "../.agents/skills/verify-linklog/SKILL.md"), "utf8");

/** The text under `## <title>` up to the next `## ` heading. */
function section(title: string) {
  const start = skill.indexOf(`\n## ${title}\n`);
  expect(start, `SKILL.md has a "## ${title}" section`).toBeGreaterThan(-1);
  const rest = skill.slice(start + 1);
  const next = rest.indexOf("\n## ", 4);
  return next < 0 ? rest : rest.slice(0, next);
}

/** The table row whose first cell starts with `thing`. */
const row = (guide: string, thing: RegExp) => guide.split("\n").find((l) => l.startsWith("|") && thing.test(l.split("|")[1] ?? "")) ?? "";

describe("How to test each thing", () => {
  const guide = () => section("How to test each thing");

  test("a web or API change goes to a repo journey, and a new one is committed when none exists", () => {
    const r = row(guide(), /web|API/i);
    expect(r).toMatch(/journeys\//);
    expect(r).toMatch(/commit/i);
  });

  test("the extension goes to test:browser, or a journey with the faked bridge", () => {
    const r = row(guide(), /extension/i);
    expect(r).toContain("bun run test:browser");
    expect(r).toMatch(/connectExtension|bridge/);
  });

  test("the store and production go to ego-lite with the owner's session, from the desktop pool", () => {
    const r = row(guide(), /store|production/i);
    expect(r).toMatch(/ego-lite|ego-browser/);
    expect(r).toContain("desktop");
    expect(r).toMatch(/owner/i);
  });

  test("a visual change uses break and interface-review at 1280, 390 and 320", () => {
    const r = row(guide(), /visual/i);
    expect(r).toContain("break");
    expect(r).toContain("interface-review");
    for (const w of ["1280", "390", "320"]) expect(r).toContain(w);
  });

  test("a bug goes to diagnosing-bugs", () => {
    expect(row(guide(), /bug/i)).toContain("diagnosing-bugs");
  });

  test("a recheck after a fix goes to qa-recheck only when the fix didn't change the UI the journey covers", () => {
    const r = row(guide(), /recheck/i);
    expect(r).toContain("qa-recheck");
    expect(r).toMatch(/didn't change|did not change|not change/i);
    expect(r).toMatch(/normal QA pass/i);
    expect(r).toContain("--lease");
  });

  test("a recheck cannot judge a visual bug no check asserts: put its check in the journey", () => {
    const g = section("How to test each thing");
    expect(g).toMatch(/failed while its journey passed/i);
    expect(g).toMatch(/needs a QA pass/);
    expect(g).toMatch(/widthSweep/);
  });

  test("it lists the validations that are always required", () => {
    const g = guide();
    expect(g).toMatch(/Always required/i);
    expect(g).toMatch(/evidence per acceptance criterion/i);
    expect(g).toMatch(/width sweep/i);
    expect(g).toMatch(/look(s)? at (its|your) own captures/i);
  });

  test("it names the scripts and helpers a worker uses", () => {
    const g = guide();
    for (const name of ["qa-up", "qa-publish", "widthSweep", "connectExtension", "settle"]) expect(g).toContain(name);
  });
});

describe("whole-screen captures", () => {
  test("the guide says never to screencapture the whole screen, and that qa-publish takes only evidence-dir files", () => {
    const g = section("How to test each thing");
    expect(g).toMatch(/never[^.\n]*screencapture/i);
    expect(g).toMatch(/only[^.\n]*evidence dir/i);
  });
});
