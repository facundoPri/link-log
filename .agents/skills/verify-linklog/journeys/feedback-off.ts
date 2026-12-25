// feedback-off (FAC-639): a self-hosted server without an admin has nobody to read feedback, so nothing offers to send it.
//
// Needs a plain instance, without ADMIN_EMAILS:
//   bun $V up
import type { Journey } from "../scripts/journey";
import { settle } from "../scripts/helpers";

export default (async ({ page, api, ui, step, check, shot }) => {
  await step("The server says it takes no feedback");
  const refused = await api.get("/feedback").then(() => "ok", (e: Error) => e.message);
  await check("API: 404", () => refused.includes("→ 404"));

  await step("The account menu, Settings and the page itself");
  await page.getByRole("button", { name: "demo-a@linklog.test" }).click();
  await check("The menu has no Send feedback", async () => (await page.getByRole("menuitem", { name: "Settings" }).isVisible()) && (await page.getByRole("menuitem", { name: "Send feedback" }).count()) === 0);
  await settle(page);
  await shot("01-menu");
  let again = 0;
  page.on("request", (r) => { if (new URL(r.url()).pathname === "/api/feedback") again++; });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "demo-a@linklog.test" }).click();
  await check("Opening it again doesn't ask again", async () => (await page.getByRole("menuitem", { name: "Settings" }).isVisible()) && (await page.getByRole("menuitem", { name: "Send feedback" }).count()) === 0 && again === 0);
  await page.goto(`${ui}/settings`);
  const sections = page.getByRole("navigation", { name: "Settings" });
  await check("Settings has no Feedback section", async () => (await sections.getByRole("button", { name: "Usage" }).isVisible()) && (await sections.getByRole("button", { name: "Send feedback" }).count()) === 0);
  await shot("02-settings");
  await page.goto(`${ui}/feedback`);
  await check("Its old address says so instead of showing a form", async () => (await page.getByText("This Linklog server doesn’t take feedback.").isVisible()) && (await page.getByRole("region", { name: "Send feedback" }).getByRole("textbox").count()) === 0);
  await shot("03-page");
}) satisfies Journey;
