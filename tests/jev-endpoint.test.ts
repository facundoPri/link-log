// FAC-641: which TypeSafe endpoint and model Jev uses. The endpoint comes from a closed list of official hosts,
// production stays on the global one with jev-1.13.0, and no test can reach the provider even if its mock is missing.
import { afterEach, expect, test } from "bun:test";
import wrangler from "../wrangler.jsonc";
import { judge } from "../worker/ai/jev";
import { readConfig } from "../worker/config";
import { guardedFetch, withoutPaidProviders } from "./support/no-provider-network";
import { resetClock, setup } from "./worker-harness";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  resetClock();
});

const GLOBAL = "https://api.typesafe.ai/v1/systemone";
const US = "https://api.us.typesafe.ai/v1/systemone";

/** A running auto-tag job on the TypeSafe provider with these Worker vars, and every request it sends. */
async function classify(vars: Record<string, unknown>) {
  const s = await setup();
  const id = (await s.api("/links", "POST", { url: "https://p.example/1" })).data.id;
  await s.runQueued();
  await s.api("/tags", "POST", { name: "topic" });
  Object.assign(s.env as object, { TYPESAFE_API_KEY: "test-only", ...vars });
  const sent: { url: string; model: string }[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    sent.push({ url: String(url), model: body.model });
    return Response.json({
      model: body.model,
      answers: Object.fromEntries(Object.keys(body.questions).map((k) => [k, { type: "noul", noul: 0.9 }])),
      usage: { input_tokens: 1_000_000, output_tokens: 5 },
    });
  }) as typeof fetch;
  await s.api("/batches", "POST", { kind: "autotag", ids: [id] });
  await s.runQueued();
  const job = s.db.query("SELECT j.id,j.batch_id,j.link_id,j.status,j.error FROM jobs j JOIN batches b ON b.id=j.batch_id WHERE b.kind='autotag'").get() as
    { id: string; batch_id: string; link_id: string; status: string; error: string | null } | null;
  const usage = s.db.query("SELECT model,estimated_usd FROM usage_events WHERE service='jev'").all() as { model: string; estimated_usd: number }[];
  return { s, sent, job, usage };
}

test("production's own vars send to the global endpoint with jev-1.13.0", async () => {
  const { JEV_PROVIDER, JEV_REGION, JEV_MODEL } = wrangler.env.production.vars as Record<string, string | undefined>;
  const { sent, usage } = await classify({ JEV_PROVIDER, JEV_REGION, JEV_MODEL });
  expect(sent).toEqual([{ url: GLOBAL, model: "jev-1.13.0" }]);
  expect(usage).toEqual([{ model: "jev-1.13.0", estimated_usd: 0.042 }]);
});

test("JEV_REGION=us sends to the US-only endpoint, and Usage adds its 10% premium", async () => {
  const { sent, usage } = await classify({ JEV_PROVIDER: "typesafe", JEV_REGION: "us" });
  expect(sent.map((r) => r.url)).toEqual([US]);
  expect(usage[0]!.estimated_usd).toBeCloseTo(0.0462, 10);
});

test("the model switch goes back by removing JEV_MODEL", async () => {
  expect((await classify({ JEV_PROVIDER: "typesafe", JEV_MODEL: "jev-1.16.0" })).sent).toEqual([{ url: GLOBAL, model: "jev-1.16.0" }]);
  expect((await classify({ JEV_PROVIDER: "typesafe" })).sent).toEqual([{ url: GLOBAL, model: "jev-1.13.0" }]);
});

for (const region of ["eu", "https://evil.example/v1/systemone", "api.us.typesafe.ai", "US", "constructor"])
  test(`JEV_REGION=${region} is refused: the API fails closed and a queued job sends nothing`, async () => {
    const prod = {
      APP_ENV: "production",
      BETTER_AUTH_URL: "https://linklog.example",
      BETTER_AUTH_SECRET: "a-real-looking-secret-of-32-characters",
      EMAIL: { send: async () => {} },
      EMAIL_FROM: "Linklog <auth@linklog.example>",
    };
    expect(readConfig(prod as unknown as Env).appEnv).toBe("production");
    expect(() => readConfig({ ...prod, JEV_REGION: region } as unknown as Env)).toThrow(/JEV_REGION/);

    // Queue work never goes through readConfig, so the call itself is guarded too.
    const { s, sent, job } = await classify({ JEV_PROVIDER: "typesafe" });
    sent.length = 0;
    const env = { ...s.env, JEV_REGION: region } as unknown as Env;
    await expect(judge(env, { title: "x" }, { q: { type: "noul", instructions: "?", criteria: {} } }, job!)).rejects.toMatchObject({
      phase: "before_call",
      reason: "not_configured",
    });
    expect(sent).toEqual([]);
  });

test("JEV_REGION=us is refused on a provider that can't honour it", async () => {
  const { s, job } = await classify({ JEV_PROVIDER: "typesafe" });
  let ran = false;
  const env = { ...s.env, JEV_PROVIDER: "cloudflare", JEV_REGION: "us", AI: { run: async () => ((ran = true), {}) } } as unknown as Env;
  expect(() => readConfig(env)).toThrow(/JEV_REGION/);
  await expect(judge(env, { title: "x" }, { q: { type: "noul", instructions: "?", criteria: {} } }, job!)).rejects.toMatchObject({ reason: "not_configured" });
  expect(ran).toBe(false);
});

test("a test that forgets its mock can't reach TypeSafe", async () => {
  // Every test file starts with the guard as its fetch. The guard is tried here over a stub, never over the network.
  expect(realFetch).toBe(guardedFetch);
  const reached: string[] = [];
  const guarded = withoutPaidProviders((async (input: unknown) => (reached.push(String(input)), new Response())) as unknown as typeof fetch);
  for (const input of [GLOBAL, US, new URL(GLOBAL), new Request(US), "https://API.typesafe.ai./v1/systemone"])
    await expect(guarded(input as string)).rejects.toThrow("Tests never call a paid provider");
  await guarded("https://typesafe.ai.example/");
  expect(reached).toEqual(["https://typesafe.ai.example/"]);
});
