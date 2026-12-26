import { useSyncExternalStore } from "react";

// The signed-in screens: the library and Settings over it at /settings/*. The operations web has its own. Back and forward move
// between them; pushState fires no popstate of its own, so navigate() sends one.
const subscribe = (onChange: () => void) => {
  window.addEventListener("popstate", onChange);
  return () => window.removeEventListener("popstate", onChange);
};
/** Goes to an address of the page. With `replace`, Back skips the address it leaves. The new entry remembers that address, for `goBackTo`. */
export function navigate(to: string, { replace = false }: { replace?: boolean } = {}) {
  window.history[replace ? "replaceState" : "pushState"](replace ? window.history.state : { from: window.location.pathname }, "", to);
  window.dispatchEvent(new PopStateEvent("popstate"));
}
/** Goes to an address the user came from or, when it is not the entry before this one, puts it in place of this one. */
export function goBackTo(to: string) {
  if (window.history.state?.from?.replace(/\/$/, "") === to) window.history.back();
  else {
    window.history.replaceState(null, "", to);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }
}
export const usePath = () => useSyncExternalStore(subscribe, () => window.location.pathname);
export const useSearch = () => useSyncExternalStore(subscribe, () => window.location.search);
