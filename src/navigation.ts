import { useSyncExternalStore } from "react";

// The signed-in screens: the library, Settings over it at /settings/*, and, for an admin, /admin. Back and forward move
// between them; pushState fires no popstate of its own, so navigate() sends one.
const subscribe = (onChange: () => void) => {
  window.addEventListener("popstate", onChange);
  return () => window.removeEventListener("popstate", onChange);
};
/** Goes to an address of the page. With `replace`, Back skips the address it leaves. */
export function navigate(to: string, { replace = false }: { replace?: boolean } = {}) {
  window.history[replace ? "replaceState" : "pushState"](null, "", to);
  window.dispatchEvent(new PopStateEvent("popstate"));
}
export const usePath = () => useSyncExternalStore(subscribe, () => window.location.pathname);
export const useSearch = () => useSyncExternalStore(subscribe, () => window.location.search);
