// nested-routes: the built app, as the Worker serves it, opens and reloads at every address a person can land on, not
// only at `/`. The dev UI server links its files on its own, so the journey visits the Worker (`worker`) itself; the
// session cookie is good for both ports. It also comes back to Settings › Slack through the real callback without
// ever visiting Slack: the state is read from the install's redirect, which is not followed, and the QA Worker's own
// fake of Slack answers the code.
// `up` reuses an existing dist/, and --ops, which builds, also starts the operations web:
//   LINKLOG_QA_OFFLINE=1 verify.ts up --ops
//   LINKLOG_QA_OFFLINE=1 verify.ts run <this file>
import type { Locator, Page, Response } from "playwright-core";
import { fakeSlackCode } from "../../../../qa/video/fake-slack";
import type { Journey } from "../scripts/journey";
import { settle } from "../scripts/helpers";

type Screen = (page: Page) => Locator;
const region = (name: string): Screen => (page) => page.getByRole("region", { name, exact: true });
const section = (name: string): Screen => (page) => page.getByRole("main").getByRole("heading", { name, exact: true });
const library: Screen = (page) => page.getByRole("button", { name: "Add link" }).first();
const signIn: Screen = (page) => page.getByLabel("Password");

const SIGNED_IN: Record<string, Screen> = {
  "/": library,
  "/settings": region("Account"),
  "/settings/": region("Account"),
  "/settings/account": region("Account"),
  "/settings/usage": region("Usage"),
  "/settings/browser": region("Browser"),
  "/settings/api-keys": region("API keys"),
  "/settings/slack": region("Slack"),
  "/settings/feedback": region("Send feedback"),
  "/feedback": region("Send feedback"),
  "/admin": library,
};
/** The operations web, a site of its own. */
const OPERATIONS: Record<string, Screen> = {
  "/": section("Usage and costs"),
  "/feedback": section("Feedback"),
  "/alerts": section("Alerts"),
  "/alerts/": section("Alerts"),
};
const SIGNED_OUT: Record<string, Screen> = {
  "/": signIn,
  "/settings/slack": signIn,
  "/reset-password": (page) => page.getByRole("heading", { level: 1, name: "Reset link expired" }),
  "/privacy": (page) => page.getByRole("heading", { level: 1, name: /privacy/i }),
};

export default (async ({ page, ops, worker, step, check, shot, note }) => {
  const outside = new Set<string>();
  /** Nothing leaves the machine; what tried to is written down. */
  const stayLocal = (p: Page) =>
    p.context().route((url) => /^https?:$/.test(url.protocol) && url.hostname !== "127.0.0.1", (route) => {
      outside.add(new URL(route.request().url()).hostname);
      return route.abort();
    });
  /** The scripts and styles a load got from the Worker: address, status and type. */
  const filesOf = async (p: Page, load: () => Promise<unknown>) => {
    const files: string[] = [];
    const onResponse = (r: Response) => {
      if (["script", "stylesheet"].includes(r.request().resourceType())) files.push(`${new URL(r.url()).pathname} ${r.status()} ${r.headers()["content-type"]}`);
    };
    p.on("response", onResponse);
    await load();
    p.off("response", onResponse);
    return files;
  };
  const shows = (p: Page, screen: Screen) => screen(p).waitFor({ timeout: 5000 }).then(() => true, () => false);

  /** Opens and reloads every address first, so the note has all of them even when the first check fails. */
  const visit = async (p: Page, screens: Record<string, Screen>, name: string, site = worker) => {
    const seen: Record<string, { opens: boolean; reloads: boolean; files: string[] }> = {};
    for (const [address, screen] of Object.entries(screens)) {
      const files = await filesOf(p, () => p.goto(site + address));
      const opens = await shows(p, screen);
      files.push(...(await filesOf(p, () => p.reload())));
      seen[address] = { opens, reloads: await shows(p, screen), files: [...new Set(files)] };
    }
    await note(name, seen);
    for (const [address, { opens, reloads, files }] of Object.entries(seen)) {
      await check(`${name}: ${address} opens and reloads`, () => (opens && reloads) || Promise.reject(new Error(`opens=${opens} reloads=${reloads} files=${files.join(", ")}`)), { timeout: 500 });
      // The policy is a page of its own, without files; every other address is the app, with one script and one stylesheet.
      const types = address === "/privacy" ? [] : ["css", "javascript"];
      await check(`${name}: ${address} gets its files as scripts and styles`, () => files.map((f) => / 200 text\/(javascript|css)/.exec(f)?.[1]).sort().join() === types.join(), { timeout: 500 });
    }
  };

  await stayLocal(page);
  // Two captures of whatever these show, blank or not; the checks on every address follow.
  await step("Settings › Slack by its own address");
  await page.goto(`${worker}/settings/slack`);
  await shows(page, region("Slack"));
  await settle(page);
  await shot("01-settings-slack");

  await step("Every signed-in address opens and reloads");
  await visit(page, SIGNED_IN, "signed-in");

  await step("Every address of the operations web opens and reloads");
  const operator = await ops.pageAs();
  await stayLocal(operator);
  await visit(operator, OPERATIONS, "operations", ops.url);
  await settle(operator);
  await shot("02-operations-alerts", operator);

  await step("Back from Slack: the callback lands on Settings › Slack and says how it went");
  /** Starts an install as "Add to Slack" does, up to the redirect to Slack, and returns the state Slack would send back. */
  const install = async () => {
    const cookies = (await page.context().cookies(worker)).map((c) => `${c.name}=${c.value}`).join("; ");
    const answer = await fetch(`${worker}/api/slack/install`, { headers: { Cookie: cookies }, redirect: "manual" });
    const [name, value] = answer.headers.get("set-cookie")!.split(";")[0]!.split(/=(.*)/s) as [string, string];
    // With the Worker's own domain and path, so the callback can delete it.
    await page.context().addCookies([{ name, value, domain: new URL(worker).hostname, path: "/api/slack" }]);
    return new URL(answer.headers.get("location")!).searchParams.get("state")!;
  };
  const back = (query: Record<string, string>) => page.goto(`${worker}/api/slack/callback?${new URLSearchParams(query)}`);
  const says = async (text: string) => (await page.getByText(text).isVisible()) && (await region("Slack")(page).isVisible());

  const cancelled = await install();
  await back({ state: cancelled, error: "access_denied" });
  await check("Cancelled at Slack: a toast says so over Settings › Slack", () => says("Linklog wasn't added to Slack."));
  await check("The outcome left the address", () => page.url() === `${worker}/settings/slack`);
  await back({ state: cancelled, error: "access_denied" });
  await check("The same return again: refused, still on Settings › Slack", () => says("That Slack sign-in didn't match this browser."));
  await back({ state: await install(), code: fakeSlackCode("T0NESTED", "QA Nested Routes", "U_A1") });
  await check("Connected: a toast says so over Settings › Slack", () => says("Linklog was added to Slack."));
  await check("The workspace is listed", () => page.getByRole("heading", { name: "QA Nested Routes" }).isVisible());
  await settle(page);
  await shot("03-back-from-slack");
  await page.reload();
  await page.getByRole("heading", { name: "QA Nested Routes" }).waitFor();
  await settle(page);
  const repeated = await page.getByText("Linklog was added to Slack.").count();
  await check("A reload keeps the workspace and does not say it again", () => repeated === 0, { timeout: 500 });

  await step("Signed out: the public pages, and sign-in at a nested address");
  const visitor = await (await page.context().browser()!.newContext()).newPage();
  await stayLocal(visitor);
  await visit(visitor, SIGNED_OUT, "signed-out");
  await visitor.goto(`${worker}/settings/slack`);
  await shows(visitor, signIn);
  await shot("04-signed-out", visitor);
  await visitor.context().close();

  await note("outside", [...outside]);
  await check("The pages asked for no outside host but the font's, which was refused", () => [...outside].join() === "fonts.googleapis.com", { timeout: 500 });
}) satisfies Journey;
