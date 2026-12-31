import { isAPIError } from "better-auth/api";
import { Hono } from "hono";
import { newKey } from "../api-key-table";
import { HttpError, badRequest, ownerOf, type AppEnv } from "../http/context";
import { json } from "../store";

const ACCESS = ["read", "write"];

/**
 * Creates an API key that may search the library ("read"), save URLs to it ("write") or both. The plugin lets no
 * browser set permissions, so its own create route can only make keys that save; everything else about a key (list,
 * rename, revoke, enable, delete) goes through the plugin. Permissions never change after this: a key that should do
 * more is a new key. The answer is the plugin's, with the secret, shown this once.
 */
export const apiKeyRoutes = new Hono<AppEnv>().post("/api-keys", async (c) => {
  const { name, access } = c.get("body");
  if (!Array.isArray(access) || !access.length || new Set(access).size !== access.length || access.some((a) => !ACCESS.includes(a as string)))
    throw badRequest("`access` is a list with read, write or both.");
  if (typeof name !== "string" || !name.trim()) throw badRequest("Name the key.");
  try {
    return json(await c.get("auth").api.createApiKey({ body: newKey(ownerOf(c), name.trim(), access as string[]) }), 201);
  } catch (error) {
    if (isAPIError(error) && error.statusCode < 500) throw new HttpError(400, error.message);
    throw error;
  }
});
