// subscription-lost-payment: what Settings > Usage shows when news of a subscription comes late or can't say how old it is, with the
// clock of the server moved on. Demo A, on a desktop, pays Plus by the month: the second payment is lost, the third arrives, the
// month's links are used up, and the lost one is then sent, twice. Demo B, on a phone, cancels, and its first payment is sent
// again without a date. Neither the month, nor what was used of it, nor the cancellation moves.
// Start with: V up --var PLAN_LIMITS=1. Use a fresh instance: it moves the server's clock and leaves it there.
import type { Page } from "playwright-core";
import { creemSubscription, postCreemEvent, SIMULATOR_PATH } from "../../../../qa/video/creem-events";
import { isCreem } from "../../../../qa/video/fake-creem";
import type { Journey } from "../scripts/journey";
import { settle, widthSweep } from "../scripts/helpers";

const HOUR = 3_600_000, DAY = 24 * HOUR;
type Limit = { meter: string; used: number; max: number };

export default (async (ctx) => {
  const { page, pageAs, api, apiAs, ui, d1, fixture, step, check, shot, note } = ctx;
  const phone = await pageAs(1), apiB = apiAs(1);
  await phone.setViewportSize({ width: 390, height: 844 });
  const outside: string[] = [];
  for (const p of [page, phone]) await p.context().route((url) => isCreem(url.hostname), (route) => (outside.push(route.request().url()), route.abort()));
  const block = (p: Page) => p.getByRole("region", { name: "Usage" }).locator("[data-option=subscription]");
  const says = (p: Page, text: string | RegExp) => block(p).getByText(text).first().isVisible();
  const usage = async (p: Page) => {
    await p.goto(`${ui}/settings/usage`);
    await block(p).getByRole("heading", { name: "Subscription" }).waitFor();
  };
  const creem = async (fields: Record<string, string>) => {
    const res = await fetch(ui + SIMULATOR_PATH, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" });
    if (res.status !== 303) throw new Error(`The simulator answered ${res.status}`);
  };
  /** The server's clock goes to `to`, with the sessions still alive. */
  const travel = async (to: number) => {
    d1("UPDATE session SET expiresAt=?", new Date(to + 7 * DAY).toISOString());
    const { now } = (await (await fetch(`${ui}/api/__qa/clock`, { method: "POST", body: String(to - Date.now()) })).json()) as { now: number };
    if (Math.abs(now - to) > 5000) throw new Error("The server's clock didn't move");
  };
  const state = (who: typeof api) => who.get("/payments/subscription") as Promise<{ plan: string; endsAt: string | null; subscription: { status: string } }>;
  const plan = async () => (await api.get("/usage/summary")).plan as { id: string; resetsAt: string; limits: Limit[] };
  const links = async () => (await plan()).limits.find((l) => l.meter === "links")!;
  const refused = () => api.send("POST", "/import", { urls: [fixture("article", crypto.randomUUID())] }).then(() => false, (e: Error) => e.message.includes("→ 403"));
  const user = (email: string) => d1('SELECT id FROM "user" WHERE email=?', email)[0]!.id as string;
  const periods = (id: string) => d1("SELECT starts_at start,ends_at end FROM payment_periods WHERE subscription_id=? ORDER BY starts_at", id) as { start: number; end: number }[];
  /** Pays for a month and gives back its subscription, and the payment page it came from. */
  const pay = async (p: Page, name: string) => {
    await usage(p);
    await block(p).getByRole("button", { name: `Choose ${name}`, exact: true }).click();
    await p.getByRole("heading", { name: "Simulated payment" }).waitFor();
    const address = p.url();
    await p.getByRole("button", { name: "Pay", exact: true }).click();
    await check(`${name}, paid monthly`, async () => (await block(p).getByText(`${name}, paid monthly`, { exact: true }).isVisible()) && (await says(p, /^Renews on /)));
    return { address, id: new URL(address).pathname.split("/").at(-1)!.replace("ch_", "sub_") };
  };

  await step("On the last day of January both pay for a month: Demo A Plus, Demo B Pro");
  const today = new Date(), year = today.getUTCFullYear() + (today.getUTCMonth() ? 1 : 0);
  await travel(Date.UTC(year, 0, 31, 12));
  const A = await pay(page, "Plus"), B = await pay(phone, "Pro");

  await step("Demo A's second payment is lost, and the third arrives");
  await creem({ action: "hold" });
  const [first] = periods(A.id);
  await travel(first!.end + HOUR);
  await creem({ action: "renew", id: A.id });
  await check("API: Free, with that payment not told", async () => (await state(api)).plan === "free" && periods(A.id).length === 1);
  const second = { start: first!.end, end: new Date(first!.end).setUTCMonth(new Date(first!.end).getUTCMonth() + 1) };
  await travel(second.end + HOUR);
  await creem({ action: "renew", id: A.id });
  await creem({ action: "last" });
  await usage(page);
  await check("Usage says Plus again", async () => (await says(page, /^Renews on /)) && (await page.getByRole("heading", { name: "Your plan: Plus" }).isVisible()));

  await step("Demo A uses up the month's links");
  await api.send("POST", "/import", { urls: [fixture("article", "one")] });
  const key = d1("SELECT quota_key FROM jobs WHERE quota_key LIKE ?", `${user("demo-a@linklog.test")}:links:%`)[0]!.quota_key as string, at = new Date().toISOString();
  d1("INSERT INTO batches(id,user_id,kind,config,created_at) VALUES('fill-lost',?,'extract','{}',?)", user("demo-a@linklog.test"), at);
  for (let from = 0; from < 999; from += 333) d1(`WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i+1 FROM n WHERE i<${from + 332}) INSERT INTO jobs(id,batch_id,status,step,created_at,completed_at,quota_key) SELECT 'fill-lost-'||i,'fill-lost','done','Done',?,?,? FROM n`, at, at, key);
  const before = await plan(), ends = (await state(api)).endsAt;
  await check("API: 1,000 of 1,000, and the next link is refused", async () => (await links()).used === 1000 && (await refused()));
  const shown = async () => (await page.locator("[data-option=plan-links]").innerText()).includes("1,000 of 1,000");
  await usage(page);
  await check("Usage shows it", shown);
  const starts = await page.getByText(/^Monthly limits start over on/).innerText();
  await settle(page);
  await shot("01-used-up");

  await step("The lost payment is sent, and once more by hand");
  await creem({ action: "next" });
  const sub = creemSubscription(A.address, { subscriptionId: A.id });
  await check("It was kept", () => periods(A.id).length === 3);
  await postCreemEvent(ui, sub.paid(second.start, periods(A.id)[1]!));
  await usage(page);
  await check("Usage: the same month, used up, and the same day to start over", async () => (await shown()) && (await page.getByText(/^Monthly limits start over on/).innerText()) === starts);
  await check("API: the same, the plan ends the same day, and the next link is still refused", async () => JSON.stringify(await plan()) === JSON.stringify(before) && (await state(api)).endsAt === ends && (await refused()));
  await widthSweep(ctx, "02-after-the-lost-payment");

  await step("Demo B pays again for a month of its own, and cancels");
  // Its first month ended meanwhile, with its renewal never charged: the simulator charges it now.
  await creem({ action: "renew", id: B.id });
  await travel(periods(B.id).at(-1)!.end + HOUR);
  await creem({ action: "renew", id: B.id });
  await usage(phone);
  await check("The phone says Pro", () => says(phone, /^Renews on /));
  await block(phone).getByRole("button", { name: "Cancel subscription", exact: true }).click();
  await phone.getByRole("alertdialog", { name: "Cancel your subscription?" }).getByRole("button", { name: "Cancel subscription" }).click();
  await check("It ends, and won't renew", () => says(phone, /^Ends on .*It won’t renew/));
  const ending = await state(apiB);

  await step("Demo B's first payment is sent again, without a date, and so is the news that it was active");
  const theirs = creemSubscription(B.address, { subscriptionId: B.id }), [old] = periods(B.id), sent = Date.now() + 400 * DAY;
  for (const event of [theirs.paid(sent, old!), theirs.is("update", sent, old!)]) {
    const res = await postCreemEvent(ui, { ...event, object: { ...event.object, updated_at: undefined } });
    if (!res.ok) throw new Error(`Linklog answered ${res.status}`);
  }
  await usage(phone);
  await check("The phone still says that it ends, with nothing to cancel or buy", async () => (await says(phone, /^Ends on .*It won’t renew/)) && !/Renews/.test(await block(phone).innerText()) && (await block(phone).getByRole("button", { name: /Choose (Plus|Pro)|Cancel/ }).count()) === 0);
  await check("API: the same state", async () => JSON.stringify(await state(apiB)) === JSON.stringify(ending) && ending.subscription.status === "scheduled_cancel");
  await settle(phone);
  await shot("03-phone-still-ending", phone);

  await step("One subscription each, and no page asked for a Creem host");
  await check("Two subscriptions", () => d1("SELECT count(*) n FROM payment_subscriptions")[0]!.n === 2);
  await check("No Creem host", () => outside.length === 0);
  await note("04-rows", { before, plans: d1("SELECT plan,started_at,ends_at,months_from FROM user_plans"), periods: d1("SELECT starts_at,ends_at FROM payment_periods ORDER BY starts_at"), subscriptions: d1("SELECT plan,every,status FROM payment_subscriptions"), events: d1("SELECT type,count(*) n FROM payment_events GROUP BY type") });
}) satisfies Journey;
