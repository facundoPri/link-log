// subscription-grace: what someone sees whose renewal fails, for the three days their plan lasts, with the clock of the
// server and of the browser moved on together. Demo A, on a desktop, pays Plus by the month: it fails, it is tried again, and
// it goes through on the third day. Demo B, on a phone, pays Pro by the year: nothing goes through, the plan ends to the
// minute with the page open, and what was saved stays. Neither page is reloaded, and nothing else is ever on sale meanwhile.
// Start with: V up --ops --var PLAN_LIMITS=1. Use a fresh instance: it moves the server's clock and leaves it there.
import type { Page } from "playwright-core";
import { SIMULATOR_PATH } from "../../../../qa/video/creem-events";
import { isCreem } from "../../../../qa/video/fake-creem";
import type { Journey } from "../scripts/journey";
import { settle, widthSweep } from "../scripts/helpers";

const MINUTE = 60_000, HOUR = 60 * MINUTE;
type Limit = { meter: string; used: number; max: number };

export default (async (ctx) => {
  const { page, pageAs, api, apiAs, ui, d1, fixture, step, check, shot, aria, note } = ctx;
  const phone = await pageAs(1), apiB = apiAs(1);
  await phone.setViewportSize({ width: 390, height: 844 });
  const outside: string[] = [];
  for (const p of [page, phone]) {
    await p.context().route((url) => isCreem(url.hostname), (route) => (outside.push(route.request().url()), route.abort()));
    await p.clock.install();
  }
  const block = (p: Page) => p.getByRole("region", { name: "Usage" }).locator("[data-option=subscription]");
  const says = (p: Page, text: string | RegExp) => block(p).getByText(text).first().isVisible();
  const button = (p: Page, name: string) => block(p).getByRole("button", { name, exact: true });
  const creem = async (fields: Record<string, string>) => {
    const res = await fetch(ui + SIMULATOR_PATH, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" });
    if (res.status !== 303) throw new Error(`The simulator answered ${res.status}`);
  };
  /** Both clocks go to `to`, or stay if they are past it. */
  let ahead = 0;
  const travel = async (to: number) => {
    const by = Math.max(0, to - (Date.now() + ahead));
    ahead += by;
    const { now } = (await (await fetch(`${ui}/api/__qa/clock`, { method: "POST", body: String(ahead) })).json()) as { now: number };
    if (Math.abs(now - Date.now() - ahead) > 5000) throw new Error("The server's clock didn't move");
    for (const p of [page, phone]) await p.clock.fastForward(by);
  };
  const state = (who: typeof api) => who.get("/payments/subscription") as Promise<{ plan: string; endsAt: string | null; grace?: { from: string; until: string }; subscription: { status: string } }>;
  const plan = async (who: typeof api) => (await who.get("/usage/summary")).plan as { id: string; resetsAt: string; limits: Limit[] };
  const limit = async (who: typeof api, meter: string) => (await plan(who)).limits.find((l) => l.meter === meter)!;
  const refused = async (who: typeof api) => (await Promise.all((["plus", "pro"] as const).flatMap((plan) => ["month", "year"].map((every) => who.send("POST", "/payments/checkout", { plan, every }).then(() => "opened", (e: Error) => e.message))))).every((m) => m.includes("→ 409") && m.includes("already-subscribed"));
  /** A date as the page writes it. */
  const dated = (p: Page, at: string) => p.evaluate((at) => new Intl.DateTimeFormat("en", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(at)), at);
  const of = (email: string) => `(SELECT id FROM "user" WHERE email='${email}')`;
  const sold = (email: string) => d1(`SELECT id FROM payment_subscriptions WHERE user_id=${of(email)}`)[0]!.id as string;
  const heading = (p: Page, name: string) => p.getByRole("heading", { name: `Your plan: ${name}` }).isVisible();
  const during = async (p: Page, name: string, from: string, until: string) =>
    says(p, `The last payment didn’t go through, and the time you paid for ended on ${await dated(p, from)}. You keep ${name} and its limits until ${await dated(p, until)}.`);

  await step("Demo A pays Plus by the month and Demo B Pro by the year, both for a period about to end");
  for (const [p, name, every] of [[page, "Plus", "month"], [phone, "Pro", "year"]] as const) {
    await p.goto(`${ui}/settings/usage`);
    if (every === "year") await block(p).getByRole("radio", { name: "yearly" }).click();
    await button(p, `Choose ${name}`).click();
    await p.getByLabel(`The paid ${every} ends in`).selectOption("short");
    await p.getByRole("button", { name: "Pay", exact: true }).click();
    await check(`${name}, paid ${every}ly`, async () => (await block(p).getByText(`${name}, paid ${every}ly`, { exact: true }).isVisible()) && (await says(p, /^Renews on /)));
  }
  const endA = (await state(api)).endsAt!, endB = (await state(apiB)).endsAt!;
  const untilA = new Date(Date.parse(endA) + 72 * HOUR).toISOString(), untilB = new Date(Date.parse(endB) + 72 * HOUR).toISOString();
  const subA = sold("demo-a@linklog.test"), subB = sold("demo-b@linklog.test");

  await step("Demo A's renewal fails just before the month ends: Usage gives both dates");
  await creem({ action: "fail", id: subA });
  await page.reload();
  await check("When the paid time ends, and until when the plan is kept", async () => says(page, `The last payment didn’t go through. The time you paid for ends on ${await dated(page, endA)}. If no payment is confirmed by then, you keep Plus until ${await dated(page, untilA)}.`));
  await check("The paid month was still running", () => Date.now() < Date.parse(endA));
  await settle(page);
  await shot("01-before-the-end");

  await step("Both periods end. Demo B's renewal fails then");
  await travel(Date.parse(endB) + 2000);
  await creem({ action: "fail", id: subB });
  await check("The desktop says it by itself", () => during(page, "Plus", endA, untilA), { timeout: 45_000 });
  await phone.reload();
  await check("And the phone", () => during(phone, "Pro", endB, untilB));
  for (const [p, name, who, until] of [[page, "Plus", api, untilA], [phone, "Pro", apiB, untilB]] as const) {
    await check(`${name}: what can be done, with nothing on sale`, async () => (await says(p, /^If no payment is confirmed by then, your account goes to Free\. Nothing you saved is deleted\. You can’t pay it from here\. The payment provider may try again: if it goes through, your plan goes on\. To pay another way, cancel/)) && (await block(p).getByRole("button").allInnerTexts()).join() === "Cancel subscription,send feedback");
    await check(`${name}: nothing says that it was charged or cancelled, or renews`, async () => !/was cancel|been cancel|were charged|been charged|was charged|Renews|USD|Switch to/.test(await block(p).innerText()));
    await check(`API: ${name} until 72 hours after the end, and 409 for any other`, async () => { const s = await state(who); return s.plan === name.toLowerCase() && s.endsAt === until && s.grace?.until === until && (await refused(who)); });
    await check(`The limits below are ${name}'s`, () => heading(p, name));
  }
  await widthSweep(ctx, "02-grace");
  await aria("02-grace");
  await settle(phone);
  await shot("03-phone-grace", phone);

  await step("The limits are really those of the plan: Demo B saves with more tags than Free has, and Demo A's month can be used up");
  const saved = [1, 2, 3].map((n) => fixture("article", `grace-${n}`)), tags = Array.from({ length: 12 }, (_, i) => `grace ${i + 1}`);
  await apiB.send("POST", "/import", { urls: saved, tags });
  await check("API: 12 tags of 50, 3 links of 2,500", async () => { const t = await limit(apiB, "tags"), l = await limit(apiB, "links"); return t.used === 12 && t.max === 50 && l.used === 3 && l.max === 2500; });
  const month = await plan(api), user = d1('SELECT id FROM "user" WHERE email=?', "demo-a@linklog.test")[0]!.id as string;
  await api.send("POST", "/import", { urls: [fixture("article", "grace-a")] });
  await check("API: the link counts", async () => (await limit(api, "links")).used === 1);
  const key = d1("SELECT quota_key FROM jobs WHERE quota_key LIKE ?", `${user}:links:%`)[0]!.quota_key as string, at = new Date().toISOString();
  d1("INSERT INTO batches(id,user_id,kind,config,created_at) VALUES('fill-grace',?,'extract','{}',?)", user, at);
  for (let from = 0; from < 999; from += 333) d1(`WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i+1 FROM n WHERE i<${from + 332}) INSERT INTO jobs(id,batch_id,status,step,created_at,completed_at,quota_key) SELECT 'fill-grace-'||i,'fill-grace','done','Done',?,?,? FROM n`, at, at, key);
  const full = () => api.send("POST", "/import", { urls: [fixture("article", "grace-over")] }).then(() => false, (e: Error) => e.message.includes("→ 403"));
  await check("API: at 1,000 of 1,000 the next link is refused", async () => (await limit(api, "links")).used === 1000 && (await full()));

  await step("Two days and a half, with the card tried again: the last day doesn't move");
  for (const hours of [24, 59]) {
    await travel(Date.parse(endB) + hours * HOUR);
    for (const id of [subA, subB]) await creem({ action: "fail", id });
    await check(`${hours} h: both pages and the API say the same`, async () => (await during(page, "Plus", endA, untilA)) && (await during(phone, "Pro", endB, untilB)) && (await state(api)).endsAt === untilA && (await state(apiB)).endsAt === untilB);
  }

  await step("Demo A's payment goes through on the third day");
  await creem({ action: "renew", id: subA });
  await page.clock.fastForward(31_000);
  await check("Usage says when it renews, without a reload", () => says(page, /^Renews on /));
  await check("Nothing is left of those days", async () => !/didn’t go through|can’t pay it from here/.test(await block(page).innerText()));
  const paid = d1("SELECT starts_at,ends_at FROM payment_periods WHERE subscription_id=? ORDER BY starts_at DESC LIMIT 1", subA)[0]! as { starts_at: number; ends_at: number };
  await check("API: until the end of the month paid, which began as the last one ended, with no day more", async () => { const s = await state(api); return Date.parse(s.endsAt!) === paid.ends_at && paid.starts_at === Date.parse(endA) && !s.grace; });
  await check("API: the month of the limits is the same one, and still full", async () => (await plan(api)).resetsAt === month.resetsAt && (await full()));
  await widthSweep(ctx, "04-paid");

  await step("Demo B looks at cancelling, and keeps it");
  await button(phone, "Cancel subscription").click();
  const dialog = phone.getByRole("alertdialog", { name: "Cancel your subscription?" });
  await check("The dialog says that it ends Pro at once", async () => dialog.getByText(`Pro ends as soon as this is confirmed, because the time you paid for ended on ${await dated(phone, endB)}, and your account goes to Free.`).isVisible());
  await settle(phone);
  await shot("05-phone-cancel-dialog", phone);
  await dialog.getByRole("button", { name: "Keep it" }).click();

  await step("Demo B's last minute");
  await travel(Date.parse(untilB) - 40_000);
  await check("Still Pro", async () => (await state(apiB)).plan === "pro" && (await during(phone, "Pro", endB, untilB)) && (await heading(phone, "Pro")));
  await travel(Date.parse(untilB) + 1500);
  await check("The phone goes to Free by itself", async () => (await says(phone, "The last payment didn’t go through. Cancel the subscription to choose a plan again.")) && (await heading(phone, "Free")), { timeout: 45_000 });
  await check("API: Free, and 409 for any other while that subscription can charge", async () => { const s = await state(apiB); return s.plan === "free" && s.endsAt === null && !s.grace && s.subscription.status === "past_due" && (await refused(apiB)); });
  await check("API: the 3 links and the 12 tags are there, over Free's 10", async () => { const l = await limit(apiB, "saved"), t = await limit(apiB, "tags"); return l.used === 3 && t.used === 12 && t.max === 10; });
  await check("API: a tag more is refused", () => apiB.send("POST", "/tags", { name: "one more" }).then(() => false, (e: Error) => e.message.includes("→ 403")));
  await settle(phone);
  await shot("06-phone-free", phone);

  await step("Demo B cancels what is left, and only then can choose a plan");
  await button(phone, "Cancel subscription").click();
  await dialog.getByRole("button", { name: "Cancel subscription" }).click();
  await check("The plans are back", () => button(phone, "Choose Pro").isVisible(), { timeout: 30_000 });
  await settle(phone);
  await shot("07-phone-plans", phone);

  await step("One payment page each, and none asked for a Creem host");
  await check("Two subscriptions, one of each account", () => d1("SELECT count(*) n FROM payment_subscriptions")[0]!.n === 2);
  await check("No Creem host", () => outside.length === 0);
  await note("08-rows", { ends: { endA, untilA, endB, untilB }, plans: d1("SELECT plan,started_at,ends_at FROM user_plans"), periods: d1("SELECT starts_at,ends_at FROM payment_periods ORDER BY starts_at"), subscriptions: d1("SELECT plan,every,status FROM payment_subscriptions"), failures: d1("SELECT at FROM payment_failures ORDER BY at"), events: d1("SELECT type,count(*) n FROM payment_events GROUP BY type") });
}) satisfies Journey;
