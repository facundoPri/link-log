import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import { App } from "./App";
import { forgetEarlyReads, rememberSignedIn } from "./api";
import { authClient, onUnauthorized, signOutAndReset } from "./auth-client";
import { AuthScreen, ResetPasswordScreen } from "./components/AuthScreen";
import { AdminPage } from "./components/admin/AdminPage";
import { FeedbackPage } from "./components/FeedbackPage";
import { SettingsPage } from "./components/SettingsPage";
import { gateView } from "./session";
import { createQueryClient } from "./library";
import { holdSavedLinks } from "./browser/saved";

// The signed-in pages: the library, /settings, /feedback and, for an admin, /admin. Back/forward switch between them; pushState
// fires no popstate of its own, so navigate() sends one.
const subscribePath = (onChange: () => void) => {
  window.addEventListener("popstate", onChange);
  return () => window.removeEventListener("popstate", onChange);
};
const navigate = (to: string) => {
  window.history.pushState(null, "", to);
  window.dispatchEvent(new PopStateEvent("popstate"));
};

/**
 * Session gate. The SPA shell is public; the library only loads for a signed-in user, and the API
 * enforces ownership regardless of what this component renders.
 */
export function Root() {
  const { data, isPending, refetch } = authClient.useSession();
  // Any 401 from the library API means the session ended (expiry, revocation, sign-out elsewhere).
  useEffect(() => onUnauthorized(() => void refetch()), [refetch]);
  const settled = useRef(false);
  const path = useSyncExternalStore(subscribePath, () => window.location.pathname);
  if (!isPending) settled.current = true;

  const signOut = useCallback(() => {
    void signOutAndReset().catch((error: Error) =>
      toast.error(error.message, { duration: 10000, action: { label: "Retry", onClick: () => signOut() } }),
    );
  }, []);

  const view = gateView({ isPending, hasSession: !!data, settled: settled.current });
  useEffect(() => {
    if (view === "loading") return;
    const signedIn = view !== "auth" && !!data;
    rememberSignedIn(signedIn);
    // Whoever signs in next reads their own library, not what the page loaded with.
    if (!signedIn) forgetEarlyReads();
  }, [view, data]);

  if (path === "/reset-password") return <ResetPasswordScreen />;
  if (view === "loading") return <div className="min-h-dvh bg-background" aria-busy="true" />;
  if (view === "auth" || !data) return <AuthScreen onSignedIn={() => void refetch()} />;
  const account = { email: data.user.email };
  // Keyed by user: switching accounts remounts the pages and drops the query cache, so no state
  // from the previous user survives. Settings and the library share one cache.
  return (
    <AccountData key={data.user.id}>
      {path === "/admin" || path.startsWith("/admin/") ? (
        <AdminPage path={path} onNavigate={navigate} />
      ) : path === "/settings" ? (
        <SettingsPage account={account} onSignOut={signOut} onBack={() => navigate("/")} onAdmin={() => navigate("/admin")} onFeedback={() => navigate("/feedback?from=settings")} />
      ) : path === "/feedback" ? (
        <FeedbackPage account={account} screen={new URLSearchParams(window.location.search).get("from")} onBack={() => navigate("/")} />
      ) : (
        <App account={account} onSignOut={signOut} onSettings={() => navigate("/settings")} onFeedback={(screen) => navigate(`/feedback?from=${screen}`)} />
      )}
    </AccountData>
  );
}

function AccountData({ children }: { children: ReactNode }) {
  const [client] = useState(createQueryClient);
  // The account's saved-link lookups (debounce, retry, row reads) stop with its cache, not on StrictMode's dev remount.
  useEffect(() => holdSavedLinks(client), [client]);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
