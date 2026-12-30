import { Hono } from "hono";
import { reportError } from "../alerts";
import { AUTH_BASE_PATH } from "../auth";
import { json } from "../store";
import { accountRoutes } from "../routes/account";
import { activityRoutes } from "../routes/activity";
import { browserRoutes } from "../routes/browser";
import { feedbackRoutes } from "../routes/feedback";
import { apiKeyRoutes } from "../routes/api-keys";
import { linkRoutes } from "../routes/links";
import { mcpRoutes } from "../routes/mcp";
import { paymentEventRoutes, paymentRoutes } from "../routes/payments";
import { publicApiRoutes } from "../routes/public-api";
import { slackConnectRoutes, slackEventRoutes } from "../routes/slack";
import { taxonomyRoutes } from "../routes/taxonomy";
import { usageSummaryRoutes } from "../routes/usage-summary";
import { settingsRoutes } from "../routes/settings";
import { freePlanNotice } from "../free-plan-simulation";
import type { AppEnv } from "./context";
import { answerError } from "./errors";
import { requireApiKey, requireSession, requireWriteAccess, sameOriginWrites, withConfig, writeQuotaAndBody } from "./middleware";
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
 *     /api/mcp takes the same keys, with a limit of its own, and lets assistants search too if the key may.
 *  4. POST /api/slack/events is Slack's and POST /api/payments/events is Creem's: a valid signature of theirs over the
 *     raw body, no session or API key.
 *  5. Everything else under /api is private by default: same-origin JSON writes, a valid session,
 *     the per-user write quota and a bounded JSON body, then the route modules. Ownership is
 *     enforced again in every query (see worker/store.ts and the routes). Running the service is not here:
 *     that API has its own entrypoint, out of the internet's reach (worker/ops/app.ts).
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
  publicApi.use("*", requireApiKey, requireWriteAccess, writeQuotaAndBody);
  publicApi.route("/", publicApiRoutes);
  publicApi.all("*", () => json({ error: "Not found." }, 404));
  app.route(PUBLIC_API_BASE_PATH, publicApi);

  app.route("/api", mcpRoutes);
  app.route("/api", slackEventRoutes);
  app.route("/api", paymentEventRoutes);

  const privateApi = new Hono<AppEnv>();
  privateApi.use("*", sameOriginWrites, requireSession, writeQuotaAndBody);
  privateApi.route("/", linkRoutes);
  privateApi.route("/", taxonomyRoutes);
  privateApi.route("/", activityRoutes);
  privateApi.route("/", browserRoutes);
  privateApi.route("/", usageSummaryRoutes);
  privateApi.route("/", settingsRoutes);
  privateApi.route("/", accountRoutes);
  privateApi.route("/", apiKeyRoutes);
  privateApi.route("/", feedbackRoutes);
  privateApi.route("/", slackConnectRoutes);
  privateApi.route("/", paymentRoutes);
  privateApi.notFound(() => json({ error: "Not found." }, 404));
  app.route("/api", privateApi);

  app.all("/api/*", () => json({ error: "Not found." }, 404));
  app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

  app.onError(answerError);
  return app;
}
