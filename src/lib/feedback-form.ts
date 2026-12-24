import type { FeedbackContext } from "../feedback";

/** The browser's family and major version, all a report says about it. */
export function browserName(ua: string) {
  for (const [family, version] of [["Edge", /Edg\/(\d+)/], ["Firefox", /Firefox\/(\d+)/], ["Chrome", /Chrome\/(\d+)/], ["Safari", /Version\/(\d+).*Safari/]] as const) {
    const major = version.exec(ua)?.[1];
    if (major) return `${family} ${major}`;
  }
}

const SCREENS = { library: "Library", browser: "Browser view", settings: "Settings" };
export const contextLine = ({ screen, browser, width }: FeedbackContext) =>
  [screen && SCREENS[screen], browser, width && `${width} px wide`].filter(Boolean).join(", ");

export type SentAs = { id: string; content: string };
/** The id a report is sent under: the same one while what the user wrote and chose is the same, so a retry never stores it twice. */
export function reportId(last: SentAs | null, report: object): SentAs {
  const content = JSON.stringify({ ...report, context: undefined });
  return last?.content === content ? last : { id: crypto.randomUUID(), content };
}
