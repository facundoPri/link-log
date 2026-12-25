// delete-account (FAC-629): Settings › Account › Delete account, for real, on an account made for this run, so Demo A and
// Demo B stay. It has links with stored content, an API key, two Slack workspaces (one refuses the uninstall), a Browser
// extension (a stand-in bridge) and an extraction in flight. Typing another address deletes nothing. After the deletion no
// row, counter or file of it is left, its sessions and key answer 401, and Demo B is byte for byte as it was. Signing in
// again with the same address starts an empty account.
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PROTOCOL_VERSION } from "@linklog/browser-protocol";
import { waitForMail } from "../../../../scripts/lib/local-mail";
import { connectExtension, installExtensionBridge, openSection, settle, widthSweep } from "../scripts/helpers";
import type { Journey } from "../scripts/journey";
import { answerSlackAuthorize } from "../scripts/slack";

/** The newest instance: what the journey reads besides D1 (R2, the mail) is in its run directory. */
const RUN = resolve(readFileSync(".cache/verify-linklog/current", "utf8").trim());

/** A connected extension with no tabs. Every command it gets is kept, across reloads, in localStorage `qa.bridge`. */
function fakeBridge() {
  const raw = sessionStorage.getItem("fakeBridge") ?? localStorage.getItem("qa.bridge-mode");
  if (!raw) return;
  localStorage.setItem("qa.bridge-mode", raw);
  const mark = () => (document.documentElement.dataset.linklogBridge = "1");
  if (document.documentElement) mark();
  else document.addEventListener("DOMContentLoaded", mark);
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.channel !== "linklog-bridge" || data.from !== "page") return;
    const { id, command } = data.request as { id: string; command: string };
    localStorage.setItem("qa.bridge", JSON.stringify([...JSON.parse(localStorage.getItem("qa.bridge") ?? "[]"), command]));
    const results: Record<string, unknown> = {
      hello: { protocol: JSON.parse(raw).protocol, extensionVersion: "fake", installationId: "fake", browserSessionId: "fake", windowId: 1, capabilities: ["forget"], contentAccess: true },
      snapshot: { revision: 1, windowId: 1, tabs: [], groups: [], linklogTabs: 1 },
      results: { results: {} },
      pending: { requests: [] },
      previews: { previews: [] },
    };
    window.postMessage({ channel: "linklog-bridge", from: "extension", response: { id, ok: true, result: results[command] ?? {} } }, location.origin);
  });
}

export default (async ({ page, apiAs, ui, fixture, step, check, shot, aria, note, d1 }) => {
  const stamp = Date.now() % 1_000_000;
  const email = `delete-me-${stamp}@linklog.test`;
  process.env.LINKLOG_MAIL_DIR = resolve(RUN, ".wrangler/tmp/email");
  /** The local R2's keys. */
  const files = (prefix: string) =>
    [...new Bun.Glob("**/r2/miniflare-R2BucketObject/*.sqlite").scanSync({ cwd: resolve(RUN, "state"), absolute: true })]
      .filter((f) => !f.endsWith("/metadata.sqlite"))
      .flatMap((f) => {
        const db = new Database(f);
        try {
          return (db.query("SELECT key FROM _mf_objects").all() as { key: string }[]).map((r) => r.key);
        } finally {
          db.close();
        }
      })
      .filter((key) => key.startsWith(prefix)).sort();
  const as = (method: string, path: string, body?: unknown) =>
    page.evaluate(async ([m, p, b]) => {
      const r = await fetch(`/api${p}`, { method: m!, headers: { "Content-Type": "application/json" }, body: b });
      return { status: r.status, data: (await r.json().catch(() => ({}))) as any };
    }, [method, path, body === undefined ? undefined : JSON.stringify(body)] as const);
  const bridge = () => page.evaluate(() => JSON.parse(localStorage.getItem("qa.bridge") ?? "[]") as string[]);
  const uninstalls = async () => ((await (await fetch(`${ui}/api/__qa/slack-calls?method=apps.uninstall`)).json()) as { calls: number }).calls;

  await step("Demo B has a library of their own, which must not change");
  const b = apiAs(1);
  await b.send("POST", "/links", { url: fixture("article", "theirs") });
  await check("Demo B's link has its content", async () => (await b.link(fixture("article", "theirs")))?.content_key || (await b.link(fixture("article", "theirs")))?.content_state === "ready", { timeout: 60_000 });
  await check("Demo B's jobs settled", async () => (await b.library()).links.every((l: any) => !l.processing), { timeout: 60_000 });
  const idB = d1('SELECT id FROM "user" WHERE email=?', "demo-b@linklog.test")[0]!.id as string;
  const everythingOfB = () => ({
    links: d1("SELECT * FROM links WHERE user_id=? ORDER BY id", idB),
    tags: d1("SELECT * FROM tags WHERE user_id=? ORDER BY id", idB),
    batches: d1("SELECT * FROM batches WHERE user_id=? ORDER BY id", idB),
    usage: d1("SELECT * FROM usage_events WHERE user_id=? ORDER BY id", idB),
    account: d1("SELECT * FROM account WHERE userId=? ORDER BY id", idB),
    sessions: d1("SELECT id FROM session WHERE userId=? ORDER BY id", idB),
    files: files(`users/${idB}/`),
  });
  const beforeB = everythingOfB();

  await step("An account made for this run, from an emailed sign-in link");
  const signInLink = async () => {
    const since = Date.now();
    // Three a minute per IP, counted across runs on one instance.
    await check("A sign-in link is sent", async () => (await page.context().request.post(`${ui}/api/auth/sign-in/magic-link`, { headers: { origin: ui }, data: { email, callbackURL: "/" } })).ok(), { timeout: 75_000 });
    return waitForMail(email, "magic", since);
  };
  await page.context().clearCookies();
  await page.goto(await signInLink());
  await check("It is signed in with an empty library", async () => (await as("GET", "/library")).data.links?.length === 0);
  const id = d1('SELECT id FROM "user" WHERE email=?', email)[0]!.id as string;

  await step("Links with content, a key, two Slack workspaces and the extension");
  for (const n of ["one", "two"]) await as("POST", "/links", { url: fixture("article", n), tags: ["mine"] });
  await check("The links have stored content", () => files(`users/${id}/`).length >= 2, { timeout: 60_000 });
  const key = (await as("POST", "/auth/api-key/create", { name: "Script" })).data.key as string;
  const submit = () => fetch(`${ui}/api/v1/links`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ urls: [fixture("article", "by-key")] }) }).then((r) => r.status);
  await check("The key saves links", async () => (await submit()) < 300);
  const teams = [`QA Solo ${stamp}`, `QA Refuses ${stamp}`];
  for (const [i, teamName] of teams.entries()) {
    await answerSlackAuthorize(page, { team: `T0${i ? "RATELIMITED" : "SOLO"}${stamp}`, teamName, user: "U_A1" });
    await page.goto(`${ui}/settings/slack`);
    await page.getByRole("link", { name: "Add to Slack" }).click();
    await check(`${teamName} is connected`, () => page.getByRole("heading", { name: teamName }).isVisible());
  }
  await installExtensionBridge(page, fakeBridge);
  await page.goto(ui);
  await connectExtension(page, { protocol: PROTOCOL_VERSION });
  await check("The extension is connected to this account", async () => (await bridge()).includes("hello"));
  await as("POST", "/links", { url: fixture("slow-ok", "in-flight") });
  await check("An extraction is running", () => d1("SELECT j.id FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE b.user_id=? AND j.status='running'", id).length > 0, { timeout: 30_000 });

  await step("Settings › Account offers it, and says what happens");
  const account = page.getByRole("region", { name: "Account" });
  const dialog = page.getByRole("alertdialog", { name: "Delete your account?" });
  const typed = dialog.getByRole("textbox");
  const confirm = dialog.getByRole("button", { name: "Delete account" });
  const open = () => account.getByRole("button", { name: "Delete account" }).click();
  await page.goto(`${ui}/settings/account`);
  await check("Account has a Delete account button", () => account.getByRole("button", { name: "Delete account" }).isVisible());
  await settle(page);
  await shot("01-account");
  await open();
  await check("The confirmation opens on Cancel, and nothing can be deleted yet", async () => (await dialog.getByRole("button", { name: "Cancel" }).evaluate((el) => el === document.activeElement)) && (await confirm.isDisabled()));
  for (const claim of ["can’t be undone", "saved content", "signed out everywhere", "API keys stop working", "empty account", "30 days"]) await check(`It says: ${claim}`, () => dialog.getByText(claim).first().isVisible());
  await aria("02-confirmation");
  await widthSweep({ page, check, shot, note } as never, "02-confirmation");
  await page.setViewportSize({ width: 390, height: 480 });
  await check("With a phone's keyboard up, both buttons can be reached", async () => {
    await confirm.scrollIntoViewIfNeeded();
    const box = await confirm.boundingBox();
    return !!box && box.y >= 0 && box.y + box.height <= 480;
  });
  await shot("02-confirmation-short");
  await page.setViewportSize({ width: 1280, height: 800 });

  await step("Another address, and Cancel, delete nothing");
  await typed.fill("demo-b@linklog.test");
  await check("Another account's email doesn't enable it", () => confirm.isDisabled());
  await typed.press("Enter");
  const refused = await as("DELETE", "/account", { email: "demo-b@linklog.test" });
  await check("The server refuses it too", () => refused.status === 400 && refused.data.code === "email-mismatch");
  const foreign = await as("DELETE", "/account", { email, userId: idB });
  await check("And refuses a request that names an id", () => foreign.status === 400);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await open();
  await check("Opening it again starts empty", async () => (await typed.inputValue()) === "");
  await check("The account is still there", () => d1('SELECT 1 FROM "user" WHERE id=?', id).length === 1);

  await step("The server doesn't answer: it says so, and nothing is cleared");
  await page.route("**/api/account", (route) => route.abort(), { times: 1 });
  await typed.fill(email);
  await confirm.click();
  await check("The error doesn't claim either way", () => dialog.getByRole("alert").getByText("may already be deleted").isVisible());
  await shot("03-no-answer");
  await check("The extension keeps the account", async () => !(await bridge()).includes("forget"));

  await step("Typing the account's own email deletes it");
  const calls = await uninstalls();
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/account" && r.request().method() === "DELETE");
  await typed.fill(` ${email.toUpperCase()} `);
  await shot("04-ready");
  await typed.press("Enter");
  const headers = await (await response).allHeaders();
  await note("response", { status: (await response).status(), clearSiteData: headers["clear-site-data"], cookieCleared: /max-age=0/i.test(headers["set-cookie"] ?? "") });
  await check("It lands on the sign-in screen, which says so and names the workspace that refused", async () =>
    (await page.getByRole("status").getByText("Your account was deleted.").isVisible()) && (await page.getByText(teams[1]!).isVisible()) && !(await page.getByText(teams[0]!).isVisible()));
  await settle(page);
  await shot("05-deleted");
  await widthSweep({ page, check, shot, note } as never, "05-deleted");
  await check("Both workspaces were asked to remove the app", async () => (await uninstalls()) === calls + 2);
  const commands = await bridge();
  await check("The extension forgot the account", () => commands.includes("forget"));
  await page.reload();
  await check("Said once: a reload shows the plain sign-in", async () => (await page.getByRole("heading", { name: "Sign in" }).isVisible()) && !(await page.getByText("Your account was deleted.").isVisible()));
  await check("Signed out, the page doesn't talk to the extension", async () => (await bridge()).length === commands.length);
  await check("The session and the key answer 401", async () => (await as("GET", "/library")).status === 401 && (await submit()) === 401);

  await step("Nothing of it is left once the extraction that was running would have ended");
  // slow-ok holds its slot about 28 s.
  await Bun.sleep(32_000);
  const owned = d1("SELECT m.name t,f.\"from\" c FROM sqlite_master m, pragma_foreign_key_list(m.name) f WHERE m.type='table' AND f.\"table\"='user'") as { t: string; c: string }[];
  const left = {
    user: d1('SELECT count(*) n FROM "user" WHERE id=? OR email=?', id, email)[0]!.n,
    ...Object.fromEntries(owned.map(({ t, c }) => [t, d1(`SELECT count(*) n FROM "${t}" WHERE "${c}"=?`, id)[0]!.n])),
    counters: d1("SELECT count(*) n FROM app_rate_limits WHERE instr(key,?)>0", id)[0]!.n,
    verification: d1("SELECT count(*) n FROM verification WHERE instr(value,?)>0 OR instr(value,?)>0", id, email)[0]!.n,
    orphans: d1("PRAGMA foreign_key_check").length,
    files: files(`users/${id}/`).length,
  };
  await note("left", left);
  await check(`No row, counter or file is left, in ${owned.length} tables that point to a user`, () => owned.length > 8 && Object.values(left).every((n) => n === 0));
  await check("Only its random id waits for the last sweep", () => Object.keys(d1("SELECT * FROM account_deletions WHERE user_id=?", id)[0] ?? {}).join() === "user_id,deleted_at");
  const afterB = everythingOfB();
  await note("demo-b", { same: JSON.stringify(afterB) === JSON.stringify(beforeB), rows: Object.fromEntries(Object.entries(afterB).map(([k, v]) => [k, v.length])) });
  await check("Demo B's rows, session and files are exactly as before", () => JSON.stringify(afterB) === JSON.stringify(beforeB));

  await step("The same address can sign in again, to an empty account");
  await page.goto(await signInLink());
  await check("It is a new account with nothing in it", async () => {
    const { status, data } = await as("GET", "/library");
    return status === 200 && data.links.length === 0 && data.tags.length === 0 && d1('SELECT id FROM "user" WHERE email=?', email)[0]?.id !== id;
  });
  await openSettings();
  await openSection(page, "Slack");
  await check("It has no Slack workspace", () => page.getByRole("region", { name: "Slack" }).getByText("Connect a workspace to save links from Slack.").isVisible());
  await shot("06-new-account");

  async function openSettings() {
    await page.goto(`${ui}/settings`);
    await page.getByRole("dialog", { name: "Settings" }).waitFor();
  }
}) satisfies Journey;
