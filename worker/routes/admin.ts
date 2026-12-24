import { Hono } from "hono";
import { adminUsage } from "../admin-usage";
import { json } from "../store";
import { alertRoutes } from "./alerts";
import { badRequest, type AppEnv } from "../http/context";
import { adminFeedbackRoutes } from "./feedback";

const MAX_DAYS = 92;
const DAY_MS = 86_400_000;
/** The start of a UTC day written `2026-12-01`, in milliseconds; NaN for anything else, `2026-02-30` included. */
const dayStart = (day = "") => {
  const start = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(day) : NaN;
  return start && new Date(start).toISOString().startsWith(day) ? start : NaN;
};

/**
 * Everything under `/api/admin`, already behind `requireAdmin` (worker/http/app.ts). An answer never carries what is
 * in a user's library: titles, URLs, content, tags or lenses.
 */
export const adminRoutes = new Hono<AppEnv>().route("/alerts", alertRoutes).get("/usage", async (c) => {
  const { from, to } = c.req.query();
  const days = (dayStart(to) - dayStart(from)) / DAY_MS + 1;
  if (!(days >= 1 && days <= MAX_DAYS))
    throw badRequest(`Send \`from\` and \`to\` as days (2026-12-01), at most ${MAX_DAYS} days in all.`);
  return json(await adminUsage(c.env.DB, from!, to!));
});
adminRoutes.route("/", adminFeedbackRoutes);
