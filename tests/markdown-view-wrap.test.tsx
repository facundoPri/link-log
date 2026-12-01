import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownView } from "../src/components/MarkdownView";

test("MarkdownView lets a long token break and shrink inside its container", () => {
  const html = renderToStaticMarkup(<MarkdownView markdown={"x".repeat(90)} />);
  const cls = html.match(/^<div class="([^"]*)"/)?.[1] ?? "";
  expect(cls).toContain("min-w-0");
  expect(cls).toContain("[overflow-wrap:anywhere]");
});
