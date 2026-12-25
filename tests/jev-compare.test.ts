// FAC-641: the local 1.13 / 1.16 comparison. It never calls TypeSafe; simulated figures are labelled as such.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compare, parseRecording, type Run } from "../scripts/jev-compare/compare";
import { CASES } from "../scripts/jev-compare/dataset";
import { simulate } from "../scripts/jev-compare/simulate";
import { MAX_JEV_TEXT_CHARS, validateAnswers } from "../worker/ai/jev";

const base = simulate("jev-1.13.0", "same");
const against = (scenario: Parameters<typeof simulate>[1]) => compare(base, simulate("jev-1.16.0", scenario));

test("the synthetic cases are the requests production would send, and every simulated answer is valid", () => {
  expect(new Set(CASES.map((c) => c.id)).size).toBe(CASES.length);
  for (const c of CASES) {
    expect(c.state.url).toMatch(/^https:\/\/[a-z-]+\.example\//);
    expect((c.state.description ?? "").length + c.state.content.length).toBeLessThanOrEqual(MAX_JEV_TEXT_CHARS);
    validateAnswers(base.calls[c.id]!.answers, c.questions);
  }
  // One of them is longer than what Jev gets, so the cap is part of the comparison.
  expect(CASES.some((c) => c.state.content.endsWith("[Content truncated for classification]"))).toBe(true);
});

test("identical answers change nothing, and a rollback has nothing to redo", () => {
  const { before, after, changes, rollback } = against("same");
  expect(after.groups).toEqual(before.groups);
  expect(changes).toEqual([]);
  expect(rollback).toEqual({ calls: 0, input_tokens: 0, usd: 0 });
});

test("lower probabilities with the same ranking: quality drops at today's thresholds and comes back at a lower one", () => {
  const { before, after, changes, rollback } = against("lower");
  const [was, now] = [before.groups.autotag!, after.groups.autotag!];
  expect(now.f1!).toBeLessThan(was.f1!);
  expect(now.best!.f1).toBe(was.best!.f1);
  expect(now.best!.threshold).toBeLessThan(was.best!.threshold);
  // Every changed decision is an answer that stays after a rollback until it is run again.
  expect(changes.length).toBeGreaterThan(0);
  expect(rollback.calls).toBe(changes.length);
  expect(rollback.usd).toBeCloseTo((rollback.input_tokens * 0.042) / 1e6, 12);
});

test("wrong answers are not fixed by any threshold", () => {
  const { before, after } = against("worse");
  expect(after.groups.autotag!.best!.f1).toBeLessThan(before.groups.autotag!.best!.f1);
  expect(after.groups.format!.accuracy).toBeLessThan(before.groups.format!.accuracy);
});

test("precision, recall, percentiles and changed decisions are counted right on a run built by hand", () => {
  const perfect = simulate("jev-1.13.0", "perfect");
  const cooking = CASES.filter((c) => c.kind === "autotag" && c.expected.cooking);
  const run: Run = { ...structuredClone(perfect), model: "jev-1.16.0" };
  // Exactly one true tag is missed and one false tag is applied.
  run.calls[cooking[0]!.id]!.answers.cooking = { type: "noul", noul: 0.1 };
  const other = CASES.find((c) => c.kind === "autotag" && !c.expected.cooking)!;
  run.calls[other.id]!.answers.cooking = { type: "noul", noul: 0.99 };
  Object.values(run.calls).forEach((call, i) => (call.latency_ms = i + 1));
  const { before, after, changes } = compare(perfect, run);
  expect(before.groups.autotag).toMatchObject({ precision: 1, recall: 1, f1: 1, accuracy: 1 });
  const positives = CASES.filter((c) => c.kind === "autotag").flatMap((c) => Object.values(c.expected)).filter(Boolean).length;
  expect(after.groups.autotag!.precision).toBeCloseTo((positives - 1) / positives, 10);
  expect(after.groups.autotag!.recall).toBeCloseTo((positives - 1) / positives, 10);
  expect(changes.map((c) => c.case).sort()).toEqual([cooking[0]!.id, other.id].sort());
  expect(after.latency_ms).toEqual({ p50: Math.ceil(CASES.length * 0.5), p95: Math.ceil(CASES.length * 0.95) });
});

/** Runs the command the way a person does, with a key in the environment and TypeSafe out of reach. */
async function cli(...args: string[]) {
  const child = Bun.spawn(["bun", "--preload", "./tests/support/no-provider-network.ts", "scripts/jev-compare/run.ts", ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TYPESAFE_API_KEY: "test-only" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}

test("the command is reproducible, and says simulated figures are not measurements", async () => {
  const [first, second] = await Promise.all([cli(), cli()]);
  expect(first.err).toBe("");
  expect(first.code).toBe(0);
  expect(second.out).toBe(first.out);
  expect(first.out).toContain("SIMULATED");
  // Every row that names a model says so, not only the heading.
  const rows = first.out.split("\n").filter((l) => /^ .*jev-1\.1[36]\.0/.test(l));
  expect(rows.length).toBeGreaterThan(10);
  for (const row of rows) expect(row).toMatch(/jev-1\.1[36]\.0 \(simulated\)/);
  expect(first.out).toContain("Pending measurement");
  for (const pending of ["quality", "thresholds", "latency", "price"]) expect(first.out.split("Pending measurement")[1]).toContain(pending);
});

test("recorded answers replace the simulation, and an incomplete or mislabelled recording is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-compare-"));
  try {
    const file = async (name: string, value: unknown) => {
      await Bun.write(join(dir, name), JSON.stringify(value));
      return join(dir, name);
    };
    // Recorded runs carry no `simulated` mark. These stand in for them.
    const [before, after] = [base, simulate("jev-1.16.0", "lower")].map(({ model, calls }) => ({ model, calls }));
    const missing = structuredClone(after!);
    delete missing.calls[CASES[0]!.id];
    const [ok, incomplete, wrongModel, undated, simulated] = await Promise.all([
      cli("--answers", await file("ok.json", { measured_at: "2027-01-05", runs: [before, after] })),
      cli("--answers", await file("missing.json", { measured_at: "2027-01-05", runs: [before, missing] })),
      cli("--answers", await file("model.json", { measured_at: "2027-01-05", runs: [before, { ...after, model: "jev-latest" }] })),
      cli("--answers", await file("undated.json", { runs: [before, after] })),
      cli("--answers", await file("simulated.json", { measured_at: "2027-01-05", runs: [before, { ...after, simulated: true }] })),
    ]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("RECORDED 2027-01-05");
    expect(ok.out).not.toMatch(/simulated/i);
    expect([incomplete, wrongModel, undated, simulated].map((r) => r.code)).toEqual([1, 1, 1, 1]);
    expect(incomplete.err).toContain(CASES[0]!.id);
    expect(wrongModel.err).toContain("jev-1.16.0");
    expect(undated.err).toContain("measured_at");
    expect(simulated.err).toContain("simulated");

    const zeros = { ...after!, calls: { ...after!.calls, [CASES[3]!.id]: { ...after!.calls[CASES[3]!.id]!, latency_ms: 0 } } };
    expect(() => parseRecording({ measured_at: "2027-01-05", runs: [before, zeros] })).toThrow(CASES[3]!.id);
    expect(() => parseRecording({ measured_at: "1", runs: [before, after] })).toThrow("measured_at");
    expect(() => parseRecording({ measured_at: "2027-01-05", runs: [before, after, after] })).toThrow("has 2");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("--json labels every model as simulated and says what is pending", async () => {
  const { out } = await cli("--json");
  expect(JSON.parse(out)).toMatchObject({
    source: "simulated",
    pending_measurement: expect.stringContaining("latency"),
    before: { model: "jev-1.13.0 (simulated)" },
    after: { model: "jev-1.16.0 (simulated)" },
  });
});

test("--requests prints each request once per model and sends none", async () => {
  const { out, code } = await cli("--requests");
  expect(code).toBe(0);
  const lines = out.trim().split("\n").map((l) => JSON.parse(l) as { case: string; body: { model: string; state: unknown; questions: unknown } });
  expect(lines).toHaveLength(CASES.length * 2);
  expect(new Set(lines.map((l) => l.body.model))).toEqual(new Set(["jev-1.13.0", "jev-1.16.0"]));
  expect(Object.keys(lines[0]!.body)).toEqual(["model", "state", "questions"]);
});
