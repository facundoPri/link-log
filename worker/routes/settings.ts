import { Hono } from "hono";
import type { Settings } from "../../src/types";
import { json } from "../store";
import type { AppEnv } from "../http/context";

/** What the page needs to know about the signed-in user. `admin` only decides whether to show the link to `/admin`. */
export const settingsRoutes = new Hono<AppEnv>().get("/settings", (c) => {
  const principal = c.get("principal");
  const body: Settings = { admin: principal.kind === "session" && principal.admin };
  return json(body);
});
