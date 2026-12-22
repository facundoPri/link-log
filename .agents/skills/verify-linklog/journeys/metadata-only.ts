import type { Journey } from "../scripts/journey";
import { settle } from "../scripts/helpers";

export default (async ({ page, api, fixture, check, step, shot }) => {
  const url = fixture("metadata-only", "one");
  await step("Save a page whose Markdown only repeats its title in frontmatter");
  await api.send("POST", "/links", { url });
  const link = await check("Only the preview is stored with reason empty", async () => {
    const l = await api.link(url);
    return l && !l.processing && l.content_source === "preview" && l.content_state === "partial" && l.content_reason === "empty" && l;
  }, { timeout: 60_000 });
  await page.reload();
  await page.getByText(link.title, { exact: true }).first().click();
  await page.getByRole("region", { name: "Content" }).scrollIntoViewIfNeeded();
  await check("The inspector explains why extraction failed", () => page.getByText(/The page returned no content/).first().isVisible());
  await settle(page);
  await shot("reason");
}) satisfies Journey;
