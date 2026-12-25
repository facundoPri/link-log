import { Hono } from "hono";
import { reportError } from "../alerts";
import { AUTH_BASE_PATH } from "../auth";
import { NothingToRun } from "../jobs";
import { LimitError } from "../limits";
import { PlanLimitError } from "../quotas";
import { json } from "../store";
import { accountRoutes } from "../routes/account";
import { activityRoutes } from "../routes/activity";
import { adminRoutes } from "../routes/admin";
import { browserRoutes } from "../routes/browser";
import { feedbackRoutes } from "../routes/feedback";
import { linkRoutes } from "../routes/links";
import { paymentEventRoutes, paymentRoutes } from "../routes/payments";
import { publicApiRoutes } from "../routes/public-api";
import { slackConnectRoutes, slackEventRoutes } from "../routes/slack";
import { taxonomyRoutes } from "../routes/taxonomy";
import { usageSummaryRoutes } from "../routes/usage-summary";
import { settingsRoutes } from "../routes/settings";
import { freePlanNotice } from "../free-plan-simulation";
import { HttpError, type AppEnv } from "./context";
import { requireAdmin, requireApiKey, requireSession, sameOriginWrites, withConfig, writeQuotaAndBody } from "./middleware";
import { protectiveHeaders } from "./protective-headers";

const PUBLIC_API_BASE_PATH = "/api/v1";

/**
 * HTTP layer. Every /api answer gets the protective headers, a refusal below included. Order matters:
 *  1. /api/* validates config (fail closed) and the host, and binds a per-request auth instance.
 *  2. Better Auth gets the untouched Request for /api/auth/* (its own methods, bodies, callbacks
 *     and CSRF/origin checks) before any app middleware or body parsing. /api/sign-in-methods is public too.
 *  3. /api/v1/* is the public API: a verified Bearer API key, the same per-user write quota as the
 *     private API and a bounded JSON body, then its routes; anything else under it is 404, never
 *     the private group.
 *  4. POST /api/slack/events is Slack's and POST /api/payments/events is Creem's: a valid signature of theirs over the
 *     raw body, no session or API key.
 *  5. Everything else under /api is private by default: same-origin JSON writes, a valid session,
 *     the per-user write quota and a bounded JSON body, then the route modules. Ownership is
 *     enforced again in every query (see worker/store.ts and the routes). /admin/* also needs an
 *     admin (`requireAdmin`); to anyone else it answers like a route that does not exist.
 *  6. Non-API paths are static assets (the public SPA shell; no library data).
 */
export function createApp() {
  const app = new Hono<AppEnv>();
  app.use("/api/*", protectiveHeaders, withConfig);
  app.on(["GET", "POST"], `${AUTH_BASE_PATH}/*`, async (c) => {
    try {
      const response = await c.get("auth").handler(c.req.raw);
      // The reads revalidate (private, no-cache), so the browser's HTTP cache holds the last library, counts and jobs:
      // a completed sign-out empties it, so the next person on this profile cannot read them from disk.
      if (response.ok && c.req.path === `${AUTH_BASE_PATH}/sign-out`) {
        const headers = new Headers(response.headers);
        headers.set("Clear-Site-Data", '"cache"');
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
      }
      return response;
    } catch (error) {
      console.error(JSON.stringify({ event: "auth_handler_error" }));
      c.executionCtx.waitUntil(reportError(c.env, { kind: "background", subject: "auth/handler", error }));
      return json({ error: "Authentication failed. Try again." }, 500);
    }
  });
  app.all(`${AUTH_BASE_PATH}/*`, () => json({ error: "Method not allowed." }, 405));
  // What the sign-in screen offers besides email, and in a local simulation the Free plan's notice. Public: it is read before anyone signs in.
  app.get("/api/sign-in-methods", (c) => json({ google: !!c.get("config").google, freePlan: freePlanNotice(c.env) ?? undefined }));

  // Public API: an API key reaches only these routes, and only these accept one. No cookie or
  // same-origin checks and no CORS headers (pages on other sites cannot read the responses).
  const publicApi = new Hono<AppEnv>();
  publicApi.use("*", requireApiKey, writeQuotaAndBody);
  publicApi.route("/", publicApiRoutes);
  publicApi.all("*", () => json({ error: "Not found." }, 404));
  app.route(PUBLIC_API_BASE_PATH, publicApi);

  app.route("/api", slackEventRoutes);
  app.route("/api", paymentEventRoutes);

  const privateApi = new Hono<AppEnv>();
  privateApi.use("*", sameOriginWrites, requireSession, writeQuotaAndBody);
  privateApi.use("/admin/*", requireAdmin);
  privateApi.route("/admin", adminRoutes);
  privateApi.route("/", linkRoutes);
  privateApi.route("/", taxonomyRoutes);
  privateApi.route("/", activityRoutes);
  privateApi.route("/", browserRoutes);
  privateApi.route("/", usageSummaryRoutes);
  privateApi.route("/", settingsRoutes);
  privateApi.route("/", accountRoutes);
  privateApi.route("/", feedbackRoutes);
  privateApi.route("/", slackConnectRoutes);
  privateApi.route("/", paymentRoutes);
  privateApi.notFound(() => json({ error: "Not found." }, 404));
  app.route("/api", privateApi);

  app.all("/api/*", () => json({ error: "Not found." }, 404));
  app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

  // Only deliberate errors (HttpError, LimitError) reach the client with their message. Anything
  // else is a server fault: a generic 500, logged by type only (messages can quote stored data).
  app.onError((error, c) => {
    if (error instanceof NothingToRun) return json({ error: error.message, skipped: error.skipped }, 400);
    if (error instanceof PlanLimitError) return json({ error: error.message, code: error.code, limit: error.limit }, error.status);
    const report = () => c.executionCtx.waitUntil(reportError(c.env, { kind: "request", subject: `${c.req.method} ${c.req.routePath}`, error }));
    // A service we depend on (Slack) did not answer: the user gets its message, and it is a fault all the same.
    if (error instanceof HttpError && error.status >= 500) report();
    if (error instanceof HttpError) return json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, error.status);
    if (error instanceof LimitError) {
      const res = json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, 429);
      if (error.retryAfter) res.headers.set("Retry-After", String(error.retryAfter));
      return res;
    }
    report();
    const message = error instanceof Error ? error.message : "";
    if (/D1_|SQLITE|constraint|owner|cross-owner/i.test(message)) {
      console.error("Database operation failed");
      return json({ error: "Could not save. Try again." }, 500);
    }
    console.error(JSON.stringify({ event: "unhandled_error", type: error instanceof Error ? error.name : typeof error, method: c.req.method, route: c.req.routePath }));
    return json({ error: "Something went wrong. Try again." }, 500);
  });
  return app;
}
