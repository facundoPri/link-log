// FAC-641: a visitor who signs up reads where their data goes: the consent on the form and the policy it opens.
import type { Journey } from "../scripts/journey";
import { widthSweep } from "../scripts/helpers";

export default (async (j) => {
  const { page, check, step, aria } = j;
  await step("Signed out, open the sign-up form");
  await page.context().clearCookies();
  await page.reload();
  await page.getByRole("button", { name: "Create an account" }).click();
  await check("The consent covers providers outside Argentina, not only in the United States", () =>
    page.getByText("the transfer and processing of your data by our providers outside Argentina, mainly in the United States.").isVisible());
  await widthSweep(j, "sign-up");

  await aria("sign-up");

  await step("Open the policy from the consent");
  const [tab] = await Promise.all([page.context().waitForEvent("page"), page.getByRole("link", { name: "Privacy Policy" }).click()]);
  await check("The link opens the policy in a new tab", () => tab.getByRole("heading", { name: "Linklog Privacy Policy" }).isVisible());
  const url = tab.url();
  await tab.close();

  // Captures are of the journey's own page, so the policy is read there.
  await step("Read where TypeSafe processes data");
  await page.goto(url);
  await check("The TypeSafe row names the three regions", async () => {
    const row = await page.getByRole("row", { name: /^TypeSafe/ }).innerText();
    return ["United States", "European Union", "Asia Pacific"].every((region) => row.includes(region));
  });
  const claim = page.getByText("not before January 16, 2027");
  await check("The policy says the change has not happened yet", async () => (await claim.innerText()).includes("Until TypeSafe makes that change"));
  await claim.scrollIntoViewIfNeeded();
  await widthSweep(j, "policy");
}) satisfies Journey;
