// What lets a QA run start and load pages without internet. Only QA launchers import this; the product is untouched.

/** Wrangler's update check and telemetry: offline, each keeps a finished `wrangler` command from exiting. */
export const WRANGLER_OFFLINE = { WRANGLER_HIDE_BANNER: "true", WRANGLER_SEND_METRICS: "false" };

// The app's stylesheet imports Inter from Google Fonts, and a page's `load` event waits for that import. When the
// font host doesn't answer (no internet, a dead route), every `goto` in a QA browser waits until it times out.
// A QA launcher adds these arguments to its Chromium, and they apply only to that browser.
const STYLESHEET = "https://fonts.googleapis.com/css2?family=Inter&display=swap";

/**
 * Extra Chromium arguments: none while the font host answers, so pages keep the real Inter. LINKLOG_QA_OFFLINE=1 skips
 * the question, for a connection that comes and goes.
 */
export async function fontArgs(url = STYLESHEET, timeout = 3000): Promise<string[]> {
  const forced = process.env.LINKLOG_QA_OFFLINE === "1";
  const answers = !forced && (await fetch(url, { signal: AbortSignal.timeout(timeout) }).then(() => true, () => false));
  if (answers) return [];
  console.error(`${forced ? "LINKLOG_QA_OFFLINE=1" : `The font host did not answer in ${timeout} ms`}: this browser skips Inter and renders the fallback font.`);
  // A resolver rule rather than a Playwright route: routing turns off the HTTP cache, which journeys measure.
  return blockHosts([], ["fonts.googleapis.com", "fonts.gstatic.com"]);
}

const RULES = "--host-resolver-rules=";

/**
 * `args` for a Chromium that can't resolve `hosts` either, whether a link, a redirect or a script asks for them (behind a
 * proxy, the proxy resolves them instead). Chromium reads only the last --host-resolver-rules, so the new rules join the
 * ones `args` already has.
 */
export function blockHosts(args: string[], hosts: string[]): string[] {
  const had = args.filter((a) => a.startsWith(RULES)).map((a) => a.slice(RULES.length));
  return [...args.filter((a) => !a.startsWith(RULES)), RULES + [...had, ...hosts.map((host) => `MAP ${host} ~NOTFOUND`)].join(", ")];
}
