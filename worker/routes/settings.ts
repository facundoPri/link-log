import { Hono } from "hono";
import type { Settings } from "../../src/types";
import { creemConfig } from "../creem";
import { json } from "../store";
import type { AppEnv } from "../http/context";

/** What the page needs to know about the server: `payments`, whether the search finds the subscription. */
export const settingsRoutes = new Hono<AppEnv>().get("/settings", (c) => {
  const body: Settings = creemConfig(c.env) ? { payments: true } : {};
  return json(body);
});
