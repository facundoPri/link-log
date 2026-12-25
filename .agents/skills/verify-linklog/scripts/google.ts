// Google's account page for verify-linklog journeys. The QA Worker fakes Google's token endpoint (qa/video/fake-google.ts),
// but "Continue with Google" sends the browser itself to accounts.google.com. `fakeGoogle` answers that address with a page
// that lists the accounts given, and aborts every other request that leaves the instance but the app's font, so a run can't reach Google's
// sign-in or anyone else. (Playwright doesn't intercept a redirect's target, but the page opens Google's address by itself, not by a redirect.)
import type { Page } from "playwright-core";
import { fakeGoogleCode, type FakeGoogleAccount } from "../../../../qa/video/fake-google";

const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const FONTS = ["fonts.googleapis.com", "fonts.gstatic.com"];
const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** Returns what the browser asked Google for, and the hosts it was kept from, as they happen. */
export async function fakeGoogle(page: Page, ui: string, accounts: FakeGoogleAccount[]) {
  const asked: Record<string, string>[] = [];
  const blocked = new Set<string>();
  await page.context().route((url) => url.origin !== ui, (route) => {
    const url = new URL(route.request().url());
    if (FONTS.includes(url.host)) return route.continue();
    if (url.origin + url.pathname !== AUTHORIZE) {
      blocked.add(url.host);
      return route.abort();
    }
    asked.push(Object.fromEntries(url.searchParams));
    const back = (params: Record<string, string>) => escape(`${url.searchParams.get("redirect_uri")}?${new URLSearchParams({ state: url.searchParams.get("state") ?? "", ...params })}`);
    const choices = accounts.map((a) => `<li><a href="${back({ code: fakeGoogleCode(a) })}">${escape(a.email)}</a>${a.verified === false ? " (not verified)" : ""}</li>`).join("");
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><meta name="viewport" content="width=device-width"><title>Fake Google (QA)</title><body style="font:16px system-ui;padding:24px;line-height:2"><h1>Fake Google (QA)</h1><p>Choose an account to continue to Linklog</p><ul>${choices}</ul><p><a href="${back({ error: "access_denied" })}">Cancel</a></p>`,
    });
  });
  return { asked, blocked, pick: (email: string) => page.getByRole("link", { name: email, exact: true }).click(), cancel: () => page.getByRole("link", { name: "Cancel" }).click() };
}
