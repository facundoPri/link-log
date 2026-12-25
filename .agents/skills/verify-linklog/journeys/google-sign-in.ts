// google-sign-in (FAC-628): Continue with Google and Connect Google on the real screens, with a fake Google and every request
// that leaves the instance blocked. A new account in one step, coming back, cancelling, an unverified address, an address that
// already has an account (refused, then connected from Settings after its password), an old session that must prove it again by
// password and by email link, disconnecting, another account, sign-out and deletion. Mouse, keyboard, and 1280, 390 and 320 px.
// It leaves Demo A as it found them: with a password only.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { waitForMail } from "../../../../scripts/lib/local-mail";
import { fakeGoogle } from "../scripts/google";
import { settle, widthSweep } from "../scripts/helpers";
import type { Locator } from "playwright-core";
import type { Journey } from "../scripts/journey";

const RUN = resolve(readFileSync(".cache/verify-linklog/current", "utf8").trim());

export default (async ({ page, api, ui, accounts, pageAs, fixture, step, check, shot, aria, note, d1 }) => {
  process.env.LINKLOG_MAIL_DIR = resolve(RUN, ".wrangler/tmp/email");
  const sweep = { page, check, shot, note };
  const stamp = Date.now() % 1_000_000;
  const demo = accounts[0]!;
  const nora = { sub: `nora-${stamp}`, email: `nora-${stamp}@linklog.test` };
  const google = await fakeGoogle(page, ui, [nora, { sub: `ghost-${stamp}`, email: `ghost-${stamp}@linklog.test`, verified: false }, { sub: `demo-a-${stamp}`, email: demo.email }]);

  const button = page.getByRole("button", { name: "Continue with Google" });
  const signInHeading = page.getByRole("heading", { name: "Sign in", exact: true });
  const footer = (email: string) => page.getByRole("button", { name: email });
  const account = page.getByRole("region", { name: "Account" });
  const dialog = page.getByRole("alertdialog");
  const focused = (control: Locator) => control.evaluate((el) => el === document.activeElement);
  const status = (path: string) => page.evaluate((p) => fetch(`/api${p}`).then((r) => r.status), path);
  const providersOf = (email: string) => d1('SELECT a.providerId p FROM account a JOIN "user" u ON u.id=a.userId WHERE u.email=? ORDER BY 1', email).map((r) => r.p).join();
  const userId = (email: string) => d1('SELECT id FROM "user" WHERE email=?', email)[0]?.id as string | undefined;
  /** How many links the page's own session has; -1 when it is refused. */
  const links = () => page.evaluate(() => fetch("/api/library").then(async (r) => (r.ok ? ((await r.json()) as { links: unknown[] }).links.length : -1)));
  const signOut = async (email: string) => {
    await footer(email).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await check(`${email.split("@")[0]} is signed out`, () => signInHeading.isVisible());
    await check("The server agrees", async () => (await status("/library")) === 401);
  };

  await step("Signed out, the sign-in and sign-up screens offer Google");
  const demoLink = fixture("article", "demo-only");
  await api.send("POST", "/links", { url: demoLink });
  await check("Demo A has a link of their own", async () => (await api.link(demoLink))?.processing === false, { timeout: 60_000 });
  await page.context().clearCookies();
  await page.goto(ui);
  await check("Continue with Google is offered", () => button.isVisible());
  await check("With what a newcomer agrees to", () => page.getByRole("link", { name: "Privacy Policy" }).isVisible());
  await aria("01-sign-in");
  await widthSweep(sweep, "01-sign-in");
  await page.getByRole("button", { name: "Create an account" }).click();
  await check("Sign-up offers it too", () => button.isVisible());
  await widthSweep(sweep, "01-sign-up");
  await page.getByRole("button", { name: "Sign in with a password" }).click();

  await step("With the keyboard: a new address gets its account in one step");
  await page.getByRole("textbox", { name: "Email" }).focus();
  for (let i = 0; i < 10 && !(await focused(button)); i++) await page.keyboard.press("Tab");
  await check("Tab reaches it", () => focused(button));
  await shot("02-keyboard-focus");
  await page.keyboard.press("Enter");
  await check("The account page opens", () => page.getByRole("heading", { name: "Fake Google" }).isVisible());
  await note("asked-google", { ...google.asked[0], state: "(hidden)", code_challenge: "(hidden)" });
  await check("Asked only for the address", () => google.asked[0]!.scope!.split(" ").sort().join() === "email,openid");
  await google.pick(nora.email);
  await check("The library opens, empty", async () => (await footer(nora.email).isVisible()) && (await links()) === 0);
  await settle(page);
  await shot("03-new-account");
  await check("Google is its only way in, and no token was kept", () => providersOf(nora.email) === "google" && d1("SELECT 1 FROM account WHERE providerId='google' AND (accessToken IS NOT NULL OR refreshToken IS NOT NULL OR idToken IS NOT NULL)").length === 0);
  const noraId = userId(nora.email);

  await step("Sign out, and come back with Google");
  await signOut(nora.email);
  await button.click();
  await google.pick(nora.email);
  await check("The same account opens", async () => (await footer(nora.email).isVisible()) && userId(nora.email) === noraId);
  await signOut(nora.email);

  await step("Cancelling, and an address Google has not verified");
  await button.click();
  await google.cancel();
  await check("Cancelling says nothing changed", () => page.getByRole("status").getByText("nothing changed").isVisible());
  await settle(page);
  await shot("04-cancelled");
  await button.click();
  await google.pick(`ghost-${stamp}@linklog.test`);
  await check("An unverified address is refused", () => page.getByRole("alert").getByText("hasn’t verified").isVisible());
  await settle(page);
  await shot("05-unverified");
  await check("It made no account", () => !userId(`ghost-${stamp}@linklog.test`));

  await step("An address that already has an account: refused, with the way to connect it");
  await button.click();
  await google.pick(demo.email);
  await check("It says to sign in the current way", () => page.getByRole("status").getByText("already has a Linklog account").isVisible());
  await check("Nobody was signed in and nothing was connected", async () => (await status("/library")) === 401 && providersOf(demo.email) === "credential");
  await settle(page);
  await widthSweep(sweep, "06-has-account");
  await page.getByRole("textbox", { name: "Email" }).fill(demo.email);
  await page.getByLabel("Password", { exact: true }).fill(demo.password);
  // Starting the instance signs in too, and the server allows five a minute: a refusal is tried again.
  await check("Signing in leads to Settings › Account, where Google can be connected", async () => {
    if (await account.getByRole("button", { name: "Connect Google" }).isVisible()) return true;
    if (!(await page.getByText("Too many attempts").isVisible())) return void (await page.keyboard.press("Enter"), await Bun.sleep(1500));
    await Bun.sleep(5000);
    await page.keyboard.press("Enter");
    await Bun.sleep(1500);
  }, { timeout: 100_000 });
  await settle(page);
  await widthSweep(sweep, "07-settings");

  await step("Connect Google: an explicit step, for that address only");
  await account.getByRole("button", { name: "Connect Google" }).click();
  await check("Just signed in, it asks to confirm, with the keyboard on the button", async () => (await dialog.getByRole("heading", { name: "Connect Google?" }).isVisible()) && (await focused(dialog.getByRole("button", { name: "Continue to Google" }))));
  await settle(page);
  await aria("08-confirm");
  await widthSweep(sweep, "08-confirm");
  await page.keyboard.press("Escape");
  await check("Escape leaves without connecting, back on the button", async () => (await dialog.count()) === 0 && (await focused(account.getByRole("button", { name: "Connect Google" }))) && providersOf(demo.email) === "credential");
  await page.keyboard.press("Enter");
  await dialog.getByRole("button", { name: "Continue to Google" }).click();
  await google.pick(nora.email);
  await check("Another address is refused, naming the right one", () => page.getByText(`Choose the one that uses ${demo.email}`).isVisible());
  await settle(page);
  await shot("09-other-address");
  await account.getByRole("button", { name: "Connect Google" }).click();
  await dialog.getByRole("button", { name: "Continue to Google" }).click();
  await google.cancel();
  await check("Cancelling at Google connects nothing", async () => (await page.getByText("Google wasn’t connected.").isVisible()) && providersOf(demo.email) === "credential");
  await account.getByRole("button", { name: "Connect Google" }).click();
  await dialog.getByRole("button", { name: "Continue to Google" }).click();
  await google.pick(demo.email);
  await check("Its own address is connected", async () => (await page.getByText("Google is connected.").isVisible()) && providersOf(demo.email) === "credential,google");
  await check("The outcome is out of the address, so a reload doesn't repeat it", () => new URL(page.url()).search === "");
  await check("Settings offers to disconnect it", () => account.getByRole("button", { name: "Disconnect Google" }).isVisible());
  await settle(page);
  await widthSweep(sweep, "10-connected");

  await step("Another account sees none of it");
  const other = await pageAs(1);
  await fakeGoogle(other, ui, []);
  await other.goto(`${ui}/settings/account`);
  await check("Demo B has no Google connected", () => other.getByRole("button", { name: "Connect Google" }).isVisible());
  await check("Nor Demo A's link", async () => {
    const { ok, text } = await other.evaluate(() => fetch("/api/library").then(async (r) => ({ ok: r.ok, text: await r.text() })));
    return ok && !text.includes("demo-only");
  });

  await step("An old session proves it again: the password");
  const age = () => d1('UPDATE session SET createdAt=? WHERE userId=?', new Date(Date.now() - 3 * 3_600_000).toISOString(), userId(demo.email)!);
  age();
  await page.reload();
  await account.getByRole("button", { name: "Disconnect Google" }).click();
  await check("It asks for the password first", async () => (await dialog.getByRole("heading", { name: "Confirm it’s you" }).isVisible()) && (await dialog.getByLabel("Password").evaluate((el) => el === document.activeElement)));
  await settle(page);
  await aria("11-prove");
  await widthSweep(sweep, "11-prove");
  await page.keyboard.type("not the password");
  await page.keyboard.press("Enter");
  await check("A wrong one is refused", () => dialog.getByRole("alert").getByText("Wrong password.").isVisible());
  await shot("12-wrong-password");
  await dialog.getByLabel("Password").fill(demo.password);
  await page.keyboard.press("Enter");
  await check("The right one leads to the confirmation, without leaving Settings", () => dialog.getByRole("heading", { name: "Disconnect Google?" }).isVisible());
  await settle(page);
  await shot("13-disconnect");
  await check("The keyboard starts on Cancel", () => focused(dialog.getByRole("button", { name: "Cancel" })));
  await dialog.getByRole("button", { name: "Disconnect" }).click();
  await check("Google is disconnected", async () => (await account.getByRole("button", { name: "Connect Google" }).isVisible()) && providersOf(demo.email) === "credential");

  await step("Or an email link, which comes back to Settings");
  age();
  await page.reload();
  await account.getByRole("button", { name: "Connect Google" }).click();
  const since = Date.now();
  await dialog.getByRole("button", { name: "Email me a sign-in link instead" }).click();
  await check("It says where to look", () => dialog.getByRole("heading", { name: "Check your inbox" }).isVisible());
  await settle(page);
  await check("The keyboard went on to the new step", () => focused(dialog.getByRole("button", { name: "Close" })));
  await shot("14-email-link");
  await page.goto(await waitForMail(demo.email, "magic", since));
  await account.getByRole("button", { name: "Connect Google" }).click();
  await check("Now it only asks to confirm", () => dialog.getByRole("button", { name: "Continue to Google" }).isVisible());
  await dialog.getByRole("button", { name: "Continue to Google" }).click();
  await google.pick(demo.email);
  await check("Connected again", async () => (await page.getByText("Google is connected.").isVisible()) && providersOf(demo.email) === "credential,google");

  await step("Google now opens the account that already existed");
  await page.getByRole("button", { name: "Close settings" }).click();
  await signOut(demo.email);
  await button.click();
  await google.pick(demo.email);
  await check("With its library", async () => (await footer(demo.email).isVisible()) && (await page.evaluate(() => fetch("/api/library").then((r) => r.text()))).includes("demo-only"));
  await check("And there is one account for the address", () => d1('SELECT count(*) n FROM "user" WHERE email=?', demo.email)[0]!.n === 1);
  await settle(page);
  await shot("15-existing-account");
  await signOut(demo.email);

  await step("Deleting an account made with Google; Google then starts an empty one");
  await button.click();
  await google.pick(nora.email);
  await check("Nora is in", () => footer(nora.email).isVisible());
  await page.goto(`${ui}/settings/account`);
  await account.getByRole("button", { name: "Delete account" }).click();
  await dialog.getByRole("textbox").fill(nora.email);
  await dialog.getByRole("button", { name: "Delete account" }).click();
  await check("It is gone, with its Google row", async () => (await page.getByText("Your account was deleted.").isVisible()) && !userId(nora.email) && d1("SELECT 1 FROM account WHERE accountId=?", nora.sub).length === 0);
  await button.click();
  await google.pick(nora.email);
  await check("The same Google account starts anew", async () => (await footer(nora.email).isVisible()) && userId(nora.email) !== noraId && (await links()) === 0);
  await settle(page);
  await shot("16-anew");
  // Without a password, an old session can only prove it by email.
  d1("UPDATE session SET createdAt=? WHERE userId=?", new Date(Date.now() - 3 * 3_600_000).toISOString(), userId(nora.email)!);
  await page.goto(`${ui}/settings/account`);
  await account.getByRole("button", { name: "Disconnect Google" }).click();
  await check("Without a password it offers the email link, with the keyboard on it", async () => (await dialog.getByLabel("Password").count()) === 0 && (await focused(dialog.getByRole("button", { name: "Email me a link" }))));
  await settle(page);
  await shot("17-no-password");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Close settings" }).click();

  await step("Demo A goes back to a password only");
  await signOut(nora.email);
  await button.click();
  await google.pick(demo.email);
  await check("Demo A is in", () => footer(demo.email).isVisible());
  await page.goto(`${ui}/settings/account`);
  await account.getByRole("button", { name: "Disconnect Google" }).click();
  await dialog.getByRole("button", { name: "Disconnect" }).click();
  await check("Google is disconnected again", () => providersOf(demo.email) === "credential");
  await note("blocked-hosts", [...google.blocked]);
  await check("The app asked Google for nothing but the sign-in", () => [...google.blocked].every((host) => !/google/.test(host)));
}) satisfies Journey;
