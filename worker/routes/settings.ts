import { Hono } from "hono";
import type { Settings } from "../../src/types";
import { json } from "../store";
import { badRequest, ownerOf, type AppContext, type AppEnv } from "../http/context";

const SHOW_COSTS = "show_costs";
const isAdminSession = (c: AppContext) => {
  const principal = c.get("principal");
  return principal.kind === "session" && principal.admin;
};

/**
 * The owner's display settings, kept in `user_settings` next to the library id. A missing row means the
 * default, so a setting needs no migration and existing users start with it off.
 */
export const settingsRoutes = new Hono<AppEnv>()
  .get("/settings", async (c) => {
    const row = await c.env.DB.prepare("SELECT value FROM user_settings WHERE user_id=? AND key=?").bind(ownerOf(c), SHOW_COSTS).first<{ value: string }>();
    const body: Settings = { showCosts: row?.value === "1", admin: isAdminSession(c) };
    return json(body);
  })
  .put("/settings", async (c) => {
    const { showCosts } = c.get("body");
    if (typeof showCosts !== "boolean") throw badRequest("showCosts must be true or false.");
    await c.env.DB.prepare(
      "INSERT INTO user_settings(user_id,key,value,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    ).bind(ownerOf(c), SHOW_COSTS, showCosts ? "1" : "0", new Date().toISOString()).run();
    const body: Settings = { showCosts, admin: isAdminSession(c) };
    return json(body);
  });
