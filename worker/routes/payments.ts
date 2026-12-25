// Payments (FAC-176, ADR 0016). Behind the private API's session, same-origin and write-quota checks:
//   POST /payments/checkout       → { url }: Creem's page to pay for `{ plan: "plus" | "pro" }`, the one already open if there is
//   POST /payments/check          → asks Creem what became of that page. Takes nothing: it is the user's own
//   POST /payments/cancel         → asks Creem to cancel, at the end of the month paid. Takes nothing: it is the user's own
//   GET  /payments/subscription   → the plan in force and the subscription behind it
// Public, signed by Creem (paymentEventRoutes, mounted before the private API):
//   POST /payments/events         → what happened to a subscription. The only thing that can give a plan
// Without the payment configuration (worker/creem.ts) every one of them answers 404.
import { Hono } from "hono";
import { creemConfig, creemSigned } from "../creem";
import { HttpError, badRequest, ownerOf, type AppContext, type AppEnv } from "../http/context";
import { MAX_BODY_BYTES, readBoundedBytes } from "../http/middleware";
import { applyEvent, checkCheckout, readEvent, requestCancellation, startCheckout, subscriptionState } from "../payments";
import { json } from "../store";

function requireCreem(c: AppContext) {
  const creem = creemConfig(c.env);
  if (!creem) throw new HttpError(404, "Not found.");
  return creem;
}

function requireNothing(c: AppContext) {
  if (Object.keys(c.get("body")).length) throw badRequest("Send an empty object.");
}

export const paymentRoutes = new Hono<AppEnv>()
  .post("/payments/checkout", async (c) => {
    const creem = requireCreem(c), { plan, ...rest } = c.get("body");
    if ((plan !== "plus" && plan !== "pro") || Object.keys(rest).length) throw badRequest("Send only `plan`: plus or pro.");
    return json({ url: await startCheckout(c.env, creem, ownerOf(c), plan, `${c.get("config").baseURL}/settings/usage`) });
  })
  .post("/payments/check", async (c) => {
    const creem = requireCreem(c);
    requireNothing(c);
    await checkCheckout(c.env, creem, ownerOf(c));
    return json({ checked: true });
  })
  .post("/payments/cancel", async (c) => {
    const creem = requireCreem(c);
    requireNothing(c);
    await requestCancellation(c.env, creem, ownerOf(c));
    return json({ requested: true });
  })
  .get("/payments/subscription", async (c) => {
    requireCreem(c);
    return json(await subscriptionState(c.env.DB, ownerOf(c)));
  });

export const paymentEventRoutes = new Hono<AppEnv>().post("/payments/events", async (c) => {
  const creem = requireCreem(c);
  const raw = await readBoundedBytes(c.req.raw, MAX_BODY_BYTES);
  if (!(await creemSigned(creem, c.req.header("creem-signature") ?? "", raw))) {
    console.warn(JSON.stringify({ event: "payment_event_rejected" }));
    return json({ error: "Invalid signature." }, 401);
  }
  const applied = await applyEvent(c.env, creem, readEvent(new TextDecoder().decode(raw)));
  return applied === "unmatched" ? json({ error: "Nothing says yet which account this is for. Send it again later." }, 503) : json({ received: true });
});
