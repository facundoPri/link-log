// payments-off (FAC-176): without its configuration there are no payments. Every route is 404, a signed event included,
// and Usage says nothing about a subscription.
// Start with: V up --var CREEM_API_KEY=
import { postCreemEvent } from "../../../../qa/video/creem-events";
import type { Journey } from "../scripts/journey";

export default (async ({ page, api, ui, step, check, shot }) => {
  await step("Every payment route answers 404 to a signed-in user, and to an event with a good signature");
  const is404 = (request: Promise<unknown>) => request.then(() => false, (e: Error) => e.message.includes("→ 404"));
  await check("GET /payments/subscription", () => is404(api.get("/payments/subscription")));
  await check("POST /payments/checkout", () => is404(api.send("POST", "/payments/checkout", { plan: "plus" })));
  await check("POST /payments/events", async () => (await postCreemEvent(ui, { id: "evt_1" })).status === 404);

  await step("Usage has nothing about plans or payments");
  await page.goto(`${ui}/settings/usage`);
  const usage = page.getByRole("region", { name: "Usage" });
  await check("Usage is open", () => usage.getByRole("heading", { name: "This hour" }).isVisible());
  await check("No plan, price or subscription", async () => !/your plan|subscri|checkout|\$|USD/i.test(await usage.innerText()));
  await shot("01-usage");
}) satisfies Journey;
