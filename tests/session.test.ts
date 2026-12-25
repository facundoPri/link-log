// R3: a sign-out the server did not confirm is reported, never disguised as a reload, and cleans
// up nothing (the extension's cache, group metadata and handshake stay); cleanup runs only after a
// confirmed sign-out or a 401 (session already gone).
// R7: the auth screen stays mounted while Better Auth re-checks an anonymous session.
import { describe, expect, test } from "bun:test";
import { deleteAccountFlow, gateView, signOutFlow, SignOutError } from "../src/session";

describe("sign-out (R3)", () => {
  function deps(signOut: () => Promise<{ error?: { status?: number } | null }>) {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        signOut: async () => (calls.push("signOut"), signOut()),
        afterSignOut: async () => void calls.push("cleanup"),
        clearLocal: () => void calls.push("clear"),
        reload: () => void calls.push("reload"),
      },
    };
  }

  test("confirmed: clears this browser's account state and reloads", async () => {
    const { calls, deps: d } = deps(async () => ({ error: null }));
    await signOutFlow(d);
    expect(calls).toEqual(["signOut", "cleanup", "clear", "reload"]);
  });

  for (const [name, signOut] of [
    ["HTTP 503", async () => ({ error: { status: 503, message: "Service unavailable" } })],
    ["HTTP 429", async () => ({ error: { status: 429 } })],
    ["network failure", async () => Promise.reject(new TypeError("Failed to fetch"))],
  ] as const)
    test(`${name}: rejects with a visible error and keeps the page (no silent reload)`, async () => {
      const { calls, deps: d } = deps(signOut);
      await expect(signOutFlow(d)).rejects.toBeInstanceOf(SignOutError);
      // Nothing was cleaned up: no extension forget, no local storage cleared, no reload.
      expect(calls).toEqual(["signOut"]);
      // A retry that succeeds then completes the sign-out.
      d.signOut = async () => (calls.push("signOut"), { error: null });
      await signOutFlow(d);
      expect(calls.slice(-4)).toEqual(["signOut", "cleanup", "clear", "reload"]);
    });

  test("401: the session was already gone, so the page resets", async () => {
    const { calls, deps: d } = deps(async () => ({ error: { status: 401 } }));
    await signOutFlow(d);
    expect(calls).toEqual(["signOut", "cleanup", "clear", "reload"]);
  });
});

describe("deleting the account (FAC-629)", () => {
  type Answer = { slackNotRemoved: string[] };
  function deps(remove: () => Promise<Answer>) {
    const calls: string[] = [];
    return {
      calls,
      deps: {
        remove: async () => (calls.push("remove"), remove()),
        afterSignOut: async () => void calls.push("cleanup"),
        clearLocal: () => void calls.push("clear"),
        announce: (slack: string[]) => void calls.push(`announce ${slack.join()}`),
        reload: () => void calls.push("reload"),
      },
    };
  }

  test("confirmed: cleans up like a sign-out and leaves word for the sign-in screen", async () => {
    const { calls, deps: d } = deps(async () => ({ slackNotRemoved: ["Acme"] }));
    await deleteAccountFlow(d);
    expect(calls).toEqual(["remove", "cleanup", "clear", "announce Acme", "reload"]);
  });

  test("refused: shows the server's reason and touches nothing", async () => {
    const { calls, deps: d } = deps(async () => Promise.reject(Object.assign(new Error("That isn’t the email."), { status: 400 })));
    await expect(deleteAccountFlow(d)).rejects.toThrow("That isn’t the email.");
    expect(calls).toEqual(["remove"]);
  });

  test("no answer: it may have been deleted, so it doesn't claim either; the retry that finds no session cleans up without claiming it", async () => {
    const { calls, deps: d } = deps(async () => Promise.reject(new TypeError("Failed to fetch")));
    await expect(deleteAccountFlow(d)).rejects.toThrow(/may already be deleted/);
    expect(calls).toEqual(["remove"]);
    d.remove = async () => Promise.reject(Object.assign(new Error("Sign in to continue."), { status: 401 }));
    await deleteAccountFlow(d);
    expect(calls.slice(1)).toEqual(["cleanup", "clear", "reload"]);
  });
});

describe("session gate (R7)", () => {
  test("only the first lookup shows loading; an anonymous refetch keeps the auth screen", () => {
    expect(gateView({ isPending: true, hasSession: false, settled: false })).toBe("loading");
    expect(gateView({ isPending: false, hasSession: false, settled: true })).toBe("auth");
    // Sign-up triggers a session refetch: still the same auth screen (notice and form survive).
    expect(gateView({ isPending: true, hasSession: false, settled: true })).toBe("auth");
    // Never the private app without a session; a signed-in refetch keeps the app.
    expect(gateView({ isPending: false, hasSession: true, settled: true })).toBe("app");
    expect(gateView({ isPending: true, hasSession: true, settled: true })).toBe("app");
  });
});
