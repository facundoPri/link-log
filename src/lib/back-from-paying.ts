/** How long the page waits, without offering to pay, for the provider to know of a payment. */
export const PAYING_MS = 60_000;
const KEY = "linklog.back-from-paying";

type Page = { location: Pick<Location, "pathname" | "search">; history: Pick<History, "state" | "replaceState">; sessionStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> };

/**
 * Until when (Unix ms) this tab waits because the browser came back from paying, or 0. The provider adds `checkout_id` to
 * the address only after a payment. It is taken off at once, so the address can't say it again later, and this tab keeps
 * the end of the wait: a reload, or closing Settings and opening it again, neither forgets it nor starts it over. Anyone
 * can write that address: all it does is make the page wait.
 */
export function backFromPaying(page: Page | undefined = globalThis.window, now = Date.now()): number {
  if (!page?.location) return 0;
  let until = 0;
  try {
    until = Number(page.sessionStorage.getItem(KEY)) || 0;
  } catch {}
  if (new URLSearchParams(page.location.search).has("checkout_id")) {
    until = now + PAYING_MS;
    try {
      page.sessionStorage.setItem(KEY, String(until));
    } catch {}
    // Everything there is the provider's: ids of the payment and its signature.
    page.history.replaceState(page.history.state, "", page.location.pathname);
  }
  return until > now && until <= now + PAYING_MS ? until : 0;
}
export function forgetPaying() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {}
}
