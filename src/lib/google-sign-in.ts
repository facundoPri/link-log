// What Google's answer means on each screen (docs/google-sign-in.md). The server sends the browser back with
// `via=google&error=<Better Auth's code>`, or `google=connected`. Free of React and the auth client, so it is unit-tested.

export const CONNECT_PATH = "/settings/account";

type Notice = { tone: "info" | "error"; text: string };
const lookup = <T,>(of: Record<string, T>, code: string | null) => (code !== null && Object.hasOwn(of, code) ? of[code] : undefined);

const SIGN_IN: Record<string, Notice> = {
  access_denied: { tone: "info", text: "You left Google before finishing, so nothing changed." },
  account_not_linked: { tone: "info", text: "That email already has a Linklog account. Sign in with your password or an email link, and then connect Google in Settings." },
  email_not_found: { tone: "error", text: "Google hasn’t verified that account’s email address. Use another Google account, or sign in with your email." },
};
/** The sign-in screen's notice after Google, or null when the address says nothing of Google. */
export function signInNotice(search: string): Notice | null {
  const params = new URLSearchParams(search);
  if (params.get("via") !== "google" || !params.has("error")) return null;
  return lookup(SIGN_IN, params.get("error")) ?? { tone: "error", text: "Google didn’t finish signing you in. Try again, or use your email." };
}

/** Where signing in leads: to connect Google, when Google was refused because the address already has an account. */
export const afterSignIn = (search: string) => {
  const params = new URLSearchParams(search);
  return params.get("via") === "google" && params.get("error") === "account_not_linked" ? CONNECT_PATH : "/";
};

type Toaster = Record<"success" | "error" | "message", (text: string) => unknown>;
/** Says once, in Settings, how connecting Google went, and takes it out of the address. */
export function showConnectOutcome(
  location: { pathname: string; search: string; hash: string },
  history: { replaceState: (state: unknown, unused: string, url: string) => void },
  toaster: Toaster,
  email: string,
) {
  const params = new URLSearchParams(location.search);
  const error = params.get("error"), connected = params.get("google") === "connected", google = params.get("via") === "google";
  if (!error && !connected) return;
  for (const name of ["google", "via", "error", "error_description"]) params.delete(name);
  const rest = params.toString();
  history.replaceState(null, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
  if (!error) return void toaster.success("Google is connected. You can sign in with it from now on.");
  if (!google) return void toaster.error("That link is invalid, expired or already used. Request a new one.");
  if (error === "access_denied") return void toaster.message("Google wasn’t connected.");
  const problems: Record<string, string> = {
    email_does_not_match: `That Google account uses another email. Choose the one that uses ${email}.`,
    account_already_linked_to_different_user: "That Google account is connected to another Linklog account.",
    unable_to_link_account: "Google hasn’t verified that account’s email address, so it wasn’t connected.",
    session_changed: "You signed out or changed accounts before Google finished. Try again.",
  };
  toaster.error(lookup(problems, error) ?? "Google didn’t finish connecting. Try again.");
}

/** Whether a session is recent enough to connect Google without proving it again. The server decides (FRESH_SESSION_AGE, 10 minutes); a minute less here. */
export const isRecent = (createdAt: Date | string | undefined, now = Date.now()) => !!createdAt && now - new Date(createdAt).getTime() < 9 * 60_000;
