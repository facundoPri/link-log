import { START_FAILED, type PageRequest } from "@linklog/browser-protocol";
import { EXTENSION_VERSION, CONTENT_ORIGINS, LINKLOG_ORIGINS } from "../config";
import type { Status, StartFailed } from "../pages/shared";
import type { ResultCache } from "./cache";
import { handle, type Services } from "./commands";
import type { Connection, Hub } from "./hub";

type Start = { get(): Promise<Services> };

/**
 * Answers one bridge request. A page waits for its reply, so a failed start is answered
 * with START_FAILED rather than dropped; the next request retries the start (FAC-417).
 */
export async function answerRequest(request: PageRequest, c: Connection, start: Start, hub: Hub) {
  let services: Services;
  try {
    services = await start.get();
  } catch (error) {
    console.warn("Linklog: could not start", error);
    hub.send(c, { id: request.id, ok: false, error: START_FAILED });
    return;
  }
  try {
    // The origin is also learned when the page connects; that attempt is lost if the start failed then.
    await hub.learnOrigin(c.port.sender?.tab?.url);
    const result = await handle(request, c, services);
    hub.send(c, { id: request.id, ok: true, result });
  } catch (error) {
    hub.send(c, { id: request.id, ok: false, error: (error as Error).message || "The extension could not do that." });
  }
}

/**
 * The status the popup and Connect show. It never starts the extension: Connect asks while
 * Linklog is closed, and a start reads every tab. Until a Linklog page starts it, the ids are absent.
 */
export async function statusReply(
  consent: boolean,
  start: { state(): "idle" | "starting" | "done" | "failed"; get(): Promise<Services> },
  hub: Hub,
  cache: ResultCache,
): Promise<Status | StartFailed> {
  if (consent && start.state() === "failed") return { version: EXTENSION_VERSION, consent: true, error: "start-failed" };
  const s = consent && start.state() === "done" ? await start.get() : null;
  return {
    version: EXTENSION_VERSION,
    consent,
    installationId: s?.ids.installationId,
    browserSessionId: s?.ids.browserSessionId,
    // Read from Chrome: while Linklog is closed the permission events are ignored, so hub.granted can be stale.
    contentAccess: await chrome.permissions.contains({ origins: CONTENT_ORIGINS }),
    connectedPages: hub.connections.size,
    linklogTabs: [...new Set([...hub.connections.values()].map((c) => c.tabId))],
    origins: [...LINKLOG_ORIGINS],
    cache: await cache.usage(),
  };
}
