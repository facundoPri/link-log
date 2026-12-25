// Invented answers that exercise the comparison. They are derived from the labels plus a stable hash, so they say
// nothing about how jev-1.13.0 or jev-1.16.0 really answer.
import { stableHash } from "@linklog/browser-protocol";
import type { Answer } from "../../worker/ai/jev";
import type { Model, Run } from "./compare";
import { CASES } from "./dataset";

export const SCENARIOS = {
  perfect: "every answer is right and certain",
  same: "both models answer the same",
  lower: "same ranking, probabilities 15% lower: only the thresholds are off",
  worse: "15% of the answers are wrong",
};
export type Scenario = keyof typeof SCENARIOS;

const seed = (text: string) => parseInt(stableHash(text).slice(0, 8), 16) / 0xffffffff;
const spread = (keys: string[], chosen: string, p: number) =>
  Object.fromEntries(keys.map((k) => [k, k === chosen ? p : (1 - p) / (keys.length - 1)]));

export function simulate(model: Model, scenario: Scenario): Run {
  const calls: Run["calls"] = {};
  for (const c of CASES) {
    const answers: Record<string, Answer> = {};
    for (const [id, question] of Object.entries(c.questions)) {
      const u = scenario === "perfect" ? 0 : seed(`${c.id}/${id}`);
      const wrong = scenario === "worse" && seed(`${c.id}/${id}/wrong`) < 0.15;
      const scale = scenario === "lower" ? 0.85 : 1;
      const right = c.expected[id]!;
      if (question.type === "noul") {
        answers[id] = { type: "noul", noul: ((right as boolean) !== wrong ? 1 - 0.28 * u : 0.35 * u) * scale };
        continue;
      }
      const keys = Object.keys(question.criteria);
      const choice = keys[(keys.indexOf(String(right)) + Number(wrong)) % keys.length]!;
      const confidence = (1 - 0.3 * u) * scale;
      const probabilities = spread(keys, choice, confidence);
      answers[id] = question.type === "choice"
        ? { type: "choice", choice, confidence, probabilities }
        : { type: "score", score: Number(choice), confidence, probabilities, legend: {} };
    }
    calls[c.id] = {
      answers,
      latency_ms: Math.round(200 + 200 * seed(`${model}/${c.id}/latency`)),
      input_tokens: Math.ceil(JSON.stringify([c.state, c.questions]).length / 4),
    };
  }
  return { model, simulated: true, calls };
}
