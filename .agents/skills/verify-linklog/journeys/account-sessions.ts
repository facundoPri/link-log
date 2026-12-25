// account-sessions (FAC-643): what a session gives access to, on workerd and D1 instead of the Worker tests' stand-in.
// Two accounts never see each other's links, and a session that signed out stops working on the next request while the
// account's other session goes on. An expired session stops working too.
import type { Journey } from "../scripts/journey";

export default (async ({ page, api, apiAs, pageAs, d1, accounts, fixture, step, check, shot, note }) => {
  const origin = new URL(page.url()).origin;
  const status = (path: string, cookie = "") => fetch(origin + path, { headers: { cookie } }).then((r) => r.status);

  await step("A link saved by Demo A stays out of Demo B's library");
  const url = fixture("article", "a-only");
  const { id } = (await api.send("POST", "/links", { url })) as { id: string };
  await check("Demo A has the link", async () => (await api.library()).links.some((l) => l.id === id));
  await check("Demo B's library does not have it", async () => !(await apiAs(1).library()).links.some((l) => l.id === id));
  const pageB = await pageAs(1);
  await check("Demo B's page shows Demo B's account", () => pageB.getByRole("button", { name: /demo-b@linklog\.test/ }).first().isVisible());
  const foreign = await pageB.evaluate((path) => fetch(path).then((r) => r.status), `/api/links/${id}/content`);
  await check("Demo B gets a 404 for its content", () => foreign === 404);

  await step("Demo A signs in on a second browser");
  const context = await page.context().browser()!.newContext({ viewport: page.viewportSize() });
  const second = await context.newPage();
  await second.goto(origin);
  await second.getByLabel("Email").fill(accounts[0]!.email);
  await second.getByLabel("Password", { exact: true }).fill(accounts[0]!.password);
  await second.getByRole("button", { name: "Sign in", exact: true }).click();
  const account = second.getByRole("button", { name: /demo-a@linklog\.test/ }).first();
  await check("The second browser shows Demo A's library", () => account.isVisible());
  await shot("second-browser", second);
  const cookie = (await context.cookies(origin)).map((c) => `${c.name}=${c.value}`).join("; ");
  const signedIn = await status("/api/library", cookie);
  await check("The new session reads the library", () => signedIn === 200);

  await step("Signing out there ends that session only");
  await account.click();
  await second.getByRole("menuitem", { name: "Sign out" }).click();
  await check("The second browser is back at sign-in", () => second.getByLabel("Email").isVisible());
  const after = { signedOutCookie: await status("/api/library", cookie), noCookie: await status("/api/library"), firstSession: await page.evaluate(() => fetch("/api/library").then((r) => r.status)) };
  await check("Its cookie, sent again, is a 401", () => after.signedOutCookie === 401);
  await check("No cookie is a 401", () => after.noCookie === 401);
  await check("The first session still reads the library", () => after.firstSession === 200);

  await step("A session that expires stops working on the next request");
  const signIn = await fetch(`${origin}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ email: accounts[0]!.email, password: accounts[0]!.password }),
  });
  await check("The third sign-in is accepted", () => signIn.status === 200); // 429 after 5 in a minute
  const expiring = signIn.headers.getSetCookie().map((c) => c.split(";")[0]!).join("; ");
  const token = decodeURIComponent(expiring.split("session_token=")[1]!).split(".")[0]!;
  const beforeExpiry = await status("/api/library", expiring);
  d1(`UPDATE session SET "expiresAt"='2000-01-01T00:00:00.000Z' WHERE token=?`, token);
  const expired = await status("/api/library", expiring);
  await note("statuses", { foreign, signedIn, ...after, beforeExpiry, expired });
  await check("It read the library before", () => beforeExpiry === 200);
  await check("It is a 401 after", () => expired === 401);
  await shot("first-session");
  await context.close();
}) satisfies Journey;
