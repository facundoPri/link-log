import type { Context } from "hono";
import type { Auth } from "../auth";
import type { AppConfig } from "../config";

/**
 * Who is calling. Resolved on the server, never from the request body: the session cookie on the
 * private API, a verified API key (its owner, id and name) on the public API.
 */
export type Principal =
  | { kind: "session"; userId: string; sessionId: string }
  | { kind: "apiKey"; userId: string; keyId: string; keyName: string; can: KeyAccess };
/** What an API key may do: search its owner's library, save URLs to it, or both. */
export type KeyAccess = { read: boolean; write: boolean };

/** Hono typing shared by every module: Worker bindings plus per-request variables. */
export type AppEnv = {
  Bindings: Env;
  Variables: {
    config: AppConfig;
    /** Per-request Better Auth instance bound to this request's env and ExecutionContext. */
    auth: Auth;
    principal: Principal;
    /** Parsed JSON object for writes on private routes ({} for GET). */
    body: Record<string, unknown>;
  };
};
export type AppContext = Context<AppEnv>;

export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 405 | 409 | 413 | 415 | 429 | 500 | 502 | 503,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}
/** Invalid input from the caller: its message is shown to the user. Any other error answers 500. */
export const badRequest = (message: string) => new HttpError(400, message);
// Foreign, legacy (unassigned) and deleted IDs all answer the same way: existence is not revealed.
export const notFound = (what = "link") => new HttpError(404, `The ${what} no longer exists.`);

/** Owner of the request; only available behind requireSession or requireApiKey. */
export const ownerOf = (c: AppContext) => c.get("principal").userId;

/** The verified API key behind a public API request; anything else is not authenticated for it. */
export function apiKeyOf(c: AppContext) {
  const principal = c.get("principal");
  if (principal.kind !== "apiKey") throw new HttpError(401, "A valid API key is required.");
  return principal;
}

/**
 * What kind of failure, for a log line: the error name plus a D1 code (`D1_ERROR`) if its message
 * starts with one. Never the message, which can quote stored data or key material (see onError).
 */
export function errorType(error: unknown) {
  if (!(error instanceof Error)) return typeof error;
  const code = /^D1_[A-Z_]+/.exec(error.message)?.[0];
  return code ? `${error.name} ${code}` : error.name;
}
