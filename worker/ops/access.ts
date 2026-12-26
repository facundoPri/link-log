import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { OpsConfig } from "./config";

/** Each team's signing keys. jose reads them once, keeps them ten minutes and reads them again for a key it doesn't know. */
export const accessKeys = new Map<string, JWTVerifyGetKey>();
function keysOf(issuer: string) {
  const keys = accessKeys.get(issuer) ?? createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
  accessKeys.set(issuer, keys);
  return keys;
}

/** The keys could not be read: that says nothing about the token. */
const keysFailed = (error: unknown) =>
  !(error instanceof errors.JOSEError) || error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid || error.code === errors.JOSEError.code;

/**
 * The address of the person a Cloudflare Access token was signed for, in lower case, or null when the token is not good
 * for this application. It throws when the team's keys can't be read. The token is the only thing believed: Access also
 * sends the address in a header of its own, which anyone who reached this Worker another way could write.
 */
export async function signedInAt({ issuer, audience }: OpsConfig, token: string | undefined): Promise<string | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, keysOf(issuer), { issuer, audience, algorithms: ["RS256"], requiredClaims: ["exp"] });
    // A service token has no address: it is not a person.
    return typeof payload.email === "string" && payload.email ? payload.email.toLowerCase() : null;
  } catch (error) {
    if (keysFailed(error)) throw error;
    return null;
  }
}
