import { JevFailure, lensAnswer, lensQuestions, type JevResult } from "../ai/jev";
import { evaluateWithJev, readSaved } from "./jev-step";
import { capTranscript, LOOKUPS_LIMITED, videoOf, youtubeTranscript } from "../browser-transcript";
import { LimitError } from "../limits";
import type { Answer } from "../../src/types";
import type { BrowserJobContext, BrowserJobHandler, BrowserTargetRow } from "./index";

type CaptureMeta = {
  source: "dom" | "metadata";
  capturedAt: string;
  completeness: "complete" | "partial";
  reasons: string[];
  facts: { key: string; label: string; value: string }[];
  description: string;
  siteName: string;
};

type Browser = Pick<BrowserJobContext, "env" | "job" | "target" | "config">;

/** A browser capture, only for the account that owns its request. */
export const loadTarget = (db: D1Database, targetId: string, userId: string) =>
  db.prepare(
    "SELECT bt.id,bt.request_id,bt.target_key,bt.url,bt.title,bt.capture_key,bt.capture_meta FROM browser_targets bt JOIN browser_requests r ON r.request_id=bt.request_id WHERE bt.id=? AND r.user_id=?",
  ).bind(targetId, userId).first<BrowserTargetRow>();

/** What Jev evaluates for a browser tab. Reads the saved snapshot; never calls the provider. */
export async function browserInput({ env, job, target, config }: Browser) {
  const lens = config.lens;
  if (!lens) throw new JevFailure("before_call", "before_call", "The evaluation has no lens definition.");
  const content = await readSaved(env, target.capture_key, "The page snapshot is no longer available. Evaluate the tab again.");
  const meta = JSON.parse(target.capture_meta) as CaptureMeta;
  // A YouTube tab's page has no transcript. The server reads it, from cache when the preview already did.
  const videoId = videoOf(target.url);
  // Past the user's quota the tab is still evaluated, saying why it has no transcript.
  const transcript = videoId
    ? await youtubeTranscript(env, job.user_id, videoId).catch((e: unknown) => {
        if (e instanceof LimitError) return { text: "", issues: [LOOKUPS_LIMITED] };
        throw e;
      })
    : null;
  const limitations = [...meta.reasons, ...(transcript?.issues ?? [])];
  return {
    state: {
      url: target.url,
      title: target.title,
      description: meta.description || undefined,
      site: meta.siteName || undefined,
      // Provenance travels with the evidence so partial captures are not read as complete.
      source:
        meta.source === "metadata"
          ? "Only the tab title and URL"
          : "Text read from the page as loaded in the user's browser",
      completeness: meta.completeness,
      limitations: limitations.length ? limitations : undefined,
      facts: meta.facts.length
        ? Object.fromEntries(meta.facts.map((f) => [f.label, f.value]))
        : undefined,
      content,
      ...(transcript?.text ? { transcript: capTranscript(transcript.text), transcriptSource: "Transcript fetched by Linklog from YouTube" } : {}),
    },
    questions: lensQuestions(lens),
  };
}

/** The writes that publish a tab's answer. Each is fenced on the job still running. */
export function browserSave({ env, job, target, config }: Browser, result: JevResult) {
  let answer: Answer = lensAnswer(config.lens!, result.answers);
  // Autogroup options are opaque Jev keys; hand back the page's destination keys.
  if (answer.type === "choice" && config.destinations) {
    const map = config.destinations;
    answer = {
      ...answer,
      choice: map[answer.choice] ?? answer.choice,
      probabilities: Object.fromEntries(
        Object.entries(answer.probabilities).map(([k, v]) => [map[k] ?? k, v]),
      ),
    };
  }
  const now = new Date().toISOString();
  return [
    env.DB.prepare(
      "UPDATE browser_targets SET answer=?,model=?,evaluated_at=? WHERE id=? AND EXISTS (SELECT 1 FROM jobs WHERE id=? AND status='running')",
    ).bind(JSON.stringify(answer), result.model, now, target.id, job.id),
    env.DB.prepare("UPDATE jobs SET result=? WHERE id=? AND status='running'").bind(
      JSON.stringify({ answer, model: result.model }),
      job.id,
    ),
  ];
}

/** The snapshot is temporary: drop it as soon as the evaluation no longer needs it. Safe to repeat. */
export async function dropSnapshot(env: Env, target: Pick<BrowserTargetRow, "id" | "capture_key">) {
  if (target.capture_key) await env.CONTENT.delete(target.capture_key);
  await env.DB.prepare("UPDATE browser_targets SET capture_key=NULL WHERE id=?").bind(target.id).run();
}

/** Evaluates an ephemeral browser capture. Never reads or writes `links`. */
export const browserEvaluationHandler: BrowserJobHandler = {
  pool: () => "jev",
  async run(ctx) {
    const { env, step, job, target } = ctx;
    const result = await evaluateWithJev(env, step, { ...job, link_id: null }, () => browserInput(ctx));
    await step.do("save-evaluation", async () => {
      await env.DB.batch(browserSave(ctx, result));
    });
    await step.do("drop-snapshot", () => dropSnapshot(env, target));
  },
};
