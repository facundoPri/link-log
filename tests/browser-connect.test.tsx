import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { Connect, UpdateBanner } from "../src/components/browser/BrowserConnect";
import { EXPECTED_EXTENSION_VERSION, extensionReleaseUrl, INSTALL_GUIDE_URL, STORE_URL } from "../src/browser/extensionVersion";
import type { BrowserWorkspace } from "../src/browser/useBrowserWorkspace";

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!.replaceAll("&amp;", "&"));
const text = (html: string) => html.replace(/<[^>]+>/g, "").replaceAll("&#x27;", "'");

const connect = (connection: string, installedVersion: string | null = null) =>
  render(<Connect ws={{ browser: { connection, installedVersion, backendError: null, catalog: null, retry() {}, request: async () => ({}) } } as unknown as BrowserWorkspace} />);

describe("Connect: no extension yet", () => {
  const html = connect("missing");

  test("the main call to action is Add to Chrome, linking the store item", () => {
    expect(html).toMatch(new RegExp(`<a[^>]*href="${STORE_URL}"[^>]*>Add to Chrome</a>`));
  });

  test("GitHub is the alternative: the expected release and the install guide", () => {
    expect(hrefs(html)).toContain(extensionReleaseUrl(EXPECTED_EXTENSION_VERSION));
    expect(hrefs(html)).toContain(INSTALL_GUIDE_URL);
    expect(text(html)).toContain(`Download extension ${EXPECTED_EXTENSION_VERSION}`);
  });

  test("it no longer asks store users to unzip, or to turn on Developer mode, as the main path", () => {
    expect(text(html)).not.toMatch(/Load unpacked|Developer mode/);
    expect(html).not.toContain("releases/latest");
  });
});

describe("Outdated extension while the store reviews the expected version", () => {
  test("the blocking screen says Chrome updates store installs on its own and keeps the GitHub steps", () => {
    const html = connect("outdated", "0.1.1");
    const t = text(html);
    expect(t).toContain("Chrome updates the Linklog extension on its own within a day");
    expect(t).toContain("Unzip it over the folder you loaded the extension from");
    expect(hrefs(html)).toContain(extensionReleaseUrl(EXPECTED_EXTENSION_VERSION));
    expect(hrefs(html)).not.toContain(STORE_URL);
  });

  test("the update banner says the same and links the GitHub release", () => {
    const html = render(<UpdateBanner update={{ installed: "0.1.1", expected: EXPECTED_EXTENSION_VERSION }} />);
    expect(text(html)).toContain(`Linklog extension 0.1.1 is older than this Linklog expects (${EXPECTED_EXTENSION_VERSION}).`);
    expect(text(html)).toContain("Chrome updates the Linklog extension on its own within a day");
    expect(hrefs(html)).toEqual([extensionReleaseUrl(EXPECTED_EXTENSION_VERSION)]);
    expect(text(html)).toContain("GitHub release");
  });
});
