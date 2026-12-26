import type { Context } from "hono";
import { reportError } from "../alerts";
import { NothingToRun } from "../jobs";
import { LimitError } from "../limits";
import { PlanLimitError } from "../quotas";
import { json } from "../store";
import { HttpError } from "./context";

/**
 * The answer to an error a route threw. Only deliberate errors (HttpError, LimitError) reach the client with their
 * message. Anything else is a server fault: a generic 500, logged by type only (messages can quote stored data).
 */
export function answerError<E extends { Bindings: Env }>(error: Error, c: Context<E>): Response {
  if (error instanceof NothingToRun) return json({ error: error.message, skipped: error.skipped }, 400);
  if (error instanceof PlanLimitError) return json({ error: error.message, code: error.code, limit: error.limit }, error.status);
  const report = () => c.executionCtx.waitUntil(reportError(c.env, { kind: "request", subject: `${c.req.method} ${c.req.routePath}`, error }));
  // A service we depend on (Slack) did not answer: the user gets its message, and it is a fault all the same.
  if (error instanceof HttpError && error.status >= 500) report();
  if (error instanceof HttpError) return json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, error.status);
  if (error instanceof LimitError) {
    const res = json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, 429);
    if (error.retryAfter) res.headers.set("Retry-After", String(error.retryAfter));
    return res;
  }
  report();
  const message = error instanceof Error ? error.message : "";
  if (/D1_|SQLITE|constraint|owner|cross-owner/i.test(message)) {
    console.error("Database operation failed");
    return json({ error: "Could not save. Try again." }, 500);
  }
  console.error(JSON.stringify({ event: "unhandled_error", type: error instanceof Error ? error.name : typeof error, method: c.req.method, route: c.req.routePath }));
  return json({ error: "Something went wrong. Try again." }, 500);
}
