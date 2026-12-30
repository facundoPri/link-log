import { apiKey } from "@better-auth/api-key";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from "better-auth/api";
import { magicLink } from "better-auth/plugins/magic-link";
import { isLocalEnv, readConfig, type AppConfig } from "./config";
import { createMailer } from "./email";
import { errorDetail } from "./error-detail";
import { LIMITS, LimitError, chargeOrThrow } from "./limits";

export const AUTH_BASE_PATH = "/api/auth";
export const SESSION_EXPIRES_IN = 60 * 60 * 24 * 7;
export const SESSION_UPDATE_AGE = 60 * 60 * 24;
export const MAGIC_LINK_EXPIRES_IN = 60 * 5;
/** How recent a sign-in must be to connect or disconnect Google: whoever holds an older session proves it is them again. */
export const FRESH_SESSION_AGE = 60 * 10;
export const API_KEY_PREFIX = "lk_";
export const API_KEY_LENGTH = 64;
export const API_KEY_NAME_MAX = 32;

// Core endpoints Linklog doesn't use (provider tokens, profile/email changes, account deletion).
// Unused routes stay unreachable instead of relying on missing configuration.
const DISABLED_PATHS = [
  "/account-info",
  "/change-email",
  "/delete-user",
  "/delete-user/callback",
  "/get-access-token",
  "/refresh-token",
  "/update-session",
  "/update-user",
  "/verify-password",
];

// Continue with Google. Unreachable as well unless the server has a Google client.
const GOOGLE_PATHS = ["/callback/google", "/link-social", "/list-accounts", "/sign-in/social", "/unlink-account"];

type Mailer = ReturnType<typeof createMailer>;

// The plugin routes that add or change a key. They never reach app middleware, so this hook charges them.
const KEY_WRITE_PATHS = ["/api-key/create", "/api-key/update"];

// Better Auth logs every refusal as an error. The ones below are the rules working (beforeEndpoint, and an
// address Google can't sign in with), so the logger drops them.
const EXPECTED_REFUSALS = ["Too many requests.", "Keys always start with lk_.", "account_not_linked", 'Provider "google" did not return an email', "Unable to link account - untrusted provider"];

const LOGGED_LENGTH = 300;
// What a token endpoint answers when it refuses (RFC 6749, 5.2), and Google's own for an unregistered return address.
const OAUTH_ERRORS = ["invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type", "invalid_scope", "redirect_uri_mismatch"];
/**
 * One of Better Auth's log lines, without what a caller can put in it. It logs a refused origin or return address whole
 * ("Invalid callbackURL: https://…?token=…") and quotes a refused media type. What was refused stays; its value goes, and so
 * does any address in another message. An error that comes with it adds its errorDetail, or its status and OAuth code.
 * Whoever calls can make the message long, so each step takes time in proportion to it.
 */
function logLine(message: unknown, details: unknown[]) {
  const text = (typeof message === "string" && message ? message : "Unexpected error").replace(/^(Invalid \w+): .*/s, "$1").replace(/".*"/s, "[redacted]");
  const words = text.split(" ").map((word) => (word.includes("://") || word.includes("@") ? "[redacted]" : word));
  const causes = [message, ...details].flatMap((d) => {
    if (d instanceof Error) return [errorDetail(d)];
    if (!d || typeof d !== "object") return [];
    const { status, error } = d as { status?: unknown; error?: unknown };
    return [typeof status === "number" && String(status), OAUTH_ERRORS.find((code) => code === error)];
  });
  const cause = causes.filter(Boolean).join(" ");
  return words.join(" ").slice(0, LOGGED_LENGTH) + (cause && `: ${cause}`);
}

// Turning a key off and nothing else: the owner's way to stop a leaked key.
const isRevoke = (body: Record<string, unknown>) => body.enabled === false && Object.keys(body).every((k) => k === "keyId" || k === "enabled");

/**
 * Runs before every Better Auth endpoint, for HTTP clients only (a server call such as a test
 * helper passes neither a request nor headers, as the plugin itself tells them apart):
 *  - Creating a key, or changing one in any way but revoking it, with a session takes one from the
 *    user's writes budget, the one the private and public API share, and is refused with a 429 and
 *    Retry-After when it is spent. Better Auth's own per-IP limit cannot bound a user across IPs,
 *    and there is no key cap.
 *  - Revoking a key (an update that only sets enabled to false) and deleting one are never charged
 *    or refused. Whoever holds a leaked key can spend the owner's budget with submissions, and the
 *    owner must still be able to kill it. A revoke that also renames is a change and is charged.
 *  - A browser creates a key with the configured `lk_` prefix and configuration only: the prefix is what
 *    secret scanners recognize and a shorter one would put more of the secret in the stored start.
 *  - Google is only connected from a recent sign-in (Better Auth itself asks for one to disconnect).
 */
const beforeEndpoint = (db: D1Database | null) =>
  createAuthMiddleware(async (ctx) => {
    if (!ctx.request && !ctx.headers) return;
    if (ctx.path === "/link-social") {
      const session = await getSessionFromCtx(ctx, { disableCookieCache: true });
      if (session && Date.now() - new Date(session.session.createdAt).getTime() >= FRESH_SESSION_AGE * 1000)
        throw new APIError("FORBIDDEN", { message: "Sign in again to connect Google.", code: "SESSION_NOT_FRESH" });
      return;
    }
    if (ctx.path === "/api-key/create") {
      const body = ctx.body as { prefix?: unknown; configId?: unknown } | undefined;
      if (body?.prefix !== undefined || body?.configId !== undefined)
        throw new APIError("BAD_REQUEST", { message: "Keys always start with lk_. Do not send a prefix or configId.", code: "SERVER_ONLY_PROPERTY" });
    }
    if (!db || !KEY_WRITE_PATHS.includes(ctx.path)) return;
    if (ctx.path === "/api-key/update" && isRevoke((ctx.body ?? {}) as Record<string, unknown>)) return;
    const session = await getSessionFromCtx(ctx, { disableCookieCache: true });
    if (!session) return;
    try {
      await chargeOrThrow(db, [{ key: `writes:${session.user.id}`, limit: LIMITS.writesPerUser, cost: 1, code: "writes" }]);
    } catch (error) {
      if (!(error instanceof LimitError)) throw error;
      throw new APIError("TOO_MANY_REQUESTS", { message: error.message, code: error.code }, { "Retry-After": String(error.retryAfter) });
    }
  });

/**
 * Continue with Google (ADR 0014), only where the server has a Google client. A Google account only opens the Linklog account it was connected to:
 *  - An address nobody uses gets an account. One that has an account is refused, whoever asks: its owner
 *    signs in the way they do now and connects Google in Settings.
 *  - Connecting ends in the browser session that asked for it: Better Auth alone would trust the user id
 *    it wrote down before leaving for Google, although that person may have signed out since.
 *  - An address Google has not verified counts as no address, so the answer never tells whether it has an account.
 *  - Only Google's id for the account is kept, and the address of a new one. The id is also the row's primary key, so two answers at once
 *    can't connect one Google account twice.
 */
const googleOptions = (google: NonNullable<AppConfig["google"]>) => ({
  socialProviders: {
    google: {
      ...google,
      prompt: "select_account",
      disableDefaultScope: true,
      scope: ["openid", "email"],
      includeGrantedScopes: false,
      disableIdTokenSignIn: true,
      mapProfileToUser: (profile) => ({ email: profile.email_verified ? profile.email : undefined, name: "", image: undefined }),
    },
  },
  account: {
    updateAccountOnSignIn: false,
    // An email link always opens the account, so the last row may go.
    accountLinking: { disableImplicitLinking: true, allowDifferentEmails: false, allowUnlinkingAll: true },
  },
  user: {
    validateUserInfo: async ({ user, source }, ctx) => {
      if (source.action !== "link-account") return;
      const session = await getSessionFromCtx(ctx, { disableCookieCache: true });
      if (session?.user.id !== user.id) return { error: "session_changed" };
    },
  },
  databaseHooks: {
    account: {
      create: { before: async (account) => ({ data: { ...NO_TOKENS, ...(account.providerId === "google" ? { id: `google-${account.accountId}` } : {}) } }) },
      update: { before: async () => ({ data: NO_TOKENS }) },
    },
  },
}) satisfies Partial<BetterAuthOptions>;
const NO_TOKENS = { accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null };

/**
 * Shared Better Auth options. The production factory below and the test-only instance in
 * tests/support use this same function so they cannot drift; only tests add Test Utils.
 */
export function authOptions(
  config: AppConfig,
  database: NonNullable<BetterAuthOptions["database"]>,
  mailer: Mailer,
  waitUntil: (p: Promise<unknown>) => void,
  // The D1 binding beforeEndpoint charges against. Required, so a caller cannot drop the charge by
  // leaving it out: scripts/auth/print-schema.ts only compiles the schema over bun:sqlite and
  // serves no request, so it passes null. The lk_ prefix rule applies either way.
  d1: D1Database | null,
) {
  const local = isLocalEnv(config.appEnv);
  return {
    appName: "Linklog",
    baseURL: config.baseURL,
    basePath: AUTH_BASE_PATH,
    secret: config.secret,
    database,
    trustedOrigins: [config.baseURL],
    disabledPaths: config.google ? DISABLED_PATHS : [...DISABLED_PATHS, ...GOOGLE_PATHS],
    ...(config.google && googleOptions(config.google)),
    hooks: { before: beforeEndpoint(d1) },
    // errorURL: where a Google answer that matches nothing goes. Signed out, that address shows the sign-in screen.
    // onError: Better Auth's own handler logs through another logger, and its router prints an unexpected error whole. This one
    // logs through the logger below, and hands an unexpected error to worker/http/app.ts, which answers 500 and records it.
    onAPIError: {
      ...(config.google && { errorURL: `${config.baseURL}/settings/account?via=google` }),
      onError: (error, ctx) => {
        if (isAPIError(error)) return ctx.logger.error(error.message);
        ctx.logger.error("", error);
        throw error;
      },
    },
    telemetry: { enabled: false },
    logger: {
      level: "warn",
      // Better Auth may pass request details as extra arguments; logLine keeps only what an error is.
      // The API key plugin logs every invalid key as an error; requireApiKey records those
      // (api_key_rejected, api_key_lookup_failed), so that line would only duplicate it.
      log: (level, message, ...details) => {
        if (["Failed to validate API key", ...EXPECTED_REFUSALS].some((m) => String(message).startsWith(m))) return;
        console[level === "debug" ? "log" : level](`[auth] ${logLine(message, details)}`);
      },
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      minPasswordLength: 10,
      maxPasswordLength: 128,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: 60 * 60,
      sendResetPassword: async ({ user, url }) => mailer.send({ kind: "reset", to: user.email, url }),
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: true,
      autoSignInAfterVerification: true,
      expiresIn: 60 * 60,
      sendVerificationEmail: async ({ user, url }) => mailer.send({ kind: "verify", to: user.email, url }),
    },
    session: {
      expiresIn: SESSION_EXPIRES_IN,
      updateAge: SESSION_UPDATE_AGE,
      ...(config.google && { freshAge: FRESH_SESSION_AGE }),
      // Revocation must be visible on the next request: no signed cookie cache in front of D1.
      cookieCache: { enabled: false },
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 100,
      customRules: {
        "/sign-in/email": { window: 60, max: 5 },
        "/sign-up/email": { window: 60, max: 3 },
        "/sign-in/magic-link": { window: 60, max: 3 },
        "/request-password-reset": { window: 60, max: 3 },
        "/send-verification-email": { window: 60, max: 3 },
        "/reset-password": { window: 60, max: 5 },
        "/change-password": { window: 60, max: 5 },
        "/sign-in/social": { window: 60, max: 10 },
        "/link-social": { window: 60, max: 10 },
      },
    },
    advanced: {
      cookiePrefix: "linklog",
      useSecureCookies: !local,
      // Explicit so NODE_ENV=test or a stray variable never relaxes CSRF/origin validation.
      disableCSRFCheck: false,
      disableOriginCheck: false,
      // Cloudflare overwrites this header at the edge; wrangler dev sets it for local requests.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      backgroundTasks: { handler: waitUntil },
      // Better Auth would compare its tables with D1 before its first call, and there is one instance
      // per request, so every request would wait for two D1 calls about tables that only a deploy changes.
      // tests/auth-schema.test.ts makes that comparison in CI, and a deploy applies the migrations first.
      database: { validateSchema: false },
    },
    plugins: [
      magicLink({
        expiresIn: MAGIC_LINK_EXPIRES_IN,
        storeToken: "hashed",
        sendMagicLink: async ({ email, url }) => mailer.send({ kind: "magic", to: email, url }),
      }),
      // User-owned, hashed, never-expiring keys, managed through the plugin's own session routes
      // (create, get, list, update, delete under /api/auth/api-key). verify and delete-all-expired
      // are server-only and answer 404 over HTTP. The plugin's rate limit stays off: it lives on the
      // key row, so deleting a key would drop it; the per-user quotas in worker/limits.ts cover
      // every key, and beforeEndpoint above charges key creation and changes to the same writes budget.
      // deferUpdates stays off: with database storage it defers nothing the request waits on (the
      // use is recorded by an awaited claim) and only adds an expired-key sweep to each verify.
      // Keys are never turned into sessions: enableSessionForAPIKeys stays false.
      apiKey({
        defaultPrefix: API_KEY_PREFIX,
        defaultKeyLength: API_KEY_LENGTH,
        requireName: true,
        maximumNameLength: API_KEY_NAME_MAX,
        startingCharactersConfig: { shouldStore: true, charactersLength: API_KEY_PREFIX.length + 6 },
        keyExpiration: { defaultExpiresIn: null, disableCustomExpiresTime: true },
        rateLimit: { enabled: false },
      }),
    ],
  } satisfies BetterAuthOptions;
}

export function createAuth(env: Env, ctx: Pick<ExecutionContext, "waitUntil">, config: AppConfig = readConfig(env)) {
  const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);
  return betterAuth(authOptions(config, env.DB, createMailer(env, config, waitUntil), waitUntil, env.DB));
}

export type Auth = ReturnType<typeof createAuth>;
