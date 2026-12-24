// The app's stylesheet imports Inter from Google Fonts, and a page's `load` event waits for that import. When the
// font host doesn't answer (no internet, a dead route), every `goto` in a QA browser waits until it times out.
// A QA launcher adds these arguments to its Chromium. They apply only to that browser; the product is untouched.
const STYLESHEET = "https://fonts.googleapis.com/css2?family=Inter&display=swap";

/** Extra Chromium arguments: none while the font host answers, so pages keep the real Inter. */
export async function fontArgs(url = STYLESHEET, timeout = 3000): Promise<string[]> {
  const answers = await fetch(url, { signal: AbortSignal.timeout(timeout) }).then(() => true, () => false);
  if (answers) return [];
  console.error(`The font host did not answer in ${timeout} ms: this browser skips Inter and renders the fallback font.`);
  // A resolver rule rather than a Playwright route: routing turns off the HTTP cache, which journeys measure.
  return ["--host-resolver-rules=MAP fonts.googleapis.com ~NOTFOUND, MAP fonts.gstatic.com ~NOTFOUND"];
}
