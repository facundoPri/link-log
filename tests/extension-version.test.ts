import { describe, expect, test } from "bun:test";
import {
  EXPECTED_EXTENSION_VERSION,
  extensionUpdate,
  githubReleaseUrl,
  GITHUB_LATEST_URL,
  INSTALL_GUIDE_URL,
  isOlderVersion,
  LATEST_EXTENSION_URL,
  STORE_URL,
} from "../src/browser/extensionVersion";
import extensionPackage from "../apps/extension/package.json" with { type: "json" };

describe("isOlderVersion", () => {
  test("compares numeric parts, not strings", () => {
    expect(isOlderVersion("0.1.9", "0.1.10")).toBe(true);
    expect(isOlderVersion("0.1.10", "0.1.9")).toBe(false);
    expect(isOlderVersion("0.1.1", "0.2.0")).toBe(true);
    expect(isOlderVersion("1.0.0", "0.9.9")).toBe(false);
    expect(isOlderVersion("0.2.0", "0.2.0")).toBe(false);
  });

  test("an unreadable installed version is never reported as older", () => {
    for (const v of ["", "dev", "0.0", "1.x.0", "0.01.1", "0.1.65536", undefined, null, 3] as unknown[]) expect(isOlderVersion(v, "0.2.0")).toBe(false);
  });
});

describe("extensionUpdate", () => {
  test("names the installed and expected versions when the extension is behind", () => {
    expect(extensionUpdate("0.1.1", "0.2.0")).toEqual({ installed: "0.1.1", expected: "0.2.0" });
  });

  test("is null when current, newer or unknown", () => {
    expect(extensionUpdate("0.2.0", "0.2.0")).toBeNull();
    expect(extensionUpdate("0.3.0", "0.2.0")).toBeNull();
    expect(extensionUpdate(null, "0.2.0")).toBeNull();
  });

  test("expects the version the extension package declares", () => {
    expect(EXPECTED_EXTENSION_VERSION).toBe(extensionPackage.version);
  });
});

describe("the install links", () => {
  test("the main call to action is the published Chrome Web Store item", () => {
    expect(STORE_URL).toBe("https://chromewebstore.google.com/detail/dphcomddfjbbdbhddjloojgpccephpfo");
    expect(LATEST_EXTENSION_URL).toBe(STORE_URL);
  });

  test("GitHub stays as the alternative, with the install guide beside it", () => {
    expect(GITHUB_LATEST_URL).toBe("https://github.com/facundoPri/link-log/releases/latest");
    expect(INSTALL_GUIDE_URL).toBe("https://github.com/facundoPri/link-log/blob/main/docs/install-extension.md");
  });
});

describe("githubReleaseUrl", () => {
  const answer = (status: number) => async () => ({ status });

  test("links the expected version's release when it exists", async () => {
    const asked: string[] = [];
    const fetchRelease = async (url: string) => (asked.push(url), { status: 200 });
    expect(await githubReleaseUrl("0.3.0", fetchRelease)).toBe("https://github.com/facundoPri/link-log/releases/tag/extension-v0.3.0");
    expect(asked).toEqual(["https://api.github.com/repos/facundoPri/link-log/releases/tags/extension-v0.3.0"]);
  });

  test("falls back to the latest GitHub release (never the store) only when GitHub has no release for that version", async () => {
    expect(await githubReleaseUrl("0.3.0", answer(404))).toBe(GITHUB_LATEST_URL);
  });

  test("keeps the expected version's release when GitHub can't say (rate limit, outage, offline)", async () => {
    const tag = "https://github.com/facundoPri/link-log/releases/tag/extension-v0.3.0";
    for (const status of [403, 429, 500]) expect(await githubReleaseUrl("0.3.0", answer(status))).toBe(tag);
    const offline = async (): Promise<{ status: number }> => {
      throw new TypeError("Failed to fetch");
    };
    expect(await githubReleaseUrl("0.3.0", offline)).toBe(tag);
  });
});

describe("the landing page", () => {
  test("links the same store item and install guide as the app", async () => {
    const landing = await import("../apps/landing/src/data/site");
    expect(landing.STORE_URL).toBe(STORE_URL);
    expect(landing.INSTALL_GUIDE_URL).toBe(INSTALL_GUIDE_URL);
  });

  test("its extension links no longer point at the GitHub releases", async () => {
    for (const f of ["FinalCta", "Footer"]) {
      const src = await Bun.file(`apps/landing/src/components/${f}.astro`).text();
      expect(src).toContain("STORE_URL");
      expect(src).not.toContain("RELEASES_URL");
    }
  });
});

describe("the install guide every link points at", () => {
  const path = "docs/install-extension.md";

  test("is committed, not ignored: the links go to this path on main", () => {
    expect(INSTALL_GUIDE_URL.endsWith(`/blob/main/${path}`)).toBe(true);
    expect(Bun.spawnSync(["git", "check-ignore", "-q", path]).exitCode).toBe(1);
  });

  test("covers the store first, then GitHub, the Enhanced Safe Browsing notice and installing both, with no promise for other browsers", async () => {
    const guide = await Bun.file(path).text();
    expect(guide.indexOf("## Install from the Chrome Web Store")).toBeGreaterThan(-1);
    expect(guide.indexOf("## Install from the Chrome Web Store")).toBeLessThan(guide.indexOf("## Install from GitHub"));
    expect(guide).toContain(STORE_URL);
    for (const s of ["Developer mode", "Load unpacked", "not trusted by Enhanced Safe Browsing", "Continue to install", "## Installed both?"]) expect(guide).toContain(s);
    expect(guide).not.toMatch(/\barc\b/i);
  });
});
