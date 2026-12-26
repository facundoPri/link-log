// The operations web as an operator reaches it: its Worker (worker/ops/web.ts) bound to the app's `Operations` entrypoint,
// behind a made-up Cloudflare Access whose tokens are signed with a key of this file.
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { Operations } from "../../worker/index";
import { accessKeys } from "../../worker/ops/access";
import web from "../../worker/ops/web";

export const OPS_ORIGIN = "https://ops.linklog.test";
export const OPERATOR = "operator@example.test";
export const TEAM = "https://linklog-test.cloudflareaccess.com";
export const AUDIENCE = "a".repeat(64);
/** What turns the operations web on, with nobody's real address, and the inbox that takes feedback. */
export const OPS_VARS = { OPS_URL: OPS_ORIGIN, OPS_ACCESS_TEAM_DOMAIN: TEAM, OPS_ACCESS_AUD: AUDIENCE, OPERATOR_EMAILS: OPERATOR, FEEDBACK_INBOX: "1" };

/** What stands for the built page: only an operator gets it. */
export const APP_PAGE = '<!doctype html><script src="/app.js"></script>';

const KID = "test-key";
const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
export const JWKS = { keys: [{ ...(await exportJWK(publicKey)), kid: KID, alg: "RS256", use: "sig" }] };
/** As if the team's keys had been read already: most tests replace `fetch` with their own. */
export const useTestKeys = () => void accessKeys.set(TEAM, createLocalJWKSet(JWKS));
useTestKeys();

type Claims = { email?: unknown; iss?: string; aud?: string; expiresIn?: number; key?: CryptoKey; kid?: string };
/** A token as Access signs it for its application. */
export function accessToken({ email = OPERATOR, iss = TEAM, aud = AUDIENCE, expiresIn = 3600, key = privateKey, kid = KID }: Claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ email, type: "app" }).setProtectedHeader({ alg: "RS256", kid }).setIssuer(iss).setAudience(aud).setSubject("operator-id").setIssuedAt(now).setExpirationTime(now + expiresIn).sign(key);
}

type Init = { method?: string; body?: unknown; rawBody?: string; headers?: Record<string, string>; origin?: string | null; token?: string | null };
/** Calls the operations web's Worker, which calls the app's entrypoint, and waits for what either left running. */
export function opsClient(env: Env) {
  return async function ops(path: string, init: Init = {}) {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
    const method = init.method ?? (init.body === undefined && init.rawBody === undefined ? "GET" : "POST");
    const headers: Record<string, string> = { ...init.headers };
    const token = init.token === undefined ? await accessToken() : init.token;
    if (token !== null) headers["cf-access-jwt-assertion"] = token;
    if (init.body !== undefined || init.rawBody !== undefined) headers["content-type"] ??= "application/json";
    if (method !== "GET" && init.origin !== null) headers.origin = init.origin ?? OPS_ORIGIN;
    const response = await web.fetch(
      new Request(OPS_ORIGIN + path, { method, headers, body: init.rawBody ?? (init.body === undefined ? undefined : JSON.stringify(init.body)) }),
      {
        LINKLOG: { fetch: async (request: Request) => new Operations(ctx, env).fetch(request) } as unknown as Fetcher,
        ASSETS: { fetch: async () => new Response(APP_PAGE, { headers: { "content-type": "text/html" } }) } as unknown as Fetcher,
      },
    );
    for (let i = 0; i < pending.length; i++) await pending[i];
    return response;
  };
}
