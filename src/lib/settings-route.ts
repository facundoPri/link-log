export const SETTINGS_SECTIONS = ["account", "usage", "browser", "api-keys", "slack", "feedback"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
/** `section` is null at `/settings`: a wide window shows Account, a phone the list of sections. `from`: the screen feedback was asked from. */
export type SettingsRoute = { section: SettingsSection | null; from: string | null };

const isSection = (value: string | undefined): value is SettingsSection => SETTINGS_SECTIONS.some((s) => s === value);

/** The Settings section an address opens, or null when it is not one of Settings. */
export function settingsRoute({ pathname, search }: { pathname: string; search: string }): SettingsRoute | null {
  const [, root, name] = pathname.split("/");
  const params = new URLSearchParams(search);
  // Feedback had a page of its own before it was a section.
  if (root === "feedback") return { section: "feedback", from: params.get("from") };
  if (root !== "settings") return null;
  const section = isSection(name) ? name : null;
  return { section, from: section === "feedback" ? params.get("from") : null };
}

export const settingsPath = (section: SettingsSection | null = null, from?: string) =>
  `/settings${section ? `/${section}` : ""}${from ? `?from=${encodeURIComponent(from)}` : ""}`;
