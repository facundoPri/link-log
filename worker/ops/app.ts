import { WorkerEntrypoint } from "cloudflare:workers";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { reportError } from "../alerts";
import { errorType } from "../http/context";
import { answerError } from "../http/errors";
import { crossSiteWrite, readJsonObject } from "../http/middleware";
import { protectiveHeaders } from "../http/protective-headers";
import { githubTarget } from "../github-issues";
import { json } from "../store";
import { signedInAt } from "./access";
import { opsConfig } from "./config";
import { opsRoutes } from "./routes";

/** Hono typing of the operations API. There is no user, session or library here, only the operator. */
export type OpsEnv = { Bindings: Env; Variables: { operator: string; origin: string; body: Record<string, unknown> } };

/** The way in: a token Access signed for somebody on OPERATOR_EMAILS. Checked on every request, so taking a person off the list is immediate. */
const requireOperator = createMiddleware<OpsEnv>(async (c, next) => {
  const config = opsConfig(c.env);
  if (!config) return json({ error: "Linklog operations is not configured." }, 503);
  let email;
  try {
    email = await signedInAt(config, c.req.header("cf-access-jwt-assertion"));
  } catch (error) {
    console.error(JSON.stringify({ event: "ops_access_keys_failed", errorType: errorType(error) }));
    c.executionCtx.waitUntil(reportError(c.env, { kind: "background", subject: "ops/access_keys", error }));
    return json({ error: "Could not check who you are. Try again." }, 503);
  }
  if (!email) return json({ error: "Sign in through Cloudflare Access to open Linklog operations." }, 401);
  if (!config.operators.includes(email)) {
    console.warn(JSON.stringify({ event: "ops_access_denied" }));
    return json({ error: "This account is not an operator of this Linklog server." }, 403);
  }
  c.set("operator", email);
  c.set("origin", config.origin);
  await next();
});

const boundedWrites = createMiddleware<OpsEnv>(async (c, next) => {
  const refused = crossSiteWrite(c.req, c.get("origin"));
  if (refused) return refused;
  c.set("body", await readJsonObject(c.req));
  await next();
});

/**
 * The operations API, under /api/ops. Nothing in the app mounts it: its only door is `Operations` below. It answers with
 * costs, reports and alerts, and never with what is in a user's library.
 */
export function createOpsApp() {
  const app = new Hono<OpsEnv>();
  app.use("*", protectiveHeaders, requireOperator, boundedWrites);
  app.get("/api/ops/session", (c) => json({ operator: c.get("operator"), publicRepo: githubTarget(c.env)?.repo ?? null }));
  app.route("/api/ops", opsRoutes);
  app.notFound(() => json({ error: "Not found." }, 404));
  app.onError(answerError);
  return app;
}
const app = createOpsApp();

/**
 * What the operations web's Worker (worker/ops/web.ts) is bound to. A named entrypoint has no address on the internet:
 * only a Worker of the same Cloudflare account that declares the binding calls it, and it reaches nothing but this API.
 * That Worker is not trusted with who is asking, though: every request is checked here again.
 */
export class Operations extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    return app.fetch(request, this.env, this.ctx);
  }
}
