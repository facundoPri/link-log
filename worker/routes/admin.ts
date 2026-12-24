import { Hono } from "hono";
import { json } from "../store";
import type { AppEnv } from "../http/context";

/**
 * Admin only, behind `requireAdmin`: what the service used and what it cost. It never answers with anything from a
 * user's library (titles, URLs, content, tags, lenses).
 */
export const adminRoutes = new Hono<AppEnv>().get("/usage", (c) => json({}));
