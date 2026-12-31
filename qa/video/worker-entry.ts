// QA-only Worker entry: the real Linklog Worker (worker/index.ts, LinkWorkflow) with deterministic edges.
// Nothing here changes product code; it only wraps what the product reaches outside itself:
//  - global fetch: DoH lookups and preview fetches for fixture hosts are answered from qa/video/fixtures.ts,
//    the fake TypeSafe Jev endpoint is answered locally, and every other outbound fetch is refused
//    (QA_ALLOW_NET=1 lifts that), so a run can never reach a real site or a paid API by accident; slack.com is
//    answered by the fake in fake-slack.ts while SLACK_CLIENT_ID is a qa-fake one;
//    Google's token endpoint by the one in fake-google.ts while GOOGLE_CLIENT_ID is a qa-fake one;
//    api.github.com is answered by the one in fake-github.ts while FEEDBACK_GITHUB_TOKEN is a qa-fake one;
//    the keys of the made-up Access on this computer (scripts/local-access.ts) are the one fetch that goes through;
//  - env.BROWSER: a fake Browser Rendering binding whose quickAction answers from the same catalog;
//  - the YouTube transcript source: two fixture videos (qa/video/youtube.ts) have a transcript and none; other ids fail like an unreachable YouTube;
//  - the Workflow step: with QA_FAST_RETRIES=1 every retry backoff is 1 s (product timing otherwise). The Slack
//    import Workflow keeps product timing: a minute between history pages.
import worker, { LinkWorkflow as ProductWorkflow, Operations as ProductOperations, SlackImportWorkflow as ProductSlackImport } from "../../worker/index";
import { exceedsFixtureWindow, fixtureJev } from "../../worker/ai/fixture";
import { FIXTURE_IP, fixtureFor, type BrowserSpec, type PreviewSpec } from "./fixtures";
import { shellMarkdown, tiktokFixture } from "./tiktok";
import { installQaYoutube } from "./youtube";
import { shortResponse } from "./youtube-shorts";
import { xFixture } from "./x-post";
import { signedEvent } from "./creem-events";
import { creemSimulator, simulatedCheckout } from "./creem-simulator";
import { fakeCreem, isCreem } from "./fake-creem";
import { createFakeGithub } from "./fake-github";
import { fakeGoogleToken } from "./fake-google";
import { fakeSlack } from "./fake-slack";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";

type QaEnv = Env & { QA_ALLOW_NET?: string; QA_FAST_RETRIES?: string };

/** How far ahead of the real time this Worker's clock is, for a journey about days that go by (`/api/__qa/clock`). In memory: a new Worker starts at the real time. */
let ahead = 0;
const RealDate = Date;
globalThis.Date = new Proxy(RealDate, {
  construct: (real, args, target) => Reflect.construct(real, args.length ? args : [real.now() + ahead], target),
  get: (real, key) => (key === "now" ? () => real.now() + ahead : Reflect.get(real, key)),
});

installQaYoutube();
const realFetch = globalThis.fetch.bind(globalThis);
/** The latest env seen, for the retry counters (R2). Bindings are the same for every request. */
let current: QaEnv | null = null;
const github = createFakeGithub();
const CREEM_STATE = "qa/creem.json";
/** Of the request that moves the simulator: what an event leaves to do after its answer goes on there. */
let background: ExecutionContext | null = null;
/** The payment page and the subscriptions it sold. Its events go in through the product's own signed route. */
const creem = creemSimulator({
  read: async () => (await current!.CONTENT.get(CREEM_STATE))?.text() ?? null,
  write: (text) => current!.CONTENT.put(CREEM_STATE, text),
  deliver: async (event) => (await worker.fetch!((await signedEvent(current!.BETTER_AUTH_URL!, event)) as never, current!, { waitUntil: (work: Promise<unknown>) => background?.waitUntil(work), passThroughOnException() {} } as unknown as ExecutionContext)).status,
});
const memoryCounters = new Map<string, number>();

function sleep(ms: number, signal?: AbortSignal | null) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}

/** How many times `key` was seen, without counting this read. */
async function seen(env: QaEnv, key: string): Promise<number> {
  return Number((await (await env.CONTENT.get(`qa/counters/${encodeURIComponent(key)}`))?.text()) ?? 0);
}

/** Increments and returns how many times `key` was seen. Durable in R2 so it holds across isolates. */
async function hit(key: string): Promise<number> {
  const env = current;
  if (!env?.CONTENT) {
    const n = (memoryCounters.get(key) ?? 0) + 1;
    memoryCounters.set(key, n);
    return n;
  }
  const k = `qa/counters/${encodeURIComponent(key)}`;
  for (;;) {
    const last = await env.CONTENT.get(k);
    const n = Number((await last?.text()) ?? 0) + 1;
    // Null when another call counted in between: read again, so calls made at once all count.
    if (await env.CONTENT.put(k, String(n), { onlyIf: last ? { etagMatches: last.etag } : new Headers({ "if-none-match": "*" }) })) return n;
  }
}

const fill = (text: string, url: URL) => text.replaceAll("{path}", url.pathname.replace(/^\/+/, "") || "/");

async function previewResponse(spec: PreviewSpec, url: URL, signal: AbortSignal | null): Promise<Response> {
  if ("delayMs" in spec && spec.delayMs) await sleep(spec.delayMs, signal);
  switch (spec.kind) {
    case "html": {
      const title = fill(spec.title, url);
      const description = fill(spec.description ?? "A deterministic QA fixture page.", url);
      return new Response(
        `<!doctype html><html><head><title>${title}</title><meta name="description" content="${description}"><meta property="og:site_name" content="QA fixtures"></head><body><h1>${title}</h1><p>${description}</p></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    case "pdf":
      return new Response("%PDF-1.4\n% QA fixture\n", { headers: { "content-type": "application/pdf" } });
    case "status":
      return new Response(`HTTP ${spec.status}`, { status: spec.status, headers: { "content-type": "text/html", ...spec.headers } });
    case "flaky":
      return (await hit(`preview ${url.href}`)) <= spec.failures
        ? new Response(`HTTP ${spec.status}`, { status: spec.status, headers: { "content-type": "text/html" } })
        : previewResponse(spec.then, url, signal);
  }
}

async function browserResponse(spec: BrowserSpec, url: URL): Promise<Response> {
  switch (spec.kind) {
    case "markdown":
      if (spec.delayMs) await sleep(spec.delayMs);
      return Response.json({ success: true, result: fill(spec.markdown, url) }, { headers: { "x-browser-ms-used": String(spec.browserMs ?? 900) } });
    case "error":
      if (spec.delayMs) await sleep(spec.delayMs);
      return Response.json({ success: false, errors: [{ code: spec.code ?? spec.status, message: spec.message }] }, { status: spec.status, headers: { "x-browser-ms-used": "0" } });
    case "flaky":
      return (await hit(`browser ${url.href}`)) <= spec.failures ? browserResponse(spec.error, url) : browserResponse(spec.then, url);
    case "hang":
      return new Promise<Response>(() => {});
  }
}

/** Fake TypeSafe Jev: the key `qa-fake-invalid` gets 401 (a wrong key); a state past the fixture window gets 400
 * (token window); otherwise a `qa:jev-http=<status>` marker in the content picks the error, and anything else gets fixture answers. Each call is logged (`qa_fake_typesafe`). */
async function fakeTypesafe(request: Request): Promise<Response> {
  const body = (await request.json()) as { state: unknown; questions: Parameters<typeof fixtureJev>[0]["questions"] };
  const badKey = request.headers.get("authorization") === "Bearer qa-fake-invalid";
  const status = badKey ? 401 : Number(JSON.stringify(body.state).match(/qa:jev-http=(\d{3})/)?.[1] ?? 0);
  if (!badKey && exceedsFixtureWindow(body.state)) {
    console.log(JSON.stringify({ event: "qa_fake_typesafe", status: 400 }));
    return Response.json({ error: { message: "state exceeds maximum context length of 32000 tokens" } }, { status: 400 });
  }
  console.log(JSON.stringify({ event: "qa_fake_typesafe", status: status || 200 }));
  if (status) {
    const message = status === 402 ? "Insufficient balance: out of credits" : status === 401 ? "Unauthorized: invalid API key" : "Internal provider error";
    return Response.json({ error: { message } }, { status });
  }
  return Response.json(await fixtureJev(body));
}

globalThis.fetch = async function qaFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input as RequestInfo, init);
  const url = new URL(request.url);
  if (current?.QA_ALLOW_NET !== "1") {
    const video = await shortResponse(request, url, hit);
    if (video) return video;
  }
  const x = current?.QA_ALLOW_NET === "1" ? undefined : await xFixture(url, hit);
  if (x) return x;
  if (url.hostname === "cloudflare-dns.com" && url.pathname === "/dns-query") {
    const name = url.searchParams.get("name") ?? "";
    if ((name === "www.tiktok.com" || name === "www.youtube.com") && current?.QA_ALLOW_NET !== "1") return Response.json({ Answer: [{ type: 1, data: FIXTURE_IP }] });
    const fixture = fixtureFor(name);
    if (!fixture && current?.QA_ALLOW_NET === "1") return realFetch(input as RequestInfo, init);
    // Non-fixture hosts resolve to nothing: they read as "could not be reached", never as a real site.
    const answer = fixture && fixture.dns !== "nxdomain" && url.searchParams.get("type") === "A" ? [{ name, type: 1, TTL: 60, data: FIXTURE_IP }] : [];
    return Response.json({ Status: !fixture || fixture.dns === "nxdomain" ? 3 : 0, Answer: answer }, { headers: { "content-type": "application/dns-json" } });
  }
  if (url.hostname === "www.tiktok.com" && current?.QA_ALLOW_NET !== "1") {
    const html = tiktokFixture(url);
    return new Response(html, { status: html ? 200 : 404, headers: { "content-type": "text/html" } });
  }
  const fixture = fixtureFor(url.hostname);
  if (fixture) return previewResponse(fixture.preview, url, init?.signal ?? request.signal);
  // Every TypeSafe endpoint, whatever the key and even with QA_ALLOW_NET: a QA run never makes a paid call.
  if (/(^|\.)typesafe\.ai$/.test(url.hostname)) return fakeTypesafe(request);
  // Creem likewise: whatever the key, no run reaches it.
  if (isCreem(url.hostname)) {
    console.log(JSON.stringify({ event: "qa_fake_creem", path: url.pathname.replace(/sub_\w+/, "sub") }));
    return fakeCreem(request, creem.checkouts, creem);
  }
  if (url.hostname === "slack.com" && current?.SLACK_CLIENT_ID?.startsWith("qa-fake")) {
    const method = url.pathname.replace(/^\/api\//, "");
    console.log(JSON.stringify({ event: "qa_fake_slack", method }));
    await hit(`slack call ${method}`);
    return fakeSlack(request, { clientId: current.SLACK_CLIENT_ID, clientSecret: current.SLACK_CLIENT_SECRET, firstUse: async (code) => (await hit(`slack code ${code}`)) === 1 });
  }
  // The alerts' Slack webhook (FAC-642), counted for __qa/slack-calls?method=incoming-webhook. It never leaves here.
  if (url.hostname === "hooks.slack.com") {
    await hit("slack call incoming-webhook");
    return new Response("ok");
  }
  if (url.hostname === "oauth2.googleapis.com" && current?.GOOGLE_CLIENT_ID?.startsWith("qa-fake")) return fakeGoogleToken(request, { firstUse: async (code) => (await hit(`google code ${code}`)) === 1 });
  if (url.hostname === "api.github.com" && current?.FEEDBACK_GITHUB_TOKEN?.startsWith("qa-fake")) return github.handle(request);
  // The keys of the made-up Access on this computer (scripts/local-access.ts).
  if (url.hostname === "127.0.0.1" && url.href === `${current?.OPS_ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`) return realFetch(input as RequestInfo, init);
  if (current?.QA_ALLOW_NET === "1") return realFetch(input as RequestInfo, init);
  console.log(JSON.stringify({ event: "qa_blocked_fetch", host: url.hostname }));
  throw new TypeError(`QA harness blocked network access to ${url.hostname}`);
} as typeof fetch;

const fakeBrowser = {
  async quickAction(action: string, options: { url: string }) {
    const url = new URL(options.url);
    if (url.hostname === "www.tiktok.com" && tiktokFixture(url)) return browserResponse({ kind: "markdown", markdown: shellMarkdown }, url);
    const fixture = fixtureFor(url.hostname);
    console.log(JSON.stringify({ event: "qa_browser_quick_action", action, host: url.hostname }));
    if (!fixture) return Response.json({ success: false, errors: [{ code: 404, message: "QA harness: not a fixture host" }] }, { status: 404 });
    return browserResponse(fixture.browser ?? { kind: "markdown", markdown: `# ${url.hostname}\n\nGeneric QA content for {path}.` }, url);
  },
};

function qaEnv(env: QaEnv): QaEnv {
  current = env;
  return Object.assign(Object.create(env), { ...env, BROWSER: fakeBrowser }) as QaEnv;
}

function fastStep(step: WorkflowStep): WorkflowStep {
  const faster = (config: unknown) => {
    if (!config || typeof config !== "object" || !("retries" in config)) return config;
    const c = config as { retries: { limit: number; delay: string | number; backoff?: string } };
    return { ...c, retries: { ...c.retries, delay: "1 second", backoff: "constant" } };
  };
  // The step is an RPC stub: any property read (even `.call` or `.bind`) becomes a remote method, so a Proxy
  // can't wrap it. Delegate the four methods explicitly instead.
  const s = step as unknown as Record<string, (...args: unknown[]) => unknown>;
  return {
    do: (name: string, a: unknown, b?: unknown) => (b === undefined ? s.do!(name, a) : s.do!(name, faster(a), b)),
    sleep: (name: string, duration: unknown) => s.sleep!(name, duration),
    sleepUntil: (name: string, until: unknown) => s.sleepUntil!(name, until),
    waitForEvent: (name: string, options: unknown) => s.waitForEvent!(name, options),
  } as unknown as WorkflowStep;
}

export class LinkWorkflow extends ProductWorkflow {
  constructor(ctx: ExecutionContext, env: QaEnv) {
    super(ctx as never, qaEnv(env));
  }
  override async run(event: WorkflowEvent<{ id: string }>, step: WorkflowStep) {
    return super.run(event, (this.env as QaEnv).QA_FAST_RETRIES === "1" ? fastStep(step) : step);
  }
}

/** The product's Slack import, with slack.com answered by the fake (its pacing and Retry-After waits unchanged). */
export class SlackImportWorkflow extends ProductSlackImport {
  constructor(ctx: ExecutionContext, env: QaEnv) {
    super(ctx as never, qaEnv(env));
  }
}

/** What the operations web is bound to, with GitHub answered by the fake. */
export class Operations extends ProductOperations {
  constructor(ctx: ExecutionContext, env: QaEnv) {
    super(ctx, qaEnv(env));
  }
}

export default {
  queue: (batch, env) => (worker.queue as (b: typeof batch, e: Env) => Promise<void>)(batch, qaEnv(env)),
  scheduled: (event, env, ctx) => worker.scheduled!(event, qaEnv(env), ctx),
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Harness probe: proves the QA entry (not the product one) is serving.
    if (url.pathname === "/api/__qa/health") return Response.json({ qa: true, fastRetries: env.QA_FAST_RETRIES === "1", jev: env.JEV_PROVIDER });
    // How many times the Worker called a slack.com method on the fake, e.g. ?method=apps.uninstall.
    if (url.pathname === "/api/__qa/slack-calls") return seen(env, `slack call ${url.searchParams.get("method")}`).then((calls) => Response.json({ calls }));
    // Every metered provider call. The product shows calls only to an operator, added up (ADR 0006).
    if (url.pathname === "/api/__qa/calls")
      return env.DB.prepare("SELECT batch_id,job_id,link_id,provider,service,operation,status FROM usage_events ORDER BY created_at DESC").all().then(({ results }) => Response.json({ events: results }));
    // Moves the clock of the whole Worker, the simulated Creem included, to `ahead` milliseconds after the real one.
    if (url.pathname === "/api/__qa/clock" && request.method === "POST") {
      ahead = Number(await request.text());
      return Response.json({ now: Date.now() });
    }
    // The issues feedback made on the fake GitHub, as anyone on the internet would read them.
    if (url.pathname === "/api/__qa/github-issues") return Response.json({ issues: github.issues });
    background = ctx;
    const live = qaEnv(env), simulated = await creem.handle(request);
    if (simulated) return simulated;
    const response = await worker.fetch!(request, live, ctx);
    if (url.pathname !== "/api/payments/checkout" || !response.ok) return response;
    // The page the fake API names is on no real host: the browser gets the one this Worker serves.
    const { url: page } = (await response.json()) as { url: string };
    return Response.json({ url: simulatedCheckout(page, live.BETTER_AUTH_URL!) });
  },
} satisfies ExportedHandler<QaEnv, { id: string }>;
