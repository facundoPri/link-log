// lean-polling-smoke (FAC-600 slice 2, QA): the everyday path on the lean poll. Import a few links, watch them settle, open one in
// the inspector panel, sign out, sign back in with the password, and find the same library. Signing out revokes the session
// the harness holds, so this journey reads the API only before it signs out (run it on a fresh instance, not before another journey).
import type { Journey } from "../scripts/journey";

export default (async ({ page, api, accounts, fixture, step, check, shot }) => {
  const urls = ["a", "b", "c", "d"].map((p) => fixture("article", `sm-${p}`));

  await step("Paste four links and save them");
  await check("The library has loaded", () => page.getByRole("button", { name: "Add link" }).first().isVisible());
  await page.evaluate((list) => {
    const data = new DataTransfer();
    data.setData("text/plain", list.join("\n"));
    document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
  }, urls);
  await page.getByRole("option", { name: /^Save 4 links? to Library/ }).waitFor();
  await page.keyboard.press("Enter");
  const links = await check("API: four links saved, extracted, nothing needs attention", async () => {
    const found = await Promise.all(urls.map((u) => api.link(u)));
    return found.every((l) => l && !l.processing && l.status === "ready" && l.content_state === "ready" && l.attention_kind === null) && found;
  }, { timeout: 90_000 });
  for (const l of links) await check(`Row "${l.title}" is listed with its title`, () => page.getByText(l.title, { exact: true }).first().isVisible());
  await check("No row reads In progress…", async () => (await page.getByText("In progress…", { exact: true }).count()) === 0);
  await shot("01-imported");

  await step("Open a link in the inspector panel");
  await page.getByText(links[0].title, { exact: true }).first().click();
  await check("The inspector opens", () => page.getByRole("button", { name: "Close inspector" }).isVisible());
  await page.getByRole("region", { name: "Content" }).scrollIntoViewIfNeeded();
  await check("The panel shows the extracted content", () => page.getByText(/deterministic QA article/).first().isVisible());
  await shot("02-panel");
  await page.getByRole("button", { name: "Close inspector" }).click();

  await step("Sign out, then sign in again with the password");
  await page.getByRole("button", { name: /demo-a@linklog\.test/ }).first().click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await check("The sign-in screen shows", () => page.getByRole("button", { name: "Sign in", exact: true }).isVisible(), { timeout: 15_000 });
  await shot("03-signed-out");
  await page.getByLabel("Email").fill(accounts[0]!.email);
  await page.getByLabel("Password", { exact: true }).fill(accounts[0]!.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  // The harness's own sign-ins just ran from the same address; the product limits sign-ins to a few a minute. Wait it out once.
  if (await page.getByText(/Too many attempts/).waitFor({ timeout: 3000 }).then(() => true, () => false)) {
    await page.waitForTimeout(65_000);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await check("The library is back with all four links", async () => (await Promise.all(links.map((l) => page.getByText(l.title, { exact: true }).first().isVisible()))).every(Boolean), { timeout: 30_000 });
  await shot("04-signed-in-again");
  const status = await page.evaluate(() => fetch("/api/library").then((r) => r.status));
  await check("The new session reads /api/library (200)", () => status === 200);
}) satisfies Journey;
