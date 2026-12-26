import { Hono } from "hono";
import { FEEDBACK_KINDS, MAX_MESSAGE, readContext } from "../../src/feedback";
import { publicTextOf, storeReport, textOf, type NewReport } from "../feedback";
import { publishForAuthor } from "../feedback-issue";
import { githubTarget } from "../github-issues";
import { takesFeedback } from "../ops/config";
import { json } from "../store";
import { HttpError, badRequest, ownerOf, type AppContext, type AppEnv } from "../http/context";

/** Feedback is optional: without an inbox in use there is nobody to read it, so the routes answer 404 and the page hides it. */
function requireInbox(c: AppContext) {
  if (!takesFeedback(c.env)) throw new HttpError(404, "Not found.");
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function reportOf(body: Record<string, unknown>): NewReport {
  if (typeof body.id !== "string" || !UUID.test(body.id)) throw badRequest("id must be a UUID.");
  const kind = FEEDBACK_KINDS.find((k) => k === body.kind);
  if (!kind) throw badRequest(`kind must be one of ${FEEDBACK_KINDS.join(", ")}.`);
  return { id: body.id, kind, message: textOf(body.message, MAX_MESSAGE, "The message"), canContact: body.canContact === true, sensitive: body.sensitive === true, context: readContext(body.context) };
}

/** Sending feedback: any signed-in user. Reading it back is for the operators, elsewhere (worker/ops/feedback.ts). */
export const feedbackRoutes = new Hono<AppEnv>()
  .get("/feedback", (c) => {
    requireInbox(c);
    return json({ publicRepo: githubTarget(c.env)?.repo ?? null });
  })
  .post("/feedback", async (c) => {
    requireInbox(c);
    const body = c.get("body");
    const report = reportOf(body), text = body.issue === undefined ? null : publicTextOf(body.issue);
    if (text && report.sensitive) throw badRequest("A sensitive report can't be public.");
    const stored = await storeReport(c.env.DB, ownerOf(c), report);
    // Finished even if the page is closed meanwhile, so the outcome is always stored.
    const publishing = text && publishForAuthor(c.env, ownerOf(c), report.id, text);
    if (publishing) c.executionCtx.waitUntil(publishing.catch(() => {}));
    const issue = await publishing;
    return json({ id: report.id, issue }, stored ? 201 : 200);
  });
