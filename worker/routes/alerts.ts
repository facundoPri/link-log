import { Hono } from "hono";
import { alertStream, readFeed, resolveAlert } from "../alerts";
import { HttpError, badRequest, notFound, type AppEnv } from "../http/context";
import { json } from "../store";

/** The error feed, mounted under `/api/admin/alerts` behind `requireAdmin`. */
export const alertRoutes = new Hono<AppEnv>()
  .get("/", async (c) => json(await readFeed(c.env.DB)))
  .get("/stream", (c) => {
    const after = c.req.header("last-event-id") ?? c.req.query("after") ?? "0";
    if (!/^\d{1,15}$/.test(after)) throw badRequest("Invalid cursor.");
    return new Response(alertStream(c.env.DB, Number(after)), {
      headers: { "content-type": "text/event-stream", "cache-control": "no-store, no-transform" },
    });
  })
  .post("/resolve", async (c) => {
    const { id, episode } = c.get("body");
    if (typeof id !== "string" || !Number.isInteger(episode)) throw badRequest("Send the alert's id and episode.");
    const resolved = await resolveAlert(c.env.DB, id, episode as number);
    if (resolved) return json(resolved);
    if (!(await c.env.DB.prepare("SELECT 1 FROM alerts WHERE id=?").bind(id).first())) throw notFound("alert");
    throw new HttpError(409, "This alert changed meanwhile. Check it again.");
  });
