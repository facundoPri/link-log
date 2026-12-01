import { CONSENT_REQUIRED, START_FAILED } from "@linklog/browser-protocol";
import { BridgeTimeout } from "./bridge";
import type { Connection } from "./useBrowser";

/** The Browser view state after a request to the extension failed. */
export function connectionAfterError(error: unknown, current: Connection): Connection {
  const message = (error as Error).message;
  if (error instanceof BridgeTimeout) return "reconnecting";
  if (message === CONSENT_REQUIRED) return "consent";
  // The extension was reloaded, or couldn't start: either way this page must reload to reconnect.
  if (message === START_FAILED || /reloaded/.test(message)) return "reload";
  return current === "connected" ? "reconnecting" : "missing";
}

/**
 * The extension withdrew consent ("Stop reading tabs", FAC-361): what the page shows from before
 * is dropped, or Browser view would keep listing the old tabs under a "Reconnecting" banner.
 */
export function forgetsTabs(error: unknown): boolean {
  return (error as Error).message === CONSENT_REQUIRED;
}
