// A fake of Creem's API for the Worker tests and the QA Worker (worker-entry.ts): the two calls worker/creem.ts makes,
// answered as its documentation describes them (docs/plans-and-quotas.md lists the pages). It keeps no state. `checkout_url`
// carries what the checkout asked for: a test reads it to build the events that buying would send (creem-events.ts), and
// the QA Worker opens a page of its own from it (creem-simulator.ts).
export const FAKE_CREEM_ENV = {
  CREEM_API_KEY: "creem_test_qa-fake-key",
  CREEM_WEBHOOK_SECRET: "qa-fake-creem-webhook-secret",
  CREEM_PRODUCT_PLUS: "prod_qaFakePlus",
  CREEM_PRODUCT_PRO: "prod_qaFakePro",
};
const PRODUCTS = [FAKE_CREEM_ENV.CREEM_PRODUCT_PLUS, FAKE_CREEM_ENV.CREEM_PRODUCT_PRO];
/** Not a real host: nothing answers it. */
export const FAKE_CHECKOUT_ORIGIN = "https://checkout.creem.qa.example";

/** Creem's hosts, the live one included: a fake that ignored it would let a call to it out. */
export const isCreem = (hostname: string) => /(^|\.)creem\.io$/.test(hostname);

const refuse = (status: number, message: string) => Response.json({ trace_id: "qa", status, error: "Error", message: [message] }, { status });

export async function fakeCreem(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.host !== "test-api.creem.io") return refuse(403, "The fake only plays the test API.");
  if (request.headers.get("x-api-key") !== FAKE_CREEM_ENV.CREEM_API_KEY) return refuse(401, "Invalid API key.");
  const body = (await request.json().catch(() => ({}))) as Record<string, any>;
  if (request.method === "POST" && url.pathname === "/v1/checkouts") {
    if (!PRODUCTS.includes(body.product_id)) return refuse(404, "Product not found.");
    const id = `ch_${crypto.randomUUID().replaceAll("-", "")}`;
    const page = new URL(`${FAKE_CHECKOUT_ORIGIN}/${id}`);
    page.searchParams.set("asked", JSON.stringify(body));
    return Response.json({ id, object: "checkout", mode: "test", status: "pending", product: body.product_id, request_id: body.request_id, metadata: body.metadata, success_url: body.success_url, checkout_url: page.href });
  }
  const cancel = /^\/v1\/subscriptions\/([^/]+)\/cancel$/.exec(url.pathname);
  if (request.method === "POST" && cancel) {
    if (body.mode !== "immediate" && body.mode !== "scheduled") return refuse(400, "mode must be immediate or scheduled.");
    // Its documentation gives no default for what happens at the end, so asking without saying it is a mistake here.
    if (body.mode === "scheduled" && body.onExecute !== "cancel") return refuse(400, "The fake only cancels: send onExecute.");
    return Response.json({ id: cancel[1], object: "subscription", status: body.mode === "immediate" ? "canceled" : "scheduled_cancel" });
  }
  return refuse(404, "Not found.");
}
