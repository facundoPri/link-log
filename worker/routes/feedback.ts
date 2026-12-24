import { Hono } from "hono";
import { hasAdmin } from "../admin";
import { FEEDBACK_KINDS, FEEDBACK_STATUSES, MAX_ISSUE_TITLE, MAX_MESSAGE, MAX_NOTE, publicTextProblem, readContext, type PublicText } from "../../src/feedback";
import { listReports, readReport, storeReport, updateReport, type NewReport } from "../feedback";
import { publishForAuthor, publishReport } from "../feedback-issue";
import { githubTarget } from "../github-issues";
import { json } from "../store";
import { HttpError, badRequest, ownerOf, type AppContext, type AppEnv } from "../http/context";

/** Feedback is optional: a server without an admin has nobody to read it, so the routes answer 404 and the page hides it. */
function requireInbox(c: AppContext) {
  if (!hasAdmin(c.env)) throw new HttpError(404, "Not found.");
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Text of 1 to `max` characters, without the space around it. */
function textOf(value: unknown, max: number, what: string) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > max) throw badRequest(`${what} must have 1 to ${max} characters.`);
  return text;
}

function reportOf(body: Record<string, unknown>): NewReport {
  if (typeof body.id !== "string" || !UUID.test(body.id)) throw badRequest("id must be a UUID.");
  const kind = FEEDBACK_KINDS.find((k) => k === body.kind);
  if (!kind) throw badRequest(`kind must be one of ${FEEDBACK_KINDS.join(", ")}.`);
  return { id: body.id, kind, message: textOf(body.message, MAX_MESSAGE, "The message"), canContact: body.canContact === true, sensitive: body.sensitive === true, context: readContext(body.context) };
}

/** The text of a public issue, with the explicit agreement to publish it. */
function publicTextOf(value: unknown): PublicText {
  const { title, body, consent } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (consent !== true) throw badRequest("Publishing needs an explicit agreement: send consent as true.");
  const text = { title: textOf(title, MAX_ISSUE_TITLE, "The public title"), body: textOf(body, MAX_MESSAGE, "The public text") };
  const problem = publicTextProblem(text);
  if (problem) throw badRequest(problem);
  return text;
}

/** Sending feedback: any signed-in user. Reading it back is only for an admin (`adminFeedbackRoutes`). */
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

const statusOf = (value: unknown) => {
  const status = FEEDBACK_STATUSES.find((s) => s === value);
  if (!status) throw badRequest(`status must be one of ${FEEDBACK_STATUSES.join(", ")}.`);
  return status;
};

/** The inbox, mounted under `/api/admin` behind `requireAdmin`. */
export const adminFeedbackRoutes = new Hono<AppEnv>()
  .get("/feedback", async (c) => {
    const { status, cursor } = c.req.query();
    return json(await listReports(c.env.DB, status === undefined ? null : statusOf(status), cursor ?? null));
  })
  .patch("/feedback/:id", async (c) => {
    const { status, note, sensitive } = c.get("body");
    if (sensitive !== undefined && typeof sensitive !== "boolean") throw badRequest("sensitive must be true or false.");
    if (note !== undefined && (typeof note !== "string" || note.length > MAX_NOTE)) throw badRequest(`The note must have at most ${MAX_NOTE} characters.`);
    return json(await updateReport(c.env.DB, c.req.param("id"), { ...(status !== undefined && { status: statusOf(status) }), ...(note !== undefined && { note: note.trim() }), ...(sensitive !== undefined && { sensitive }) }));
  })
  .post("/feedback/:id/issue", async (c) => {
    const id = c.req.param("id"), text = publicTextOf(c.get("body"));
    const publishing = publishReport(c.env, id, { ...text, by: "admin" });
    c.executionCtx.waitUntil(publishing.catch(() => {}));
    await publishing;
    return json(await readReport(c.env.DB, id));
  });
