import { apiKeyClient } from "@better-auth/api-key/client";
import { createAuthClient } from "better-auth/react";
import { magicLinkClient } from "better-auth/client/plugins";
import { deleteAccountFlow, signOutFlow } from "./session";

// Same origin as the UI: the Worker serves /api/auth in production, the Bun proxy forwards it locally.
export const authClient = createAuthClient({
  basePath: "/api/auth",
  plugins: [magicLinkClient(), apiKeyClient()],
});

const UNAUTHORIZED = "linklog:unauthorized";
export const announceUnauthorized = () => window.dispatchEvent(new Event(UNAUTHORIZED));
export function onUnauthorized(listener: () => void) {
  window.addEventListener(UNAUTHORIZED, listener);
  return () => window.removeEventListener(UNAUTHORIZED, listener);
}

// Cleanup that must only happen once the server confirmed the sign-out, e.g. the Browser view
// asking the extension to forget this account's cached results and group metadata. Each hook gets
// a short deadline; the reload never waits longer. Privacy across accounts does not depend on it
// (the extension reads per account scope); this just leaves nothing behind. After a deletion a poll
// can get its 401 first and close the page's session before the hooks run: same result.
const signedOut = new Set<() => Promise<unknown>>();
export function onSignedOut(hook: () => Promise<unknown>) {
  signedOut.add(hook);
  return () => void signedOut.delete(hook);
}

/** What this browser does once a session is over: the signed-out hooks, then its own state, then a clean page. */
const leaving = {
  afterSignOut: () =>
    Promise.race([
      Promise.allSettled([...signedOut].map((hook) => hook())),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ]),
  clearLocal: () => {
    try {
      for (const key of Object.keys(localStorage)) if (key.startsWith("linklog.")) localStorage.removeItem(key);
      sessionStorage.clear();
    } catch {}
  },
  reload: () => window.location.replace("/"),
};

/**
 * Signs out on the server, then (only if confirmed) runs the signed-out hooks, drops what this
 * browser kept for the account and reloads from a clean slate. Rejects (SignOutError) without
 * touching anything if the server did not confirm, so the caller can show it and retry.
 */
export const signOutAndReset = () => signOutFlow({ signOut: () => authClient.signOut(), ...leaving });

const DELETED = "linklog.account-deleted";
/** Deletes the account through `remove`, then leaves as a sign-out does. Rejects with what to show if it was not confirmed. */
export const deleteAndReset = (remove: () => Promise<{ slackNotRemoved: string[] }>) =>
  deleteAccountFlow({
    remove,
    ...leaving,
    announce: (slackNotRemoved) => {
      try {
        sessionStorage.setItem(DELETED, JSON.stringify(slackNotRemoved));
      } catch {}
    },
  });

/** After a deletion: the Slack workspaces that may still have the app. Null on any other visit. */
export function deletedAccount(): string[] | null {
  try {
    return JSON.parse(sessionStorage.getItem(DELETED) ?? "null") as string[] | null;
  } catch {
    return null;
  }
}
/** The sign-in screen says it once: a reload no longer does. */
export function forgetDeletedAccount() {
  try {
    sessionStorage.removeItem(DELETED);
  } catch {}
}

export type DevFixture = { label: string; email: string; password: string };
/** Only the local demo server inlines this (scripts/demo.ts); scripts/build.ts refuses to bundle it. */
export function devFixtures(): DevFixture[] {
  try {
    const raw = process.env.BUN_PUBLIC_LINKLOG_DEV_FIXTURES;
    return raw ? (JSON.parse(raw) as DevFixture[]) : [];
  } catch {
    return [];
  }
}
