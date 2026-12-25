// Session decisions shared by the gate and the sign-out flow, free of browser/React imports so
// they are unit-tested directly (tests/session.test.ts).

export type GateView = "loading" | "auth" | "app";

/**
 * What Root renders. Loading only covers the very first session lookup: a later refetch without a
 * session (e.g. right after sign-up, when Better Auth re-checks the session) keeps the auth screen
 * mounted, so its notice ("check your email") and form survive. A signed-in user stays on the app.
 */
export function gateView(state: { isPending: boolean; hasSession: boolean; settled: boolean }): GateView {
  if (state.hasSession) return "app";
  if (state.isPending && !state.settled) return "loading";
  return "auth";
}

export class SignOutError extends Error {}

/** What runs, in this order, once the server confirmed that the session is over. */
type Leaving = { afterSignOut: () => Promise<unknown>; clearLocal: () => void; reload: () => void };

/**
 * Ends the session on the server first. Only once it is confirmed (or the server answers 401: the
 * session was already gone) does any cleanup run: the signed-out hooks (e.g. the extension forgets
 * this account's cached results and group metadata), then this browser's local state, then a
 * reload. If the server did not confirm (HTTP error or network failure), nothing at all is
 * cleared, the extension stays connected, and the error is thrown so the UI can offer a retry.
 */
export async function signOutFlow(deps: Leaving & { signOut: () => Promise<{ error?: { status?: number; message?: string } | null }> }) {
  let error: { status?: number; message?: string } | null | undefined;
  try {
    ({ error } = await deps.signOut());
  } catch {
    throw new SignOutError("Could not reach Linklog to sign out. Check your connection and try again.");
  }
  if (error && error.status !== 401) throw new SignOutError("Could not sign out. You are still signed in; try again.");
  await deps.afterSignOut();
  deps.clearLocal();
  deps.reload();
}

/**
 * Deletes the account on the server and then leaves as a sign-out does, with word of it (and of the Slack workspaces
 * that may still have the app) for the sign-in screen. A refusal is thrown with the server's reason and clears nothing.
 * Without an answer it may or may not be deleted, so the error says that; if it was, the retry finds no session (401)
 * and leaves too, without claiming why.
 */
export async function deleteAccountFlow(deps: Leaving & { remove: () => Promise<{ slackNotRemoved: string[] }>; announce: (slackNotRemoved: string[]) => void }) {
  let deleted: { slackNotRemoved: string[] } | null = null;
  try {
    deleted = await deps.remove();
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === undefined) throw new Error("Linklog didn’t answer, so your account may already be deleted. Check your connection and try again.");
    if (status !== 401) throw error;
  }
  await deps.afterSignOut();
  deps.clearLocal();
  if (deleted) deps.announce(deleted.slackNotRemoved);
  deps.reload();
}
