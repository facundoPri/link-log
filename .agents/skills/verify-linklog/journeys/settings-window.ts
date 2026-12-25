// settings-window (FAC-648): Settings in a window over the library. The library keeps its search, selection and open link
// behind it; the search goes to the option itself; each section has an address; Back, Escape and the keyboard do what they
// do elsewhere; only the open section scrolls; a phone sees the list or one section. The hourly link limit, reached for
// real, leads to Usage.
import type { Journey } from "../scripts/journey";
import { openSection, settle, widthSweep } from "../scripts/helpers";

export default (async ({ page, api, apiAs, ui, fixture, step, check, shot, aria, note, d1 }) => {
  const dialog = page.getByRole("dialog", { name: "Settings" });
  const search = page.getByRole("combobox", { name: "Search settings" });
  const found = page.getByRole("listbox", { name: "Settings found" }).getByRole("option");
  const section = (name: string) => page.getByRole("region", { name, exact: true });
  const path = () => { const u = new URL(page.url()); return u.pathname + u.search; };
  const focused = () => page.evaluate(() => { const el = document.activeElement; return el?.id || el?.getAttribute("aria-label") || el?.textContent?.trim() || ""; });
  const account = page.locator("[data-account]");

  await step("Set up: links, a key, and a library with a search, a selection and an open link");
  const urls = [1, 2, 3].map((n) => fixture("article", `w${n}`));
  await api.send("POST", "/import", { urls });
  await check("API: the links settled", async () => { const all = await Promise.all(urls.map((u) => api.link(u))); return all.every((l) => l && !l.processing); }, { timeout: 90_000 });
  const keyName = `Desk ${Date.now() % 100000}`;
  await api.send("POST", "/auth/api-key/create", { name: keyName });
  await page.reload();
  const libSearch = page.getByPlaceholder(/Search/).first();
  const title = (await api.link(urls[0]!)).title as string;
  await libSearch.fill("qa.example");
  await page.getByRole("checkbox", { name: `Select ${title}` }).first().click();
  const selected = page.getByRole("button", { name: "1 selected" });
  await check("One link is selected", () => selected.isVisible());

  await step("The account menu opens Settings over it, with the keyboard, on Account");
  await account.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Settings" }).press("Enter");
  await check("It opens at /settings, on Account, with the search ready", async () => (await dialog.isVisible()) && path() === "/settings" && (await section("Account").getByText("demo-a@linklog.test").isVisible()) && (await focused()) === "Search settings");
  await settle(page);
  await shot("01-account-1280");
  await aria("01-account-1280");
  for (let i = 0; i < 14; i++) await page.keyboard.press("Tab");
  await check("Tab stays inside", () => page.evaluate(() => !!document.activeElement?.closest("[role=dialog]")));
  await page.locator("[data-pane]").click({ position: { x: 20, y: 300 } });
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("/");

  await step("Escape closes it: the library is as it was, and the focus returns to the account");
  await page.keyboard.press("Escape");
  await check("The search, the selection and the address are the library's", async () => !(await dialog.isVisible()) && path() === "/" && (await libSearch.inputValue()) === "qa.example" && (await selected.isVisible()));
  await check("The focus is on the account", () => account.evaluate((el) => el === document.activeElement));

  await step("The search goes to an option, by its name or another word for it");
  await account.click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await search.fill("token");
  await check("Create a key answers to token", async () => (await found.first().textContent())?.startsWith("Create a key"));
  await settle(page);
  await shot("02-search");
  await page.keyboard.press("Enter");
  await check("Enter opens API keys with the keyboard in the name", async () => path() === "/settings/api-keys" && (await section("API keys").getByLabel("Name").evaluate((el) => el === document.activeElement)));
  await search.fill(keyName);
  await check("A key is found by its name", async () => (await found.count()) === 1 && (await found.first().textContent())!.startsWith(keyName));
  await page.keyboard.press("Enter");
  await check("It goes to that key's row", () => page.evaluate((n) => !!document.activeElement?.closest("[data-option]")?.textContent?.includes(n), keyName));
  await shot("03-found-key");
  await search.fill("runs");
  await page.keyboard.press("Enter");
  await check("From one section to an option of another", async () => path() === "/settings/usage" && (await section("Usage").getByRole("heading", { name: /^Runs in/ }).isVisible()));
  await search.fill("zzzz");
  await check("Nothing found says so", () => page.getByText("Nothing matches “zzzz”.").isVisible());
  await page.keyboard.press("Escape");
  await check("Escape clears the search first", async () => (await search.inputValue()) === "" && (await dialog.isVisible()));
  await search.press("Escape");
  await check("and then closes", async () => !(await dialog.isVisible()));
  await page.goBack();
  await check("Back opens the section it was on", async () => (await section("Usage").isVisible()) && path() === "/settings/usage");

  await step("A new key is shown once, also when the server answers while another section is open");
  await page.route("**/api/auth/api-key/create", async (route) => { await new Promise((r) => setTimeout(r, 1200)); await route.fallback(); });
  await openSection(page, "API keys");
  await section("API keys").getByLabel("Name").fill("Slow key");
  await section("API keys").getByRole("button", { name: "Create key" }).click();
  await openSection(page, "Usage");
  await page.waitForTimeout(2000);
  await openSection(page, "API keys");
  await check("The secret is there to copy", () => section("API keys").getByLabel("New API key").isVisible());
  await section("API keys").getByRole("button", { name: "Done" }).click();
  await openSection(page, "Usage");
  await openSection(page, "API keys");
  await check("After Done it is gone", async () => (await section("API keys").getByLabel("New API key").count()) === 0 && (await section("API keys").getByText("Slow key").isVisible()));

  await step("Only the open section scrolls");
  await page.setViewportSize({ width: 1280, height: 520 });
  const scrolled = await page.locator("[data-pane]").evaluate((el) => { el.scrollTo(0, 400); return { pane: el.scrollTop, page: document.scrollingElement!.scrollTop, body: document.documentElement.scrollHeight <= innerHeight }; });
  await check("The section moved, the page and the window did not", () => scrolled.pane > 0 && scrolled.page === 0 && scrolled.body);
  await page.setViewportSize({ width: 1280, height: 820 });

  await step("Every section opens from its address, at every width");
  for (const [at, name] of [["account", "Account"], ["usage", "Usage"], ["browser", "Browser"], ["api-keys", "API keys"], ["slack", "Slack"]] as const) {
    await page.goto(`${ui}/settings/${at}`);
    await check(`/settings/${at} opens ${name}`, () => section(name).isVisible());
    await page.waitForLoadState("networkidle");
    await widthSweep({ page, check, note, shot }, `04-${at}`);
  }
  await check("The library is behind it", async () => (await page.getByRole("button", { name: "Add link", includeHidden: true }).count()) > 0);
  await page.goto(`${ui}/settings/nothing`);
  await check("An address that is no section opens Account", () => section("Account").isVisible());

  await step("A section that can't be read says so, and Try again reads it");
  let fail = true;
  await page.route("**/api/usage/summary", (route) => (fail ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Something went wrong." }) }) : route.fallback()));
  await page.goto(`${ui}/settings/usage`);
  await check("Usage shows the error", () => section("Usage").getByRole("alert").isVisible(), { timeout: 30_000 });
  await shot("05-usage-error");
  fail = false;
  await section("Usage").getByRole("button", { name: "Try again" }).click();
  await check("Usage is there", () => section("Usage").getByText(/links left$/).isVisible());

  await step("On a phone: the list, one section, and Back between them");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 780 });
    await page.goto(ui);
    await page.getByRole("button", { name: "Toggle sidebar" }).click();
    await account.click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    const list = page.getByRole("navigation", { name: "Settings" });
    await check(`${width}px: the list first, with the drawer gone`, async () => (await list.isVisible()) && !(await page.locator("[data-pane]").isVisible()) && (await page.getByRole("dialog").count()) === 1);
    await widthSweep({ page, check, note, shot }, `06-phone-list-${width}`, { widths: [width], height: 780 });
    await openSection(page, "Usage");
    await check(`${width}px: the section takes the screen`, async () => !(await list.isVisible()));
    await page.goBack();
    await check(`${width}px: Back returns to the list, on that row`, async () => (await list.isVisible()) && (await focused()).endsWith("to-usage"));
    await openSection(page, "Usage");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await check(`${width}px: so does the Settings button`, async () => (await list.isVisible()) && path() === "/settings");
    await page.goBack();
    await check(`${width}px: which leaves nothing behind for Back: it returns to the library`, async () => !(await dialog.isVisible()) && path() === "/");
    await page.goForward();
    await list.waitFor();
    await search.fill("speed");
    const first = await found.first().textContent();
    await note(`phone-search-${width}`, first);
    await search.fill("create a key");
    await page.keyboard.press("Enter");
    await check(`${width}px: the search opens the option's section`, async () => path() === "/settings/api-keys" && (await section("API keys").getByLabel("Name").isVisible()));
    await page.goBack();
    await check(`${width}px: Back returns to what was found, with the keyboard in the search`, async () => (await found.count()) > 0 && (await search.evaluate((el) => el === document.activeElement)));
    await search.press("Enter");
    await page.getByRole("button", { name: "Close settings" }).click();
    await check(`${width}px: closing returns to Toggle sidebar`, async () => !(await dialog.isVisible()) && (await focused()) === "Toggle sidebar");
  }
  await page.setViewportSize({ width: 1280, height: 820 });

  await step("The hourly limit, reached: the refused paste says until when and leads to Usage");
  const selectedRow = page.getByRole("checkbox", { name: `Select ${title}` }).first();
  const paste = (text: string) => page.evaluate((t) => { const data = new DataTransfer(); data.setData("text/plain", t); document.body.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })); }, text);
  const save = async (url: string) => { await selectedRow.waitFor(); await paste(url); await page.getByRole("option", { name: /^Save 1 link/ }).click(); };
  const hour = Math.floor(Date.now() / 3_600_000) * 3600;
  const [mine] = d1("SELECT key FROM app_rate_limits WHERE key LIKE 'links:%' AND window_start=? ORDER BY count DESC LIMIT 1", hour);
  d1("UPDATE app_rate_limits SET count=500 WHERE key=?", mine!.key as string);
  await page.goto(ui);
  await save(fixture("article", "over-limit"));
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: "Hourly link limit reached" });
  await check("The toast says it was not saved and when to try again", async () => /This link was not saved\. Save it again after \d+:\d\d/.test((await toast.textContent()) ?? ""));
  await settle(page);
  await shot("07-limit-toast");
  await toast.getByRole("button", { name: "See usage" }).click();
  await check("See usage opens Usage, which says why", async () => path() === "/settings/usage" && (await section("Usage").getByText("No links left").isVisible()) && (await section("Usage").getByText("500 of 500 saved").isVisible()));
  await settle(page);
  await shot("08-usage-no-links-left");
  await check("API: nothing was saved, and Demo B still can", async () => !(await api.link(fixture("article", "over-limit"))) && (await apiAs(1).get("/usage/summary")).quotas.links.used < 500);
  d1("UPDATE app_rate_limits SET count=5 WHERE key=?", mine!.key as string);

  await step("Any other refusal keeps its own words, with no See usage");
  await page.route("**/api/import", (route) => route.fulfill({ status: 429, headers: { "Retry-After": "30" }, contentType: "application/json", body: JSON.stringify({ error: "Too many requests. Try again later.", code: "writes" }) }));
  await page.goto(ui);
  await save(fixture("article", "busy"));
  await check("The message is the server's", async () => (await page.locator("[data-sonner-toast]").filter({ hasText: "Too many requests." }).isVisible()) && (await page.getByRole("button", { name: "See usage" }).count()) === 0);
}) satisfies Journey;
