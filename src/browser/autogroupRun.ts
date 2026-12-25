import type { EvaluationRequest, EvaluationStatus } from "@linklog/browser-protocol";
import { planLimitText, planRefusal } from "../lib/link-limit";
import type { SessionRun } from "../sessionRuns";
import { plural } from "../lib/format";
import type { PlanLimit, PlanUsage } from "../types";
import { OfflineError } from "./api";

export type Suggestion = { key: string | null; confidence: number | null; error?: string };
/** `stopped`: why the last tabs were not asked about, when others were. */
export type AutogroupAnswers = { suggestions: Map<string, Suggestion>; stopped?: string };

type Reply = { status: number; data: EvaluationStatus & { error?: string }; retryAfter?: number };

/** Why a run could not start or go on. `usage`: a plan's limit, which Settings > Usage explains. It is the one of lens evaluations, so the text says that first. */
export function whyStopped(error: unknown) {
  const limit = planLimitText(error);
  return limit ? { text: `Autogroup uses one lens evaluation per tab. ${limit.description}`, usage: true } : { text: (error as Error).message, usage: false };
}
/** A refusal as an error, with what `planLimitText` reads. */
const refused = (reply: object, message = "Autogroup failed.") => Object.assign(new Error(message), reply);

const FINAL_STATES = ["done", "failed", "expired", "acked"];
const none = (error: string): Suggestion => ({ key: null, confidence: null, error });

/**
 * Asks Jev for a group for each tab, in as many requests as `parts`, and waits for the answers, by target key.
 *
 * Each tab uses a lens evaluation of the plan. So a run that doesn't fit is refused before its first request, a request
 * whose answer was lost is sent again under the same id, which never counts twice, and once some tabs were asked about
 * their answers are always handed back, whatever happens to the rest. It throws only when no tab was.
 */
export async function askForGroups(
  parts: EvaluationRequest[],
  { post, status, ack, abandon, plan, run, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }: {
    post: (body: EvaluationRequest) => Promise<Reply>;
    status: (requestId: string) => Promise<Reply>;
    ack: (requestId: string, targetKeys: string[]) => Promise<unknown>;
    /** Cancels what it can of a request that nobody confirmed. Never fails. */
    abandon: (requestId: string, targetKeys: string[]) => Promise<unknown>;
    /** The plan as it is now, or undefined when it has no limits or can't be read: the server decides then. */
    plan: () => Promise<PlanUsage | undefined>;
    run: SessionRun;
    wait?: (ms: number) => Promise<unknown>;
  },
): Promise<AutogroupAnswers> {
  const suggestions = new Map<string, Suggestion>();
  /** The tabs of each request whose answers are still to come. */
  const open = new Map<string, string[]>();
  let stopped: string | undefined;

  /** The same request id each time: the server answers with the work it already accepted. */
  const send = async (body: EvaluationRequest) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await post(body);
      } catch (error) {
        if (!(error instanceof OfflineError)) throw error;
        if (attempt < 3 && !run.cancelled) {
          await wait(1000 * 2 ** attempt);
          if (!run.cancelled) continue;
        }
        // It may have been accepted all the same, and nobody would see its answers.
        await abandon(body.requestId, body.targets.map((t) => t.targetKey));
        throw error;
      }
    }
  };

  try {
    // One request is refused whole by the server. Several are not, so their total is checked first.
    if (parts.length > 1) {
      const refusal = planRefusal(await plan(), "lenses", parts.reduce((n, p) => n + p.targets.length, 0));
      if (refusal) throw refused(refusal);
    }
    for (const [i, body] of parts.entries()) {
      const rest = parts.slice(i).flatMap((p) => p.targets.map((t) => t.targetKey));
      if (run.cancelled) {
        for (const key of rest) suggestions.set(key, none("Cancelled"));
        break;
      }
      try {
        const reply = await send(body), { data } = reply;
        if (reply.status >= 400) throw refused(reply, data.error);
        open.set(body.requestId, body.targets.map((t) => t.targetKey));
        run.add(data.batchId);
      } catch (error) {
        if (!open.size) throw error;
        // The refusal is about one request: what is left of the run is what didn't fit.
        const limit = (error as { data?: { limit?: PlanLimit } }).data?.limit;
        if (limit) limit.needed = rest.length;
        const lost = error instanceof OfflineError;
        const verb = lost ? (rest.length === 1 ? "has no answer" : "have no answer") : rest.length === 1 ? "was not asked about" : "were not asked about";
        stopped = `${plural(rest.length, "tab")} ${verb}. ${whyStopped(Object.assign(error as Error, { started: true })).text}`;
        for (const key of rest) suggestions.set(key, none(lost ? "No answer" : "Not asked"));
        break;
      }
    }
  } finally {
    run.end();
  }

  for (let i = 0; i < 180 && open.size; i++) {
    for (const [requestId, keys] of [...open]) {
      // The network can fail for a moment: the answers are kept by the server until they are confirmed.
      const res = await status(requestId).catch((error) => {
        if (error instanceof OfflineError) return null;
        throw error;
      });
      if (res?.status !== 200) continue;
      const finished = res.data.targets.filter((t) => FINAL_STATES.includes(t.state));
      for (const t of finished)
        suggestions.set(
          t.targetKey,
          t.state === "done" && t.answer?.type === "choice"
            ? { key: t.answer.choice === "none" ? null : t.answer.choice, confidence: t.answer.confidence }
            : none(t.error ?? "No suggestion."),
        );
      if (finished.length < keys.length) continue;
      await ack(requestId, keys);
      open.delete(requestId);
    }
    if (open.size) await wait(1000);
  }
  if (open.size) {
    // Nobody will see the answers still to come, so the tabs that didn't start are cancelled and use nothing.
    run.cancel();
    if (!suggestions.size) throw new Error("Autogroup is taking too long. Check Activity.");
    for (const key of [...open.values()].flat()) if (!suggestions.has(key)) suggestions.set(key, none("No answer in time"));
  }
  return { suggestions, stopped };
}
