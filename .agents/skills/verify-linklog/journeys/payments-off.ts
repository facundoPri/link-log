// payments-off (FAC-176): without its configuration there are no payments. Every route is 404, a signed event included,
// and neither Usage nor the search of Settings says anything about a subscription, or asks for one.
// Start with: V up --var CREEM_API_KEY=
import { postCreemEvent } from "../../../../qa/video/creem-events";
import type { Journey } from "../scripts/journey";

export default (async ({ page, api, ui, step, check, shot }) => {
  await step("Every payment route answers 404 to a signed-in user, and to an event with a good signature");
  const is404 = (request: Promise<unknown>) => request.then(() => false, (e: Error) => e.message.includes("→ 404"));
  await check("GET /payments/subscription", () => is404(api.get("/payments/subscription")));
  await check("POST /payments/check", () => is404(api.send("POST", "/payments/check", {})));
  await check("POST /payments/cancel", () => is404(api.send("POST", "/payments/cancel", {})));
  await check("POST /payments/interval", () => is404(api.send("POST", "/payments/interval", { every: "year", at: "2027-01-31T10:00:00.000Z" })));
  await check("POST /payments/checkout", () => is404(api.send("POST", "/payments/checkout", { plan: "plus" })));
  await check("POST /payments/events", async () => (await postCreemEvent(ui, { id: "evt_1" })).status === 404);

  await step("Usage has nothing about plans or payments");
  const asked: string[] = [];
  page.on("request", (r) => void (/\/api\/payments/.test(r.url()) && asked.push(r.url())));
  await page.goto(`${ui}/settings/usage`);
  const usage = page.getByRole("region", { name: "Usage" });
  await check("Usage is open", () => usage.getByRole("heading", { name: "This hour" }).isVisible());
  await check("No plan, price or subscription", async () => !/your plan|subscri|checkout|\$|USD/i.test(await usage.innerText()));
  await shot("01-usage");
  await page.getByRole("combobox", { name: "Search settings" }).fill("subscription");
  await check("The search finds nothing", () => page.getByText("Nothing matches “subscription”.").isVisible());
  await check("The page asked for nothing about payments", () => asked.length === 0);
}) satisfies Journey;
