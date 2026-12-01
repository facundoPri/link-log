/** What Slack's callback sent the browser back with (`/settings?slack=<result>`, worker/routes/slack.ts), and how Settings says it. */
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
  const kept = new Set(selected.filter((s) => listed.includes(s)));
  if (on) kept.add(id);
  else kept.delete(id);
  return listed.filter((s) => kept.has(s));
}
