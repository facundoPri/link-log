import type { ApiKey, SlackConnection } from "../../types";
import { SETTINGS_SECTIONS, type SettingsSection } from "../../lib/settings-route";

export const SECTIONS: Record<SettingsSection, { name: string; intro: string }> = {
  account: { name: "Account", intro: "How you are signed in to Linklog" },
  usage: { name: "Usage", intro: "What you can save this hour, and what you used this month" },
  browser: { name: "Browser", intro: "For the Browser view and the Linklog extension in this browser" },
  "api-keys": { name: "API keys", intro: "Keys only submit URLs to your library. They cannot read it." },
  slack: { name: "Slack", intro: "Links you post in the channels you pick are saved to your library" },
  feedback: { name: "Send feedback", intro: "Report a problem or suggest something. It goes to this server’s admins." },
};

/**
 * One result of the search. Its place in the section is the element whose `data-option` names its id (`<id>-else`: what explains why it is not there); a section's own
 * entry has no `place`. `also`: other words people use for it. `control`: what gets the keyboard, when it is not the
 * first control there.
 */
export type SettingsOption = { id: string; section: SettingsSection; title: string; also: string; place?: boolean; control?: string };

export const keyOption = (id: string) => `key-${id}`;
export const workspaceOption = ({ teamId, slackUserId }: Pick<SlackConnection, "teamId" | "slackUserId">) => `workspace-${teamId}-${slackUserId}`;

/** What this account can find, given what it and the server have. `slack` is null where the server has no Slack app. */
export function settingsOptions({ admin, feedback, slack, keys, google, payments = false }: { admin: boolean; feedback: boolean; slack: SlackConnection[] | null; keys: ApiKey[]; google: boolean; payments?: boolean }): SettingsOption[] {
  const place = (section: SettingsSection, id: string, title: string, also: string, control?: string): SettingsOption => ({ id, section, title, also, place: true, control });
  const shown = SETTINGS_SECTIONS.filter((s) => (s !== "slack" || slack) && (s !== "feedback" || feedback));
  return [
    ...shown.map((s) => ({ id: s, section: s, title: SECTIONS[s].name, also: SECTIONS[s].intro })),
    place("account", "email", "Email", "address user signed in"),
    ...(google ? [place("account", "google", "Google", "connect disconnect sign in with oauth social")] : []),
    place("account", "sign-out", "Sign out", "log out leave session"),
    ...(admin ? [place("account", "admin", "Open admin", "server costs alerts everyone")] : []),
    place("account", "delete-account", "Delete account", "erase remove everything permanently data privacy"),
    ...(payments ? [place("usage", "subscription", "Subscription", "plan plus pro free upgrade cancel billing payment renew")] : []),
    place("usage", "links-left", "Links left this hour", "limit quota cap remaining reset"),
    place("usage", "links-saved", "Links saved this month", "source web api slack total"),
    place("usage", "runs", "Runs this month", "extract lens autotag ocr feature"),
    place("browser", "tabs-at-once", "Tabs loaded at once", "concurrency memory speed sleeping load content extension", "[role=radio][aria-checked=true]"),
    place("api-keys", "create-key", "Create a key", "new token add shortcut script curl"),
    ...(keys.some((k) => k.status === "active") ? [place("api-keys", "active-keys", "Revoke or delete a key", "disable remove token")] : []),
    ...(keys.some((k) => k.status === "revoked") ? [place("api-keys", "revoked-keys", "Revoked keys", "enable again restore token")] : []),
    ...keys.map((k) => place("api-keys", keyOption(k.id), k.name, `${k.prefix} token ${k.status}`)),
    ...(slack ? [place("slack", "add-workspace", "Add a workspace", "connect install integration team")] : []),
    ...(slack?.length
      ? [
          place("slack", "channels", "Channels that save links", "choose pick private"),
          place("slack", "import", "Import earlier links", "history past messages backfill"),
          place("slack", "disconnect", "Disconnect a workspace", "remove integration team"),
          ...slack.map((c) => place("slack", workspaceOption(c), c.teamName, "workspace team")),
        ]
      : []),
    ...(feedback ? [place("feedback", "report", "Report a problem", "bug broken idea suggestion message contact")] : []),
  ];
}

/** The options every typed word matches: a name that starts with the text first, then other matches in the name, then in the rest. */
export function searchSettings(options: SettingsOption[], query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const rank = (o: SettingsOption) => {
    const title = o.title.toLowerCase(), all = `${title} ${SECTIONS[o.section].name} ${o.also}`.toLowerCase();
    if (!words.every((w) => all.includes(w))) return 0;
    return title.startsWith(words.join(" ")) ? 3 : words.every((w) => title.includes(w)) ? 2 : 1;
  };
  return options.map((option) => ({ option, rank: rank(option) })).filter((x) => x.rank).sort((a, b) => b.rank - a.rank).map((x) => x.option);
}
