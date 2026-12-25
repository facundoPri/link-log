import { isAPIError } from "better-auth/api";
import { createMiddleware } from "hono/factory";
import { reportError } from "../alerts";
import { findBySecret } from "../api-key-table";
import { isAdmin } from "../admin";
import { createAuth } from "../auth";
import { ConfigError, hostAllowed, readConfig } from "../config";
import { LIMITS, chargeOrThrow, type Limit, type QuotaCode } from "../limits";
import { json } from "../store";
import { HttpError, errorType, type AppContext, type AppEnv } from "./context";

let configErrorLogged = false;

/** Validates runtime config per request (fail closed) and binds a per-request auth instance. */
export const withConfig = createMiddleware<AppEnv>(async (c, next) => {
  let config;
  try {
    config = readConfig(c.env);
  } catch (error) {
    if (!configErrorLogged) {
      configErrorLogged = true;
      console.error(JSON.stringify({ event: "config_error", message: error instanceof ConfigError ? error.message : "invalid" }));
    }
    return json({ error: "Linklog is not configured. Authentication is unavailable." }, 503);
  }
  if (!hostAllowed(config, new URL(c.req.url))) return json({ error: "Host not allowed." }, 403);
  c.set("config", config);
  c.set("auth", createAuth(c.env, c.executionCtx, config));
  await next();
});

/**
 * Same-origin JSON for writes. Origin is required: the browser always sends it on these fetches,
 * and a cookie alone must never authorize a cross-site write.
 */
export const sameOriginWrites = createMiddleware<AppEnv>(async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    if (c.req.header("origin") !== c.get("config").baseURL) return json({ error: "Origin not allowed." }, 403);
    const site = c.req.header("sec-fetch-site");
    if (site && site !== "same-origin") return json({ error: "Origin not allowed." }, 403);
    if (!c.req.header("content-type")?.includes("application/json")) return json({ error: "JSON required." }, 415);
  }
  await next();
});

/**
 * Every private route: a valid D1 session becomes the request Principal. Only a missing, expired
 * or revoked session is 401 (the UI then shows sign-in). A lookup that failed (D1 outage, timeout)
 * says nothing about the session: 503, so the client keeps the user, the page and the extension.
 */
export const requireSession = createMiddleware<AppEnv>(async (c, next) => {
  let session;
  try {
    session = await c.get("auth").api.getSession({ headers: c.req.raw.headers });
  } catch (error) {
    // Better Auth answers 401 itself when the session vanished mid-refresh (concurrent revocation).
    if (!(isAPIError(error) && error.statusCode === 401)) {
      console.error(JSON.stringify({ event: "session_lookup_failed" }));
      c.executionCtx.waitUntil(reportError(c.env, { kind: "background", subject: "auth/session_lookup", error }));
      return json({ error: "Could not check your session. Try again.", code: "session-unavailable" }, 503);
    }
  }
  if (!session) return json({ error: "Sign in to continue." }, 401);
  c.set("principal", { kind: "session", userId: session.user.id, sessionId: session.session.id, admin: isAdmin(c.env, session.user) });
  await next();
});

/** Admin routes, behind `requireSession`: a user who is not an admin gets the 404 of a route that does not exist. */
export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  const principal = c.get("principal");
  if (principal.kind !== "session" || !principal.admin) return json({ error: "Not found." }, 404);
  await next();
});

export const MAX_BODY_BYTES = 2_100_000;

/**
 * Reads at most `max` bytes of the body (counted as bytes, not characters, and without trusting
 * Content-Length, which chunked requests omit); larger bodies stop reading and answer 413.
 */
export async function readBounded(request: Request, max: number) {
  return new TextDecoder().decode(await readBoundedBytes(request, max));
}

/** `readBounded`, as the exact bytes received (a signature covers those, not their decoding). */
export async function readBoundedBytes(request: Request, max: number) {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new HttpError(413, "Request too large.");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** A bounded JSON object body ({} for GET and HEAD). */
async function readJsonObject(c: AppContext): Promise<Record<string, unknown>> {
  if (c.req.method === "GET" || c.req.method === "HEAD") return {};
  if (Number(c.req.header("content-length") || 0) > MAX_BODY_BYTES) throw new HttpError(413, "Request too large.");
  const raw = await readBounded(c.req.raw, MAX_BODY_BYTES);
  let body: unknown;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch (error) {
    // The parser's position, when its message has one, points at the broken character.
    const position = /position (\d+)/.exec(error instanceof Error ? error.message : "")?.[1];
    throw new HttpError(400, `Body is not valid JSON${position ? ` (at position ${position})` : ""}.`);
  }
  if (!body || Array.isArray(body) || typeof body !== "object") throw new HttpError(400, "Send a JSON object as the body.");
  return body as Record<string, unknown>;
}

/** Requests with their own per-user limit instead of the write quota. */
const OWN_QUOTA: Record<string, { key: string; limit: Limit; code?: QuotaCode }> = {
  // A read sent as a POST, because its input does not fit a URL.
  "POST /api/links/lookup": { key: "lookups", limit: LIMITS.lookupsPerUser, code: "lookups" },
  "DELETE /api/account": { key: "account-delete", limit: LIMITS.accountDeletesPerUser },
};

/** Per-user write quota (shared by the private and the public API), then a bounded JSON object body. */
export const writeQuotaAndBody = createMiddleware<AppEnv>(async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const userId = c.get("principal").userId;
    const own = OWN_QUOTA[`${c.req.method} ${c.req.path}`];
    await chargeOrThrow(c.env.DB, [own
      ? { key: `${own.key}:${userId}`, limit: own.limit, cost: 1, code: own.code }
      : { key: `writes:${userId}`, limit: LIMITS.writesPerUser, cost: 1, code: "writes" }]);
  }
  c.set("body", await readJsonObject(c));
  await next();
});

/**
 * Public API: `Authorization: Bearer lk_…`, verified by the API key plugin, becomes an API key
 * Principal whose owner is the key's owner. Cookies are ignored. A missing, invalid or Revoked API
 * key is 401, logged to Workers Logs only (never the key itself). A failed lookup is 503, so the
 * integration retries instead of treating its key as dead.
 *
 * The plugin verifies first, so a valid key costs only the plugin's own read (and the write that
 * records its use) and an unknown key costs two reads. The plugin answers a failed read or update
 * like an unknown key (INVALID_API_KEY), so only then does one hashed read tell the two apart: no
 * such key is 401, a key that is still there means the plugin's read or update failed (503). A key
 * deleted meanwhile is gone for that read too: 401.
 */
export const requireApiKey = createMiddleware<AppEnv>(async (c, next) => {
  const key = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
  let verified;
  if (key) {
    try {
      verified = await c.get("auth").api.verifyApiKey({ body: { key } });
      if (!verified.valid && verified.error?.code === "INVALID_API_KEY" && (await findBySecret(c.env.DB, key))?.enabled) throw new Error("API key validation failed");
    } catch (error) {
      if (!isAPIError(error)) {
        console.error(JSON.stringify({ event: "api_key_lookup_failed", errorType: errorType(error) }));
        return json({ error: "Could not check the API key. Try again." }, 503);
      }
    }
  }
  if (!verified?.valid || !verified.key) {
    console.warn(JSON.stringify({ event: "api_key_rejected", reason: key ? "invalid" : "missing", method: c.req.method, path: c.req.path }));
    return json({ error: "A valid API key is required." }, 401);
  }
  c.set("principal", { kind: "apiKey", userId: verified.key.referenceId, keyId: verified.key.id, keyName: verified.key.name ?? "" });
  await next();
});
