import { Hono } from "hono";
import { deleteOwnAccount } from "../delete-account";
import { HttpError, ownerOf, type AppEnv } from "../http/context";
import { json } from "../store";

/**
 * The signed-in user deletes their own account, for good. The body is only `{ email }`, the account's own address typed
 * as the confirmation; whose account it is comes from the session, so anything else in the body is refused.
 */
export const accountRoutes = new Hono<AppEnv>().delete("/account", async (c) => {
  const user = await c.env.DB.prepare('SELECT id,email FROM "user" WHERE id=?').bind(ownerOf(c)).first<{ id: string; email: string }>();
  // Another request deleted it after this one's session was checked.
  if (!user) throw new HttpError(401, "Sign in to continue.");
  const { email, ...rest } = c.get("body");
  if (Object.keys(rest).length) throw new HttpError(400, "Send only `email`: the account deleted is the one you are signed in to.");
  if (typeof email !== "string" || email.trim().toLowerCase() !== user.email.toLowerCase())
    throw new HttpError(400, "That isn’t the email of the account you’re signed in to.", "email-mismatch");

  // Finishes even if the browser leaves meanwhile.
  const deletion = deleteOwnAccount(c.env, c.get("config").secret, user);
  c.executionCtx.waitUntil(deletion.then((d) => d.cleanup, () => {}));
  const { slackNotRemoved } = await deletion;

  const response = json({ deleted: true, slackNotRemoved });
  // As a sign-out: the HTTP cache holds the last library read, and the cookie names a session that is gone.
  response.headers.set("Clear-Site-Data", '"cache"');
  const signedOut = await c.get("auth").api.signOut({ headers: c.req.raw.headers, returnHeaders: true }).catch(() => null);
  for (const cookie of signedOut?.headers.getSetCookie() ?? []) response.headers.append("Set-Cookie", cookie);
  return response;
});
