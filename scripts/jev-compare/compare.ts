// Compares two runs of the same synthetic cases: quality at today's thresholds, the best threshold, latency, and
// which decisions change (the same ones a rollback would have to run again). Pure: it never calls a provider.
import { lensBucket, lensSelectedKeys } from "@linklog/browser-protocol";
import { lensAnswer, validateAnswers, type Answer } from "../../worker/ai/jev";
import { TYPESAFE_USD_PER_M_INPUT } from "../../worker/usage";
import { CASES, THRESHOLDS, type Case } from "./dataset";

export const MODELS = ["jev-1.13.0", "jev-1.16.0"] as const;
export type Model = (typeof MODELS)[number];
export type Call = { answers: Record<string, Answer>; latency_ms: number; input_tokens: number };
/** One model's answer to every case, by case id. `simulated` marks invented answers, which are never a recording. */
export type Run = { model: Model; simulated?: true; calls: Record<string, Call> };
/** `accuracy` counts every question. The rest exist only for yes/no questions, which are the ones with a threshold. */
export type Quality = { questions: number; accuracy: number; precision?: number; recall?: number; f1?: number; best?: { threshold: number; f1: number } };

const thresholdOf = (c: Case, question: string) => c.lens?.threshold ?? THRESHOLDS[question]!;

function yesNo(items: { p: number; expected: boolean; threshold: number }[]) {
  const count = (yes: boolean, expected: boolean) => items.filter((i) => i.p >= i.threshold === yes && i.expected === expected).length;
  const hits = count(true, true), wrong = count(true, false), missed = count(false, true);
  return {
    accuracy: (items.length - wrong - missed) / items.length,
    precision: hits + wrong ? hits / (hits + wrong) : 1,
    recall: hits + missed ? hits / (hits + missed) : 1,
    f1: hits + wrong + missed ? (2 * hits) / (2 * hits + wrong + missed) : 1,
  };
}

function quality(run: Run, kind: string): Quality {
  const answered = CASES.filter((c) => c.kind === kind).flatMap((c) =>
    Object.entries(c.expected).map(([id, expected]) => ({ expected, answer: run.calls[c.id]!.answers[id]!, threshold: thresholdOf(c, id) })));
  const items = answered.flatMap(({ expected, answer, threshold }) => (answer.type === "noul" ? [{ p: answer.noul, expected: expected as boolean, threshold }] : []));
  if (!items.length) {
    const right = answered.filter(({ expected, answer }) => (answer.type === "choice" ? answer.choice : answer.type === "score" ? Math.round(answer.score) : null) === expected);
    return { questions: answered.length, accuracy: right.length / answered.length };
  }
  // One threshold for the whole group; on a tie the highest, which adds the fewest tags.
  const best = Array.from({ length: 19 }, (_, i) => (i + 1) / 20)
    .map((threshold) => ({ threshold, f1: yesNo(items.map((i) => ({ ...i, threshold }))).f1 }))
    .reduce((a, b) => (b.f1 >= a.f1 ? b : a));
  return { questions: items.length, ...yesNo(items), best };
}

/** The value at or below which this share of the calls falls (nearest rank). */
const percentile = (sorted: number[], share: number) => sorted[Math.ceil(sorted.length * share) - 1]!;

function summarize(run: Run) {
  const calls = CASES.map((c) => run.calls[c.id]!);
  const latencies = calls.map((c) => c.latency_ms).sort((a, b) => a - b);
  return {
    // Figures copied out of the result still say where they come from.
    model: run.simulated ? `${run.model} (simulated)` : run.model,
    groups: Object.fromEntries([...new Set(CASES.map((c) => c.kind))].map((kind) => [kind, quality(run, kind)])),
    latency_ms: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95) },
    input_tokens: calls.reduce((sum, c) => sum + c.input_tokens, 0),
  };
}

/** What the user sees for a case: the tags it gets, or the lens's answer. */
function decision(c: Case, { answers }: Call): string {
  if (!c.lens) return Object.keys(c.questions).filter((id) => { const a = answers[id]!; return a.type === "noul" && a.noul >= THRESHOLDS[id]!; }).join(", ") || "none";
  const answer = lensAnswer(c.lens, answers);
  if (answer.type === "multi") return lensSelectedKeys(c.lens, { answer }).join(", ") || "none";
  return answer.type === "score" ? `level ${Math.round(answer.score)}` : lensBucket(c.lens, { answer });
}

export function compare(before: Run, after: Run) {
  const changes = CASES.map((c) => ({ case: c.id, before: decision(c, before.calls[c.id]!), after: decision(c, after.calls[c.id]!) })).filter((c) => c.before !== c.after);
  const input_tokens = changes.reduce((sum, c) => sum + before.calls[c.case]!.input_tokens, 0);
  return {
    before: summarize(before),
    after: summarize(after),
    changes,
    /** Going back to `before` keeps the stored answers: undoing these takes a new call each. */
    rollback: { calls: changes.length, input_tokens, usd: (input_tokens * TYPESAFE_USD_PER_M_INPUT) / 1e6 },
  };
}

/** Reads a recording of real calls. Throws on anything that would make the comparison look complete when it is not. */
export function parseRecording(value: unknown): { measured_at: string; runs: [Run, Run] } {
  const { measured_at, runs } = value as { measured_at?: unknown; runs?: Run[] };
  if (typeof measured_at !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(measured_at) || Number.isNaN(Date.parse(measured_at))) throw new Error("The recording needs measured_at, the date of the calls (YYYY-MM-DD).");
  const [before, after] = MODELS.map((model) => {
    const [run, ...others] = runs?.filter((r) => r.model === model) ?? [];
    if (!run || others.length) throw new Error(`The recording needs one run of ${model}, and has ${run ? others.length + 1 : 0}.`);
    if (run.simulated) throw new Error(`The run of ${model} is simulated, not a recording.`);
    for (const c of CASES) {
      const call = run.calls?.[c.id];
      if (!call || !(call.latency_ms > 0) || !(call.input_tokens > 0)) throw new Error(`${model} has no complete call for ${c.id}.`);
      try {
        validateAnswers(call.answers, c.questions);
      } catch (e) {
        throw new Error(`${model}, ${c.id}: ${(e as Error).message}`);
      }
    }
    return run;
  });
  return { measured_at, runs: [before!, after!] };
}
