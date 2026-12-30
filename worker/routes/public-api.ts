import { Hono } from "hono";
import { json } from "../store";
import { NO_LINK, submitUrls } from "../submit-urls";
import { apiKeyOf, type AppEnv } from "../http/context";

/** Public API (POST /api/v1/links), behind requireApiKey. What it takes and answers is submitUrls'; no valid URL at all is 400. */
export const publicApiRoutes = new Hono<AppEnv>().post("/links", async (c) => {
  const submitted = await submitUrls(c.env, apiKeyOf(c), c.get("body").urls);
  // Every URL failing to save after being accepted still answers 202, as it always did.
  if (!submitted.results.length && submitted.rejected.every((r) => r.error !== "Could not save the link."))
    return json({ error: NO_LINK, rejected: submitted.rejected }, 400);
  return json(submitted, 202);
});
