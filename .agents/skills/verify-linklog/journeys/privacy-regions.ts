// FAC-641: a visitor who signs up reads where their data goes: the consent on the form and the policy it opens.
import type { Journey } from "../scripts/journey";
import { widthSweep } from "../scripts/helpers";

export default (async (j) => {
  const { page, check, step, shot, aria } = j;
  await step("Signed out, open the sign-up form");
  await page.context().clearCookies();
  await page.reload();
  await page.getByRole("button", { name: "Create an account" }).click();
  await check("The consent covers providers outside Argentina, not only in the United States", () =>
    page.getByText("the transfer and processing of your data by our providers outside Argentina, mainly in the United States.").isVisible());
  await widthSweep(j, "sign-up");

  await step("Open the policy from the consent");
  const [policy] = await Promise.all([page.context().waitForEvent("page"), page.getByRole("link", { name: "Privacy Policy" }).click()]);
  await policy.waitForLoadState();
  await check("The TypeSafe row names the three regions", async () => {
    const row = await policy.getByRole("row", { name: /^TypeSafe/ }).innerText();
    return ["United States", "European Union", "Asia Pacific"].every((region) => row.includes(region));
  });
  const claim = policy.getByText("not before January 16, 2027");
  await check("The policy says the change has not happened yet", async () => (await claim.innerText()).includes("Until TypeSafe makes that change"));
  await claim.scrollIntoViewIfNeeded();
  await widthSweep({ ...j, page: policy }, "policy");
  await policy.close();
  await aria("sign-up");
  await shot("sign-up");
}) satisfies Journey;
