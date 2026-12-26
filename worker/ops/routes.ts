import { Hono } from "hono";
import { badRequest } from "../http/context";
import { json } from "../store";
import { alertRoutes } from "./alerts";
import type { OpsEnv } from "./app";
import { inboxRoutes } from "./feedback";
import { usageReport } from "./usage";

const MAX_DAYS = 92;
const DAY_MS = 86_400_000;
/** The start of a UTC day written `2026-12-01`, in milliseconds; NaN for anything else, `2026-02-30` included. */
const dayStart = (day = "") => {
  const start = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day) : NaN;
  return start && new Date(start).toISOString().startsWith(day) ? start : NaN;
};

/**
 * Everything under `/api/ops`, already behind the operator check (worker/ops/app.ts). An answer never carries what is in
 * a user's library: titles, URLs, content, tags or lenses.
 */
export const opsRoutes = new Hono<OpsEnv>().route("/alerts", alertRoutes).route("/feedback", inboxRoutes).get("/usage", async (c) => {
  const { from, to } = c.req.query();
  const days = (dayStart(to) - dayStart(from)) / DAY_MS + 1;
  if (!(days >= 1 && days <= MAX_DAYS))
    throw badRequest(`Send \`from\` and \`to\` as days (2026-12-01), at most ${MAX_DAYS} days in all.`);
  return json(await usageReport(c.env.DB, from!, to!));
});
