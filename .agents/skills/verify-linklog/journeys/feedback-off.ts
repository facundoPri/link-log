// feedback-off (FAC-639): a server whose inbox is not set up and in use has nobody to read feedback, so nothing offers to
// send it. An ADMIN_EMAILS left from before the operations web changes nothing, and FEEDBACK_INBOX alone is not enough.
//
// Needs an instance without the operations web:
//   bun $V up --var ADMIN_EMAILS=demo-a@linklog.test --var FEEDBACK_INBOX=1
import type { Journey } from "../scripts/journey";
import { onlyLibrary, settle } from "../scripts/helpers";

export default (async ({ page, api, ui, step, check, shot }) => {
  await step("The server says it takes no feedback");
  const refused = await api.get("/feedback").then(() => "ok", (e: Error) => e.message);
  await check("API: 404", () => refused.includes("→ 404"));

  await step("Demo A, who ADMIN_EMAILS names, has nothing to run the server with");
  await check("API: the settings don't mention it", async () => !JSON.stringify(await api.get("/settings")).includes("admin"));
  for (const path of ["/admin/feedback", "/admin/usage", "/admin/alerts", "/ops/session", "/ops/feedback", "/ops/usage", "/ops/alerts"])
    await check(`API: ${path} is 404`, () => api.get(path).then(() => false, (e: Error) => e.message.includes("→ 404")));
  for (const path of ["/admin", "/admin/feedback", "/admin/alerts"]) {
    await page.goto(ui + path);
    await check(`${path} is only the library`, () => onlyLibrary(page));
  }
  await shot("00-admin-page");
  await page.goto(ui);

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
