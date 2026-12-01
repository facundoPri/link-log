// Local URLs and ports shared by dev, the proxy, the Chrome launcher and browser tests.
// Defaults: UI 3000, API 8787. Override with LINKLOG_UI_PORT / LINKLOG_API_PORT.
export const HOST = "127.0.0.1";
export function uiPort() {
  return Number(process.env.LINKLOG_UI_PORT) || 3000;
}
export function apiPort() {
  return Number(process.env.LINKLOG_API_PORT) || 8787;
}
export function uiUrl() {
  return `http://${HOST}:${uiPort()}`;
}
export function apiUrl() {
  return `http://${HOST}:${apiPort()}`;
}
/**
 * Extra Linklog origins baked into the extension build (e.g. a deployed one). The
 * bridge always covers http://localhost and http://127.0.0.1 on any port, and only
 * activates on pages that identify as Linklog.
 */
export function linklogOrigins(): string[] {
  const configured = process.env.LINKLOG_ORIGINS?.split(",").map((o) => o.trim()).filter(Boolean) ?? [];
  return [...new Set(configured.map((o) => new URL(o).origin))].sort();
}
/** Where the extension's "Open Linklog" goes when no Linklog tab is open. */
export function linklogUrl(): string {
  return linklogOrigins()[0] ?? uiUrl();
}

export async function portInUse(port: number): Promise<boolean> {
  try {
    const socket = await Bun.connect({ hostname: HOST, port, socket: { data() {} } });
    socket.end();
    return true;
  } catch {
    return false;
  }
}

/**
 * The ports a heavy-run slot owns (FAC-572), so two leased runs never collide. Indexes 0 and 1 are the two slots;
 * 2 and 3 are for forced leases (a person's extra run). Index 0's browser-test block is the default in
 * tests/browser/env.ts.
 */
export function slotPorts(index: number) {
  if (!Number.isInteger(index) || index < 0 || index > 3) throw new Error(`no ports for slot index ${index}`);
  return {
    verify: { ui: 3400 + 10 * index, api: 9100 + 10 * index },
    testBrowser: { ui: 3010 + 10 * index, api: 8790 + 100 * index, site: 3099 - 2 * index, otherApp: 3098 - 2 * index },
  };
}
