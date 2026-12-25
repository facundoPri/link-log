// google-off (FAC-628): a server without its whole Google configuration offers it nowhere, and its routes answer 404.
//
// Needs an instance with half of it:
//   bun $V up --var GOOGLE_CLIENT_SECRET=
import { fakeGoogle } from "../scripts/google";
import { settle } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";

export default (async ({ page, ui, step, check, shot }) => {
  await fakeGoogle(page, ui, []);
  await step("Settings › Account");
  await page.goto(`${ui}/settings/account`);
  const account = page.getByRole("region", { name: "Account" });
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/auth/list-accounts");
  await page.reload();
  await check("The server answered that it has none", async () => (await answered).status() === 404);
  await settle(page);
  await check("Nothing mentions Google", async () => (await account.getByRole("button", { name: "Sign out" }).isVisible()) && (await page.getByText("Google").count()) === 0);
  await shot("01-settings");

  await step("The sign-in screens");
  await page.context().clearCookies();
  const told = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/sign-in-methods");
  await page.goto(ui);
  await check("The page was told so", async () => (await (await told).json()).google === false);
  await settle(page);
  await check("Sign in has no Google", async () => (await page.getByRole("button", { name: "Email me a sign-in link" }).isVisible()) && (await page.getByText("Google").count()) === 0);
  await shot("02-sign-in");
  await page.getByRole("button", { name: "Create an account" }).click();
  await check("Nor sign up", async () => (await page.getByRole("heading", { name: "Create your account" }).isVisible()) && (await page.getByText("Google").count()) === 0);

  await step("The routes");
  const post = (path: string, data: object) => page.context().request.post(`${ui}/api/auth/${path}`, { headers: { origin: ui }, data }).then((r) => r.status());
  await check("Starting it is 404", async () => (await post("sign-in/social", { provider: "google", callbackURL: "/" })) === 404 && (await post("link-social", { provider: "google", callbackURL: "/" })) === 404);
  await check("So is its callback", async () => (await page.context().request.get(`${ui}/api/auth/callback/google?code=x&state=y`)).status() === 404);
}) satisfies Journey;
