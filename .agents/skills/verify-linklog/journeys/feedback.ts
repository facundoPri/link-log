// feedback (FAC-639): Demo B, a user, sends reports from a desktop with the keyboard and from a phone: one private after the
// connection failed, one agreed for a public issue, two whose issue goes wrong, one sensitive, and one over the hourly
// limit. An operator, who has no Linklog account, reads them on the operations web, triages them and publishes. GitHub is the fake in
// qa/video/fake-github.ts; the journey reads what it holds to prove that nothing private got there and nothing twice.
//
// Needs the operations web, and a fresh instance (a user sends five reports an hour):
//   bun $V up --ops
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Page } from "playwright-core";
import { waitForMail } from "../../../../scripts/lib/local-mail";
import type { FeedbackItem } from "../../../../src/feedback";
import type { Journey } from "../scripts/journey";
import { onlyLibrary, openSection, settle, widthSweep } from "../scripts/helpers";

const PRIVATE = "Private detail: it happened on my clinic's page.";

export default (async ({ api, apiAs, pageAs, ops, ui, step, check, shot, aria, note, d1 }) => {
  const inbox = async () => ((await ops.api.get("/ops/feedback")) as { items: FeedbackItem[] }).items;
  const byMessage = async (text: string) => (await inbox()).find((i) => i.message.startsWith(text));
  const issues = async () => ((await api.get("/__qa/github-issues")) as { issues: { title: string; body: string }[] }).issues;
  const user = await pageAs(1);
  const asUser = { page: user, check, note, shot: (name: string) => shot(name, user) };
  const heading = (p: Page, name: string) => p.getByRole("heading", { name, exact: true });
  const focused = (p: Page) => p.evaluate(() => document.activeElement?.textContent ?? "");
  const sent = heading(user, "Thanks, we got your report");

  await step("With the keyboard only, Demo B opens Send feedback from the account menu");
  await user.getByRole("button", { name: "demo-b@linklog.test" }).focus();
  await user.keyboard.press("Enter");
  await check("The menu offers Send feedback", () => user.getByRole("menuitem", { name: "Send feedback" }).isVisible());
  await settle(user);
  await shot("01-account-menu", user);
  await user.keyboard.press("ArrowDown");
  await check("The arrows reach it", async () => (await focused(user)).trim() === "Send feedback");
  await user.keyboard.press("Enter");
  await check("The form is a section of Settings", async () => (await heading(user, "Send feedback").isVisible()) && new URL(user.url()).pathname === "/settings/feedback");
  await check("Private is chosen, and it says what goes with the report", async () =>
    (await user.getByRole("radio", { name: "Only the people who run this server" }).isChecked()) && (await user.getByText(/Sent with it, and never public: Library, Chrome \d+, 1280 px wide\./).isVisible()));
  await widthSweep(asUser, "02-form");
  await aria("02-form", user);

  await step("An empty report is refused in place; a lost connection keeps the text, and trying again stores one report");
  await user.getByRole("region", { name: "Send feedback" }).getByRole("button", { name: "Send feedback" }).click();
  await check("It asks for a message", async () => (await user.getByRole("alert").textContent()) === "Write a message first.");
  await user.getByRole("radio", { name: "Something is broken" }).focus();
  await user.keyboard.press("ArrowDown");
  await check("The arrows choose another kind", () => user.getByRole("radio", { name: "An idea" }).isChecked());
  await user.keyboard.press("ArrowUp");
  await user.keyboard.press("Tab");
  await user.keyboard.type("Keyboard report <b>not bold</b> @someone");
  // The server stores it and the answer never arrives: the worst moment to lose the connection.
  let cut = true;
  await user.route("**/api/feedback", async (route) => {
    if (route.request().method() !== "POST" || !cut) return route.fallback();
    cut = false;
    await route.fetch();
    await route.abort("connectionreset");
  });
  for (let i = 0; i < 9 && (await focused(user)).trim() !== "Send feedback"; i++) await user.keyboard.press("Tab");
  await user.keyboard.press("Enter");
  await check("The error says so and the text is still there", async () =>
    (await user.getByRole("alert").textContent())?.startsWith("Could not reach Linklog.") && (await user.getByLabel("Message").inputValue()).startsWith("Keyboard report"));
  await shot("03-connection-lost", user);
  await user.keyboard.press("Enter");
  await check("The second try is confirmed, with the focus on the confirmation", async () => (await sent.isVisible()) && (await focused(user)) === "Thanks, we got your report");
  await check("The inbox holds it once", async () => (await inbox()).filter((i) => i.message.startsWith("Keyboard report")).length === 1);
  await shot("04-sent-private", user);

  await step("On a phone, Demo B agrees to a public issue after reviewing its exact text");
  await user.setViewportSize({ width: 390, height: 820 });
  await user.goto(`${ui}/settings`);
  await openSection(user, "Send feedback");
  await user.getByLabel("Message").fill(`The list jumps after a delete. ${PRIVATE}`);
  await user.getByRole("radio", { name: "The people who run it, and a public issue on GitHub" }).check();
  await check("The public text starts empty", async () => (await user.getByLabel("Public text").inputValue()) === "");
  await user.getByRole("button", { name: "Copy my message here" }).click();
  await check("The message is copied only when asked", async () => (await user.getByLabel("Public text").inputValue()).includes(PRIVATE));
  await user.getByLabel("Public title").fill("The list jumps after a delete");
  await user.getByLabel("Public text").fill("Write to demo-b@linklog.test");
  await check("An email address blocks it", async () =>
    (await user.getByRole("alert").textContent()) === "Remove the email address from the public text." && (await user.getByRole("button", { name: "Review public issue" }).isDisabled()));
  await user.getByLabel("Public text").fill("After deleting a link, the list goes back to the top. cc @someone, like #12");
  await widthSweep(asUser, "05-public-form");
  await user.getByRole("button", { name: "Review public issue" }).click();
  await check("The review shows the text, unticked", async () => (await heading(user, "The list jumps after a delete").isVisible()) && !(await user.getByRole("checkbox").isChecked()));
  await widthSweep(asUser, "06-review");
  await user.getByRole("button", { name: "Send and publish" }).click();
  await check("Without the agreement nothing is sent", async () => (await user.getByRole("alert").textContent())?.startsWith("Tick the box") && (await issues()).length === 0);
  await user.getByRole("checkbox").check();
  await user.getByRole("button", { name: "Send and publish" }).click();
  await check("It links the public issue", async () => (await user.getByRole("link", { name: "public issue on GitHub" }).getAttribute("href")) === "https://github.com/qa-fake/linklog/issues/1");
  await settle(user);
  await shot("07-sent-public", user);

  /** Another report from the confirmation, asking for a public issue whose title carries a fake-GitHub failure. */
  const publicReport = async (message: string, title: string) => {
    await user.getByRole("button", { name: "Send another" }).click();
    await user.getByLabel("Message").fill(`${message} ${PRIVATE}`);
    await user.getByRole("radio", { name: "The people who run it, and a public issue on GitHub" }).check();
    await user.getByLabel("Public title").fill(title);
    await user.getByLabel("Public text").fill("A public description.");
    await user.getByRole("button", { name: "Review public issue" }).click();
    await user.getByRole("checkbox").check();
    await user.getByRole("button", { name: "Send and publish" }).click();
    await check(`${title}: the report is confirmed`, () => sent.isVisible());
  };

  await step("GitHub refuses one issue and loses the answer to another: both reports are saved");
  await publicReport("Refused issue.", "Refused [qa:422-once]");
  await check("It says the issue was not created and that sending again isn't needed", () => user.getByText("The public issue could not be created. They can take it from here. You don’t need to send it again.").isVisible());
  await settle(user);
  await shot("08-issue-refused", user);
  await publicReport("Lost answer.", "Lost [qa:lost]");
  await check("It says GitHub has not confirmed it", () => user.getByText(/GitHub has not confirmed the public issue yet\./).isVisible());
  await check("API: refused and unknown, both with their message", async () =>
    (await byMessage("Refused issue."))?.issue?.error === "rejected" && (await byMessage("Lost answer."))?.issue?.state === "unknown");

  await step("A sensitive report, and a sixth one over the hourly limit that keeps its text");
  await user.getByRole("button", { name: "Send another" }).click();
  await user.getByLabel("Message").fill("Sensitive: a made-up security problem.");
  await user.getByRole("checkbox", { name: /^It’s sensitive/ }).check();
  await user.getByRole("checkbox", { name: "You can email me about this" }).check();
  await user.getByRole("region", { name: "Send feedback" }).getByRole("button", { name: "Send feedback" }).click();
  await check("The sensitive report is confirmed", () => sent.isVisible());
  await user.getByRole("button", { name: "Send another" }).click();
  await user.getByLabel("Message").fill("One too many.");
  await user.getByRole("region", { name: "Send feedback" }).getByRole("button", { name: "Send feedback" }).click();
  await check("The limit is explained and the text kept", async () =>
    (await user.getByRole("alert").textContent()) === "You have sent several reports this hour. Try again later. Your text is still here." && (await user.getByLabel("Message").inputValue()) === "One too many.");
  await settle(user);
  await shot("09-hourly-limit", user);

  await step("Demo B can't open the inbox");
  for (const path of ["/ops/feedback", "/admin/feedback"])
    await check(`API: ${path} is 404`, () => apiAs(1).get(path).then(() => false, (e: Error) => e.message.includes("→ 404")));
  await user.goto(`${ui}/admin/feedback`);
  await check("Page: the old address is only the library", () => onlyLibrary(user));
  await shot("10-user-admin-page", user);
  const stranger = await ops.pageAs(null);
  await check("The operations web asks for a sign-in of its own", () => heading(stranger, "Sign in to the local operations web").isVisible());
  await shot("10-operations-sign-in", stranger);

  await step("The operator signs in and opens the inbox from the navigation");
  const page = stranger, onOps = { page, check, note, shot: (name: string) => shot(name, page) };
  await page.getByRole("button", { name: "Continue as operator@linklog.test" }).click();
  await page.getByRole("navigation", { name: "Operations" }).getByRole("link", { name: "Feedback" }).click();
  const card = (text: string) => page.getByRole("article").filter({ hasText: text });
  await check("The five reports are there", async () => (await page.getByRole("article").count()) === 5);
  await check("Text is shown as typed, and only who agreed can be contacted", async () =>
    (await card("Keyboard report").getByText("<b>not bold</b> @someone").isVisible()) &&
    (await card("Keyboard report").getByText("No contact").isVisible()) && (await card("a made-up security problem").getByText("demo-b@linklog.test").isVisible()));
  await check("The sensitive one can't be published", async () => (await card("a made-up security problem").getByRole("button", { name: /public issue|Try again/ }).count()) === 0);
  await widthSweep(onOps, "11-inbox");
  await aria("11-inbox", page);

  await step("The operator tries the refused issue again, with the text the author agreed to");
  await card("Refused issue.").getByRole("button", { name: "Try again…" }).click();
  const dialog = page.getByRole("dialog", { name: "Public issue on GitHub" });
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  await check("Escape closes the dialog and returns to the button", async () => (await dialog.count()) === 0 && (await focused(page)).trim() === "Try again…");
  await page.keyboard.press("Enter");
  await check("The agreed text is there, and publishing waits for the review", async () =>
    (await dialog.getByLabel("Public title").inputValue()) === "Refused [qa:422-once]" && (await dialog.getByText("The author agreed to publish this text.").isVisible()) && (await dialog.getByRole("button", { name: "Publish on GitHub" }).isDisabled()));
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Publish on GitHub" }).click();
  await check("The report links its issue", () => card("Refused issue.").getByRole("link", { name: "Public issue #3" }).isVisible());
  await check("The focus is on that report", async () => (await focused(page)).includes("Refused issue."));

  await step("The lost one is found on GitHub instead of being made twice");
  await card("Lost answer.").getByRole("button", { name: "Try again…" }).click();
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Publish on GitHub" }).click();
  await check("It links the issue GitHub already had", () => card("Lost answer.").getByRole("link", { name: "Public issue #2" }).isVisible());
  await check("GitHub holds three issues, one per report", async () => (await issues()).length === 3);

  await step("From a private report the operator publishes their own summary, on a phone");
  await page.setViewportSize({ width: 390, height: 820 });
  await card("Keyboard report").getByRole("button", { name: "Create public issue…" }).click();
  await check("The author's words are not offered", async () => (await dialog.getByLabel("Public text").inputValue()) === "" && (await dialog.getByText(/did not agree to publish their words/).isVisible()));
  await dialog.getByLabel("Public title").fill("Formatting in reports");
  await dialog.getByLabel("Public text").fill("A user expects plain text to stay plain.");
  await dialog.getByRole("checkbox").check();
  await widthSweep(onOps, "12-publish-dialog");
  await dialog.getByRole("button", { name: "Publish on GitHub" }).click();
  await check("It is published", () => card("Keyboard report").getByRole("link", { name: "Public issue #4" }).isVisible());

  await step("Triage: a status and a private note, still there after a reload");
  await page.setViewportSize({ width: 1280, height: 820 });
  await card("The list jumps").getByLabel("Private note").fill("Same cause as the scroll bug.");
  await card("The list jumps").getByRole("button", { name: "Save note" }).click();
  await check("Saving keeps the focus on its button", async () => (await focused(page)).trim() === "Save note");
  await check("API: the note is saved", async () => (await byMessage("The list jumps"))?.note === "Same cause as the scroll bug.");
  await card("The list jumps").getByLabel("Status").selectOption("planned");
  await check("API: the status is saved", async () => (await byMessage("The list jumps"))?.status === "planned");
  await page.reload();
  await check("New no longer lists it", async () => (await page.getByRole("article").count()) === 4 && (await card("The list jumps").count()) === 0);
  await page.getByLabel("Show").selectOption("planned");
  await check("Planned does, with its note", async () => (await card("The list jumps").getByLabel("Private note").inputValue()) === "Same cause as the scroll bug.");
  await settle(page);
  await shot("13-planned", page);

  await step("What is public holds nothing private");
  const all = await issues();
  await note("public-issues", all);
  const text = JSON.stringify(all);
  await check("No private message, account or context, and mentions are inert", () =>
    !["Private detail", "clinic", "demo-b", "px wide", "Chrome", "Sensitive", "@someone", "#12"].some((secret) => text.includes(secret)));

  await step("A person who deletes their account takes their reports out of the inbox, and nobody else's");
  const run = resolve(readFileSync(".cache/verify-linklog/current", "utf8").trim());
  process.env.LINKLOG_MAIL_DIR = resolve(run, ".wrangler/tmp/email");
  const email = `leaving-${Date.now() % 1_000_000}@linklog.test`, since = Date.now();
  await check("Another person asks for a sign-in link", async () => (await fetch(`${ui}/api/auth/sign-in/magic-link`, { method: "POST", headers: { origin: ui, "content-type": "application/json" }, body: JSON.stringify({ email, callbackURL: "/" }) })).ok, { timeout: 75_000 });
  const cookie = (await fetch(await waitForMail(email, "magic", since), { redirect: "manual" })).headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const asLeaving = (method: string, path: string, body: unknown) =>
    fetch(`${ui}/api${path}`, { method, headers: { Cookie: cookie, Origin: ui, "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.status);
  await asLeaving("POST", "/feedback", { id: crypto.randomUUID(), kind: "other", message: "I am leaving.", canContact: true });
  await check("The inbox has it, with the address they agreed to give", async () => (await byMessage("I am leaving."))?.email === email);
  await check("The account is deleted", async () => (await asLeaving("DELETE", "/account", { email })) === 200, { timeout: 500 });
  await check("Its report is gone and the other five stay", async () => !(await byMessage("I am leaving.")) && (await inbox()).length === 5);
  await check("D1 doesn't have it either", () => d1("SELECT id FROM feedback").length === 5);
  await page.reload();
  await page.getByLabel("Show").selectOption("all");
  await check("Nor does the page", async () => (await page.getByRole("article").count()) === 5 && (await card("I am leaving.").count()) === 0);
}) satisfies Journey;
