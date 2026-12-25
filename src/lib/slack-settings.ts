import type { SlackConnection, SlackImport } from "../types";

/** What Slack's callback sent the browser back with (`/settings/slack?slack=<result>`, worker/routes/slack.ts), and how Settings says it. */
const OUTCOMES = {
  connected: { kind: "success", message: "Linklog was added to Slack. Pick the channels that count." },
  invalid: { kind: "error", message: "That Slack sign-in didn't match this browser. Try Add to Slack again." },
  taken: { kind: "error", message: "That Slack account is already linked to another Linklog account." },
  failed: { kind: "error", message: "Slack didn't finish adding Linklog. Try again." },
  denied: { kind: "message", message: "Linklog wasn't added to Slack." },
} as const;
type Outcome = keyof typeof OUTCOMES;
const isOutcome = (value: string | null): value is Outcome => value !== null && Object.hasOwn(OUTCOMES, value);

type Toaster = Record<(typeof OUTCOMES)[Outcome]["kind"], (message: string) => unknown>;

/** Shows the outcome in `?slack=` once and removes it from the address, so a reload doesn't show it again. */
export function showSlackOutcome(
  location: { pathname: string; search: string; hash: string },
  history: { replaceState: (state: unknown, unused: string, url: string) => void },
  toaster: Toaster,
) {
  const params = new URLSearchParams(location.search);
  const outcome = params.get("slack");
  if (!isOutcome(outcome)) return;
  params.delete("slack");
  const rest = params.toString();
  history.replaceState(null, "", `${location.pathname}${rest ? `?${rest}` : ""}${location.hash}`);
  const { kind, message } = OUTCOMES[outcome];
  toaster[kind](message);
}

/** The ids to save after ticking or unticking `id`. Ids no longer in `listed` are dropped: the server refuses them. */
export function nextSelection(selected: string[], listed: string[], id: string, on: boolean) {
  const kept = new Set(selected);
  if (on) kept.add(id);
  else kept.delete(id);
  return listed.filter((s) => kept.has(s));
}

/** A toast button, like sonner's `action`. */
type ToastAction = { label: string; onClick: () => void };

/**
 * Disconnects a connection and says how it went. "Already disconnected" is not a failure: the list the user saw was
 * stale (another tab, a re-install, or a connection that is not theirs), so it refreshes. A connection Linklog can
 * no longer read offers Connect again. On any failure the list stays as it is.
 */
export async function runDisconnect(
  connection: SlackConnection,
  deps: {
    send: (connection: SlackConnection) => Promise<{ status: string }>;
    refresh: () => void;
    reconnect: () => void;
    toaster: { success: (message: string) => unknown; message: (message: string) => unknown; error: (message: string, action?: ToastAction) => unknown };
  },
) {
  try {
    const { status } = await deps.send(connection);
    if (status === "already-disconnected") deps.toaster.message(`${connection.teamName} was already disconnected.`);
    else deps.toaster.success(`Disconnected ${connection.teamName}.`);
    deps.refresh();
  } catch (error) {
    const { message, data } = error as Error & { data?: { code?: string } };
    deps.toaster.error(message, data?.code === "slack-reconnect" ? { label: "Connect again", onClick: deps.reconnect } : undefined);
  }
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const links = (n: number) => count(n, "Link", "Links");

/** How a channel's row shows its import: a line, an optional note, and which button it offers. */
export type ImportRowState = { line: string | null; tone: "muted" | "error"; note: string | null; action: "start" | "cancel" | "none" };

/** The row for each status. `channel` is the channel as the row names it. Without an import, the action is offered. */
export function importRowState(imp: SlackImport | undefined, channel: string): ImportRowState {
  if (!imp) return { line: null, tone: "muted", note: null, action: "start" };
  switch (imp.status) {
    case "running":
      return {
        line: `Importing… ${count(imp.messagesRead, "message", "messages")} read · ${links(imp.linksFound)} found`,
        tone: "muted",
        note: "This can take a while: Slack sends Linklog about 900 messages an hour. You can leave this page.",
        action: "cancel",
      };
    case "cancelled":
      return { line: `Import cancelled · ${links(imp.linksFound)}`, tone: "muted", note: null, action: "start" };
    case "done":
      return { line: `Imported ${links(imp.linksFound)} from ${channel}`, tone: "muted", note: null, action: "none" };
    case "failed":
      return { line: imp.reason ?? "The import stopped.", tone: "error", note: imp.linksFound ? `${links(imp.linksFound)} already imported stay in your library.` : null, action: "start" };
  }
}

/** Settings polls a connection's imports every 3 s while one runs, so progress moves without a reload. */
export const importsPollInterval = (data: { imports: SlackImport[] } | undefined) => (data?.imports.some((i) => i.status === "running") ? 3000 : false);
