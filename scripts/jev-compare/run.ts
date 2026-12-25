// Compares jev-1.13.0 with jev-1.16.0 on synthetic documents (FAC-641). It never calls TypeSafe and reads no key.
//
//   bun scripts/jev-compare/run.ts                       simulated answers: shows how the comparison works
//   bun scripts/jev-compare/run.ts --scenario worse      same | lower (default) | worse | perfect
//   bun scripts/jev-compare/run.ts --requests            the requests a paid run would send, one JSON per line
//   bun scripts/jev-compare/run.ts --answers <file>      compares recorded answers instead
//   Add --json for the whole result.
//
// See docs/research/jev-1-16-transition.md for the recording's format and what is still to be measured.
import { parseArgs } from "node:util";
import { compare, MODELS, parseRecording, type Quality } from "./compare";
import { CASES } from "./dataset";
import { SCENARIOS, simulate, type Scenario } from "./simulate";

const percent = (n?: number) => (n === undefined ? "-" : `${(n * 100).toFixed(1)}%`);
const table = (rows: string[][]) => {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => `  ${r.map((cell, i) => cell.padEnd(widths[i]!)).join("  ")}`.trimEnd()).join("\n");
};

async function main() {
  const { values } = parseArgs({
    options: { scenario: { type: "string", default: "lower" }, answers: { type: "string" }, requests: { type: "boolean" }, json: { type: "boolean" } },
  });
  if (values.requests) {
    for (const model of MODELS) for (const c of CASES) console.log(JSON.stringify({ case: c.id, body: { model, state: c.state, questions: c.questions } }));
    return;
  }
  if (!Object.hasOwn(SCENARIOS, values.scenario)) throw new Error(`Unknown scenario. Use one of: ${Object.keys(SCENARIOS).join(", ")}.`);
  const scenario = values.scenario as Scenario;
  const recording = values.answers ? parseRecording(await Bun.file(values.answers).json()) : null;
  const [before, after] = recording?.runs ?? [simulate("jev-1.13.0", "same"), simulate("jev-1.16.0", scenario)];
  const result = compare(before, after);
  if (values.json) {
    console.log(JSON.stringify({ source: recording ? "recorded" : "simulated", ...(recording ? { measured_at: recording.measured_at } : { scenario }), ...result }, null, 2));
    return;
  }

  console.log(recording
    ? `RECORDED ${recording.measured_at}: ${CASES.length} synthetic cases per model.`
    : `SIMULATED: ${CASES.length} synthetic cases per model with invented answers. No figure below describes the real models.\nScenario "${scenario}": ${SCENARIOS[scenario]}.`);
  // A table copied out of here still says where its figures come from.
  const name = (model: string) => (recording ? model : `${model} (simulated)`);
  const row = (kind: string, model: string, q: Quality) =>
    [kind, model, String(q.questions), percent(q.accuracy), percent(q.precision), percent(q.recall), percent(q.f1), q.best ? `${q.best.threshold.toFixed(2)} (${percent(q.best.f1)})` : "-"];
  console.log(`\nQuality at today's thresholds\n${table([
    ["group", "model", "questions", "accuracy", "precision", "recall", "F1", "best threshold (F1)"],
    ...Object.keys(result.before.groups).flatMap((kind) => [result.before, result.after].map((s) => row(kind, name(s.model), s.groups[kind]!))),
  ])}`);
  console.log(`\nLatency and size\n${table([
    ["model", "p50 ms", "p95 ms", "input tokens"],
    ...[result.before, result.after].map((s) => [name(s.model), String(s.latency_ms.p50), String(s.latency_ms.p95), String(s.input_tokens)]),
  ])}`);
  console.log(`\nDecisions that change: ${result.changes.length} of ${CASES.length}`);
  if (result.changes.length) console.log(table([["case", ...MODELS.map(name)], ...result.changes.map((c) => [c.case, c.before, c.after])]));
  console.log(`\nRollback: remove JEV_MODEL. Answers already stored stay; undoing the changed ones takes ${result.rollback.calls} new calls (${result.rollback.input_tokens} input tokens, $${result.rollback.usd.toFixed(6)} at jev-1.13.0's list price).`);
  if (!recording) console.log("\nPending measurement with real calls, once the owner approves the cost: quality, thresholds, latency and token counts. The regular price of jev-1.16.0 is not confirmed either.");
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 1;
});
