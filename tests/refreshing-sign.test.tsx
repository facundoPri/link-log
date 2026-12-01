import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RefreshingSign } from "../src/components/browser/RefreshingSign";

test("the sign is a status with a spinner and its word readable at every width", () => {
  const html = renderToStaticMarkup(<RefreshingSign />);
  expect(html).toContain('role="status"');
  expect(html).toContain("animate-spin");
  // Below the breakpoint the word is screen-reader only, so the spinner alone shows on a phone.
  expect(html).toMatch(/<span class="sr-only sm:not-sr-only">Refreshing<\/span>/);
});

test("the sign never shrinks, so a narrow toolbar truncates the title instead of hiding it", () => {
  expect(renderToStaticMarkup(<RefreshingSign />)).toContain("shrink-0");
});

test("BrowserView puts the sign next to the title, outside the truncated h1 that clips it", async () => {
  const src = await Bun.file(new URL("../src/components/browser/BrowserView.tsx", import.meta.url)).text();
  const titleEnd = src.indexOf("</h1>", src.indexOf('<h1 className="flex min-w-0 items-center gap-2 truncate'));
  const sign = src.indexOf("<RefreshingSign");
  expect(titleEnd).toBeGreaterThan(0);
  expect(sign).toBeGreaterThan(titleEnd);
  expect(src.slice(src.indexOf("<h1"), titleEnd)).not.toContain("Refreshing");
});
