import { createMiddleware } from "hono/factory";
import type { AppEnv } from "./context";

/**
 * Protective headers on every API answer, errors included. The static files get theirs from src/_headers. The policy
 * does not limit what an answer may load, because Better Auth can answer with a small HTML page of its own.
 */
export const protectiveHeaders = createMiddleware<AppEnv>(async (c, next) => {
  await next();
  c.header("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'none'; object-src 'none'");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  c.header("Referrer-Policy", "strict-origin-when-cross-origin");
});
