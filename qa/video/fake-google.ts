// A fake of Google's OAuth token endpoint for the QA Worker (qa/video/worker-entry.ts) and the Worker tests. Nothing
// reaches Google. A code is `FAKE.<sub>.<email>.<verified|unverified>.<anything>` with URI-encoded parts, and signs in
// that Google account once: a replayed code gets invalid_grant, as Google answers. The account page itself is the
// browser's, so a journey answers it (.agents/skills/verify-linklog/scripts/google.ts).

/** Configuration the QA Worker runs with (qa/video/wrangler.qa.jsonc) and the tests use. */
export const FAKE_GOOGLE_ENV = {
  GOOGLE_CLIENT_ID: "qa-fake-google-client",
  GOOGLE_CLIENT_SECRET: "qa-fake-google-client-secret",
};

export type FakeGoogleAccount = { sub: string; email: string; verified?: boolean };
export const fakeGoogleCode = ({ sub, email, verified = true }: FakeGoogleAccount, nonce: string = crypto.randomUUID()) =>
  ["FAKE", sub, email, verified ? "verified" : "unverified", nonce].map((part) => encodeURIComponent(part).replaceAll(".", "%2E")).join(".");

const part = (value: unknown) => btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

/** `POST https://oauth2.googleapis.com/token`. `firstUse` tells whether a code is new. */
export async function fakeGoogleToken(request: Request, { firstUse }: { firstUse: (code: string) => Promise<boolean> }) {
  const form = new URLSearchParams(await request.text());
  const refuse = (error: string, status = 400) => Response.json({ error }, { status });
  if (form.get("client_id") !== FAKE_GOOGLE_ENV.GOOGLE_CLIENT_ID || form.get("client_secret") !== FAKE_GOOGLE_ENV.GOOGLE_CLIENT_SECRET) return refuse("invalid_client", 401);
  const code = form.get("code") ?? "";
  const [kind, sub, email, verified] = code.split(".").map(decodeURIComponent);
  if (kind !== "FAKE" || !sub || !email || !form.get("code_verifier") || !(await firstUse(code))) return refuse("invalid_grant");
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: "https://accounts.google.com", aud: FAKE_GOOGLE_ENV.GOOGLE_CLIENT_ID, sub, email, email_verified: verified === "verified", name: "Fake Google Name", picture: "https://lh3.googleusercontent.com/fake", iat: now, exp: now + 3600 };
  return Response.json({
    access_token: `fake-google-access-${sub}`,
    refresh_token: `fake-google-refresh-${sub}`,
    expires_in: 3599,
    token_type: "Bearer",
    scope: "openid https://www.googleapis.com/auth/userinfo.email",
    // Unsigned: Better Auth trusts the token endpoint's own answer, and sign-in with a bare ID token is off.
    id_token: `${part({ alg: "RS256", kid: "fake" })}.${part(claims)}.fake`,
  });
}
