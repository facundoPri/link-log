export const APP_URL = import.meta.env.PUBLIC_APP_URL ?? "https://linklog.facundopri.com";
export const REPO_URL = "https://github.com/facundoPri/link-log";
/** The published (unlisted) Chrome Web Store item. Keep in sync with STORE_URL in src/browser/extensionVersion.ts. */
export const STORE_URL = "https://chromewebstore.google.com/detail/dphcomddfjbbdbhddjloojgpccephpfo";
export const INSTALL_GUIDE_URL = `${REPO_URL}/blob/main/docs/install-extension.md`;

export const NAV = [
  { href: "#features", label: "Features" },
  { href: "#browser", label: "Browser" },
  { href: "#faq", label: "FAQ" },
] as const;
