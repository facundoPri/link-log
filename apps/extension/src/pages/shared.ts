import { CONTENT_ORIGINS, LINKLOG_URL } from "../config";

/** Why a status carries no details: the background could not start (FAC-417). */
export type StartFailed = { version: string; consent: true; error: "start-failed" };

export type Status = {
  version: string;
  /** The user accepted the disclosure (FAC-305); nothing about tabs is read before. */
  consent: boolean;
  installationId?: string;
  browserSessionId?: string;
  contentAccess: boolean;
  connectedPages: number;
  /** Tabs with a connected Linklog page. */
  linklogTabs: number[];
  origins: string[];
  cache: { bytes: number; quota: number; captureBytes: number };
  error?: undefined;
};

/** What Connect shows for a status. `null` means the background didn't answer at all. */
export function view(s: Status | StartFailed | null) {
  const error = !s || !!s.error;
  return { error, consent: !error && !s.consent, permissions: !error && s.consent };
}

export function status(): Promise<Status | StartFailed | null> {
  return chrome.runtime.sendMessage({ type: "status" }).catch(() => null);
}

/** "Stop reading tabs" (FAC-361): resolves once the background emptied its storage. */
export function withdraw(): Promise<{ ok: boolean } | null> {
  return chrome.runtime.sendMessage({ type: "withdraw" }).catch(() => null);
}

export async function openLinklog() {
  // A tab whose Linklog page is connected right now; otherwise open the configured URL.
  const s = await status();
  const [tabId] = (s && !s.error ? s.linklogTabs : []);
  const existing = tabId === undefined ? null : await chrome.tabs.get(tabId).catch(() => null);
  if (existing?.id !== undefined) {
    await chrome.tabs.update(existing.id, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else await chrome.tabs.create({ url: LINKLOG_URL });
}

export function requestContent() {
  // Must run inside the click handler: Chrome requires a user gesture.
  return chrome.permissions.request({ origins: CONTENT_ORIGINS });
}

export function revokeContent() {
  return chrome.permissions.remove({ origins: CONTENT_ORIGINS });
}

export function kb(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
