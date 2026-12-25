// What the sign-in screen and Settings › Account say about Google (FAC-628). The journey google-sign-in.ts drives the real screens.
import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { signInsKey } from "../src/components/settings/GoogleSignIn";
import { AccountSection } from "../src/components/settings/SettingsWindow";
import { searchSettings, settingsOptions } from "../src/components/settings/options";
import { FRESH_SESSION_AGE } from "../worker/auth";
import { afterSignIn, isRecent, showConnectOutcome, signInNotice } from "../src/lib/google-sign-in";

describe("back on the sign-in screen", () => {
  const notice = (query: string) => signInNotice(`?via=google&error=${query}`);
  test("an address with an account says how to get in and where to connect Google, and signing in leads there", () => {
    expect(notice("account_not_linked")!.text).toMatch(/already.*password or an email link.*connect Google in Settings/i);
    expect(afterSignIn("?via=google&error=account_not_linked")).toBe("/settings/account");
    for (const other of ["", "?via=google&error=access_denied", "?error=account_not_linked", "?error=INVALID_TOKEN"]) expect(afterSignIn(other)).toBe("/");
  });
  test("cancelling is no error; an unverified address and anything else say what to do", () => {
    expect(notice("access_denied")!.tone).toBe("info");
    expect(notice("email_not_found")).toMatchObject({ tone: "error", text: expect.stringMatching(/verified/) });
    expect(notice("constructor")).toEqual(notice("anything"));
    expect(notice("<b>x</b>")!.text).not.toContain("<b>");
  });
  test("an email link's own errors are not Google's", () => {
    expect(signInNotice("?error=INVALID_TOKEN")).toBeNull();
    expect(signInNotice("")).toBeNull();
  });
});

describe("back in Settings", () => {
  const outcome = (search: string) => {
    const toaster = { success: mock((_: string) => {}), error: mock((_: string) => {}), message: mock((_: string) => {}) };
    const replaceState = mock((..._: unknown[]) => {});
    showConnectOutcome({ pathname: "/settings/account", search, hash: "" }, { replaceState }, toaster, "ana@example.test");
    const said = Object.entries(toaster).flatMap(([kind, f]) => f.mock.calls.map(([text]) => [kind, text] as const));
    return { said, address: replaceState.mock.calls.at(-1)?.[2] };
  };
  test("each answer is said once and leaves the address", () => {
    expect(outcome("?google=connected")).toEqual({ said: [["success", expect.stringContaining("Google is connected")]], address: "/settings/account" });
    expect(outcome("?via=google&error=access_denied")).toEqual({ said: [["message", expect.stringContaining("wasn’t connected")]], address: "/settings/account" });
    expect(outcome("?via=google&error=email_does_not_match&error_description=x&keep=1")).toEqual({ said: [["error", expect.stringContaining("ana@example.test")]], address: "/settings/account?keep=1" });
    for (const code of ["account_already_linked_to_different_user", "unable_to_link_account", "session_changed", "state_mismatch", "toString"]) expect(outcome(`?via=google&error=${code}`).said).toEqual([["error", expect.any(String)]]);
  });
  test("a used or expired email link says so, and an address with nothing to say is left alone", () => {
    expect(outcome("?error=INVALID_TOKEN").said).toEqual([["error", expect.stringMatching(/expired/)]]);
    expect(outcome("")).toEqual({ said: [], address: undefined });
  });
});

test("only a sign-in of the last minutes is recent, whatever form its date has", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  expect(isRecent("2026-12-25T11:55:00Z", now)).toBe(true);
  expect(isRecent(new Date(now - 60 * 60_000), now)).toBe(false);
  expect(isRecent(undefined, now)).toBe(false);
  // Never later than the server (worker/auth.ts), which would refuse after the page had said it was fine.
  expect(isRecent(new Date(now - FRESH_SESSION_AGE * 1000 + 30_000), now)).toBe(false);
});

describe("Settings › Account", () => {
  const render = (signIns: { id: string; providerId: string }[] | null | undefined) => {
    const client = new QueryClient();
    client.setQueryData(signInsKey, signIns);
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <AccountSection account={{ email: "ana@example.test" }} admin={false} onSignOut={() => {}} onAdmin={() => {}} />
      </QueryClientProvider>,
    );
  };
  test("says nothing of Google where the server has none, or until it answers", () => {
    for (const none of [null, undefined]) expect(render(none)).not.toContain("Google");
  });
  test("offers to connect it, or to disconnect it", () => {
    expect(render([{ id: "1", providerId: "credential" }])).toContain("Connect Google");
    expect(render([])).toContain("Connect Google");
    const connected = render([{ id: "google-1", providerId: "google" }]);
    expect(connected).toContain("Disconnect Google");
    expect(connected).not.toContain("Connect Google");
  });
  test("the search finds it only where it exists", () => {
    const find = (google: boolean) => searchSettings(settingsOptions({ admin: false, feedback: false, slack: null, keys: [], google }), "google").map((o) => o.id);
    expect([find(true), find(false)]).toEqual([["google"], []]);
  });
});
