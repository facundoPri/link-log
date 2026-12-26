import { Hono } from "hono";
import { FEEDBACK_STATUSES, MAX_NOTE } from "../../src/feedback";
import { listReports, publicTextOf, readReport, updateReport } from "../feedback";
import { publishReport } from "../feedback-issue";
import { badRequest } from "../http/context";
import { json } from "../store";
import type { OpsEnv } from "./app";

const statusOf = (value: unknown) => {
  const status = FEEDBACK_STATUSES.find((s) => s === value);
  if (!status) throw badRequest(`status must be one of ${FEEDBACK_STATUSES.join(", ")}.`);
  return status;
};

/** The inbox, mounted under `/api/ops/feedback`. */
export const inboxRoutes = new Hono<OpsEnv>()
  .get("/", async (c) => {
    const { status, cursor } = c.req.query();
    return json(await listReports(c.env.DB, status === undefined ? null : statusOf(status), cursor ?? null));
  })
  .patch("/:id", async (c) => {
    const { status, note, sensitive } = c.get("body");
    if (sensitive !== undefined && typeof sensitive !== "boolean") throw badRequest("sensitive must be true or false.");
    if (note !== undefined && (typeof note !== "string" || note.length > MAX_NOTE)) throw badRequest(`The note must have at most ${MAX_NOTE} characters.`);
    return json(await updateReport(c.env.DB, c.req.param("id"), { ...(status !== undefined && { status: statusOf(status) }), ...(note !== undefined && { note: note.trim() }), ...(sensitive !== undefined && { sensitive }) }));
  })
  .post("/:id/issue", async (c) => {
    const id = c.req.param("id"), text = publicTextOf(c.get("body"));
    const publishing = publishReport(c.env, id, { ...text, by: "admin" });
    c.executionCtx.waitUntil(publishing.catch(() => {}));
    await publishing;
    return json(await readReport(c.env.DB, id));
  });
