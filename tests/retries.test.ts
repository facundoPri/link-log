// FAC-48 S3: classified failure reasons, bounded retries with backoff, visible attempts and telemetry.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { fakes, freezeClock, resetClock, setup, tick } from "./worker-harness";
import { FAILURE_MESSAGES, jobProgress } from "../src/failures";
import { ADAPTER_MESSAGES, LinkFailure } from "../worker/failures";
import { ATTEMPT_BUDGET_MS } from "../worker/handlers/extract";
import type { Job } from "../src/types";
import { mockNetwork } from "./support/network";

let logs: Record<string, unknown>[] = [];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  logs = [];
  spy = spyOn(console, "log").mockImplementation((line: unknown) => {
    try { const v = JSON.parse(String(line)); if (v.event === "link_step_failed") logs.push(v); } catch { /* not JSON */ }
  });
});
const budgets = { ...ATTEMPT_BUDGET_MS };
let network: ReturnType<typeof mockNetwork> | undefined;
afterEach(() => { network?.restore(); network = undefined; spy.mockRestore(); resetClock(); Object.assign(ATTEMPT_BUDGET_MS, budgets); });

type S = Awaited<ReturnType<typeof setup>>;
const save = async (s: S, url: string) => (await s.api("/links", "POST", { url })).data.id as string;
const reextract = (s: S, id: string) => s.api("/batches", "POST", { kind: "extract", ids: [id] });
const lastJob = (s: S, id: string) => s.db.query("SELECT * FROM jobs WHERE link_id=? ORDER BY rowid DESC LIMIT 1").get(id) as Job;
const attempts = (s: S, name: string) => s.steps.filter((x) => x.name === name).map((x) => x.attempts);
const linkRow = (s: S, id: string) => s.db.query("SELECT preview_reason,content_reason,title FROM links WHERE id=?").get(id) as any;

test("retry config: preview 2 retries, Markdown 1, both with exponential backoff", async () => {
  const s = await setup({ placeholder: true });
  await save(s, "https://cfg.example/x");
  await s.runQueued();
  expect(s.steps.find((x) => x.name === "resolve-and-preview")?.retries).toMatchObject({ limit: 2, backoff: "exponential" });
  expect(s.steps.find((x) => x.name === "extract-content")?.retries).toMatchObject({ limit: 1, backoff: "exponential" });
});

for (const [label, meta, reason] of [
  ["403 bot wall", { http: 403 }, "blocked"],
  ["Cloudflare challenge", { http: 503, headers: { "cf-mitigated": "challenge" } }, "blocked"],
  ["404", { http: 404 }, "not_found"],
  ["410", { http: 410 }, "not_found"],
  ["PDF", { http: 200, type: "application/pdf" }, "not_html"],
] as const)
  test(`preview ${label} fails fast (1 attempt) with reason ${reason}; content is still extracted`, async () => {
    const s = await setup({ placeholder: true });
    fakes.meta = meta;
    const id = await save(s, "https://fast.example/doc");
    await s.runQueued();
    expect(fakes.calls.meta).toBe(1);
    expect(attempts(s, "resolve-and-preview")).toEqual([1]);
    expect(await s.view(id)).toMatchObject({ status: "failed", content: "ready", job: "done/Done", preview_reason: reason });
    expect(lastJob(s, id).preview_reason).toBe(reason);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ event: "link_step_failed", link_id: id, job_id: lastJob(s, id).id, step: "preview", adapter: "preview", attempt: 1, max_attempts: 3, final: true, reason, domain: "fast.example" });
    if (label === "PDF") expect(logs[0]).toMatchObject({ http_status: 200, content_type: "application/pdf" });
  });

for (const [label, meta, reason] of [
  ["429", { http: 429 }, "rate_limited"],
  ["5xx", { http: 502 }, "site_error"],
  ["timeout", { throws: "The operation timed out." }, "timeout"],
  ["DNS", { throws: "DNS unavailable" }, "unreachable"],
] as const)
  test(`preview ${label} is retried twice (3 attempts), then only the preview fails`, async () => {
    const s = await setup({ placeholder: true });
    fakes.meta = meta;
    const id = await save(s, "https://slow.example/x");
    await s.runQueued();
    expect(fakes.calls.meta).toBe(3);
    expect(await s.view(id)).toMatchObject({ status: "failed", content: "ready", job: "done/Done", preview_reason: reason });
    expect(logs.map((l) => [l.adapter, l.attempt, l.final, l.reason])).toEqual([["preview", 1, false, reason], ["preview", 2, false, reason], ["preview", 3, true, reason]]);
  });

test("transient preview failure → retry → success never shows Needs attention; Activity shows attempt 2 of 3", async () => {
  const s = await setup({ placeholder: true });
  fakes.meta = [{ http: 503 }, { status: "ready" }];
  const id = await save(s, "https://flaky.example/x");
  const batch = s.db.query("SELECT batch_id FROM jobs WHERE link_id=?").get(id) as { batch_id: string };
  let during: Awaited<ReturnType<S["view"]>> | undefined, job: Job | undefined;
  fakes.onMeta = async () => {
    if (fakes.calls.meta !== 2) return;
    during = await s.view(id);
    job = (await s.api(`/batches/${batch.batch_id}`)).data.jobs[0];
  };
  await s.runQueued();
  expect(during).toMatchObject({ status: "pending", processing: true, previewing: true, attention: false, job: "running/Fetching preview" });
  expect(job).toMatchObject({ attempt: 2, max_attempts: 3, reason: "site_error" });
  expect(job).toMatchObject({ attempt_budget_ms: 20_000, adapter: "preview" });
  expect(jobProgress(job!)).toEqual({ step: "Fetching preview · Attempt 2 of 3 · 0s of 20s", note: `Previous attempt: ${FAILURE_MESSAGES.site_error}` });
  expect(await s.view(id)).toMatchObject({ status: "ready", content: "ready", attention: false, preview_reason: null, job: "done/Done" });
  expect(lastJob(s, id).preview_reason).toBeNull();
});

test("transient Markdown failure → 1 retry → success never shows Needs attention", async () => {
  const s = await setup({ placeholder: true });
  fakes.content = [{ throws: "Markdown: HTTP 503" }, { markdown: "# ok" }];
  const id = await save(s, "https://md.example/x");
  let during: Awaited<ReturnType<S["view"]>> | undefined, job: Job | undefined;
  fakes.onContent = async () => {
    if (fakes.calls.content !== 2) return;
    during = await s.view(id);
    job = lastJob(s, id);
  };
  await s.runQueued();
  expect(fakes.calls.content).toBe(2);
  expect(during).toMatchObject({ content: "queued", processing: true, attention: false, job: "running/Extracting content" });
  expect(jobProgress(job!)).toEqual({ step: "Extracting content · Attempt 2 of 2 · 0s of 1m 40s", note: `Previous attempt: ${FAILURE_MESSAGES.site_error}` });
  expect(await s.view(id)).toMatchObject({ content: "ready", attention: false, err: null, content_reason: null, job: "done/Done" });
});

test("Markdown keeps failing: 2 attempts, then the link fails with a plain reason", async () => {
  const s = await setup({ placeholder: true });
  fakes.content = { throws: "Navigation timeout of 30000 ms exceeded" };
  const id = await save(s, "https://md.example/slow");
  await s.runQueued();
  expect(fakes.calls.content).toBe(2);
  expect(await s.view(id)).toMatchObject({ content: "failed", attention: true, err: FAILURE_MESSAGES.timeout, content_reason: "timeout", job: "failed/Needs attention" });
  expect(lastJob(s, id)).toMatchObject({ reason: "timeout", error: FAILURE_MESSAGES.timeout });
  expect(logs.map((l) => [l.step, l.adapter, l.attempt, l.final])).toEqual([["content", "web", 1, false], ["content", "web", 2, true]]);
});

for (const [label, content, reason] of [
  ["blocked", { throws: "Markdown: HTTP 403" }, "blocked"],
  ["empty page", { error: new LinkFailure("empty") }, "empty"], // what the web adapter throws for no content
  ["private host", { throws: "Private host" }, "unreachable"],
] as const)
  test(`Markdown ${label} fails fast without a retry`, async () => {
    const s = await setup({ placeholder: true });
    fakes.content = content;
    const id = await save(s, "https://md.example/fast");
    await s.runQueued();
    expect(fakes.calls.content).toBe(1);
    expect(await s.view(id)).toMatchObject({ content: "failed", content_reason: reason, err: FAILURE_MESSAGES[reason] });
  });

test("a failed re-extract with previous content keeps it, stays out of Needs attention and is recorded in Activity", async () => {
  const s = await setup({ placeholder: true });
  const id = await save(s, "https://kept.example/x");
  await s.runQueued();
  fakes.content = { throws: "Markdown: HTTP 503" };
  await reextract(s, id);
  await s.runQueued();
  expect(fakes.calls.content).toBe(3);
  expect(await s.view(id)).toMatchObject({ status: "ready", content: "ready", attention: false, err: FAILURE_MESSAGES.site_error, content_reason: "site_error" });
  expect(lastJob(s, id)).toMatchObject({ status: "failed", reason: "site_error", error: FAILURE_MESSAGES.site_error });
  expect(s.db.query("SELECT count(*) n FROM usage_events WHERE link_id=?").get(id)).toEqual({ n: 0 }); // the fake adapter is not metered
});

test("a failed preview on re-extract keeps the previous preview and records the reason only in Activity", async () => {
  const s = await setup({ placeholder: true });
  const id = await save(s, "https://kept.example/p");
  await s.runQueued();
  fakes.meta = { http: 429 };
  await reextract(s, id);
  await s.runQueued();
  expect(await s.view(id)).toMatchObject({ status: "ready", content: "ready", attention: false, preview_reason: null });
  expect(linkRow(s, id).title).toBe("kept.example");
  const job = lastJob(s, id);
  expect(job).toMatchObject({ status: "done", preview_reason: "rate_limited" });
  expect(jobProgress(job).note).toBe(`No preview: ${FAILURE_MESSAGES.rate_limited}`);
});

test("a later successful preview clears the reason; Retry preview records its own reason", async () => {
  const s = await setup({ placeholder: true });
  fakes.meta = { http: 404 };
  const id = await save(s, "https://later.example/x");
  await s.runQueued();
  expect(linkRow(s, id).preview_reason).toBe("not_found");
  fakes.meta = { http: 200, type: "application/pdf" };
  const retry = await s.api(`/links/${id}/retry`, "POST");
  await s.runQueued();
  expect(await s.view(id)).toMatchObject({ status: "failed", preview_reason: "not_html", attention: true, job: "failed/Needs attention" });
  const job = s.db.query("SELECT id FROM jobs WHERE batch_id=?").get(retry.data.batchId) as { id: string };
  expect(logs.at(-1)).toMatchObject({ step: "preview", adapter: "preview", reason: "not_html", final: true, job_id: job.id });
  fakes.meta = { status: "ready" };
  await s.api(`/links/${id}/retry`, "POST");
  await s.runQueued();
  expect(await s.view(id)).toMatchObject({ status: "ready", preview_reason: null, attention: false });
});

// Round 2 (S3 review).

const envelope = (status: number, body: unknown) =>
  () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const failedEnvelope = (status: number, message: string, code?: number) => envelope(status, { success: false, errors: [{ code, message }] });
// A public IP literal skips DNS in validateDestination, so the real web adapter runs offline.
const PUBLIC_URL = "https://93.184.216.34/page";

for (const [status, message, code, reason, calls] of [
  [403, "Authentication error", 10000, "service_unavailable", 1], // the Browser API's own account error, not the site
  [403, "Forbidden", undefined, "blocked", 1],
  [404, "Not found", undefined, "not_found", 1],
  [422, "Navigation timeout of 30000 ms exceeded", undefined, "timeout", 2], // how the API reports a render timeout
  [429, "Rate limit exceeded", undefined, "rate_limited", 2],
  [503, "Service unavailable", undefined, "site_error", 2],
] as const)
  test(`real web adapter: a JSON ${status} "${message}" envelope is ${reason} with ${calls} Browser call(s)`, async () => {
    const s = await setup({ placeholder: true });
    fakes.browser = failedEnvelope(status, message, code);
    const id = await save(s, PUBLIC_URL);
    await s.runQueued();
    expect(fakes.calls.browser).toBe(calls);
    expect(s.db.query("SELECT count(*) n FROM usage_events WHERE link_id=? AND service='browser-markdown' AND status='failed'").get(id)).toEqual({ n: calls });
    expect(await s.view(id)).toMatchObject({ content: "failed", content_reason: reason, err: FAILURE_MESSAGES[reason] });
    expect(logs.at(-1)).toMatchObject({ step: "content", adapter: "web", reason, http_status: status, final: true, attempt: calls });
    expect(String(logs.at(-1)!.detail)).toContain(message);
  });

test("the Markdown call bounds its own navigation and action below the attempt budget (the binding takes no abort signal)", async () => {
  const s = await setup({ placeholder: true });
  let options: Record<string, any> = {};
  fakes.browser = (_action, o) => ((options = o), envelope(200, { success: true, result: "# Page" })());
  await save(s, PUBLIC_URL);
  await s.runQueued();
  expect(options.gotoOptions.timeout).toBeGreaterThan(0);
  expect(options.actionTimeout).toBeGreaterThan(0);
  // Navigation is capped at 60 s by the API; both bounds together leave room for the call's own overhead.
  expect(options.gotoOptions.timeout).toBeLessThanOrEqual(60_000);
  expect(options.gotoOptions.timeout + options.actionTimeout).toBeLessThan(ATTEMPT_BUDGET_MS.content * 0.8);
});

test("a timed-out Markdown call that answers during the next attempt can't replace its content or count as a success", async () => {
  const s = await setup({ placeholder: true });
  ATTEMPT_BUDGET_MS.content = 20;
  let releaseFirst!: (r: Response) => void;
  const ok = (markdown: string) => new Response(JSON.stringify({ success: true, result: markdown }), { status: 200 });
  fakes.browser = async () => {
    if (fakes.calls.browser === 1) return new Promise<Response>((resolve) => (releaseFirst = resolve));
    // Attempt 2 is running: the abandoned first call answers now and finishes its work.
    releaseFirst(ok("# timed-out first attempt"));
    await Bun.sleep(5);
    return ok("# second attempt");
  };
  const id = await save(s, PUBLIC_URL);
  await s.runQueued();
  await Bun.sleep(5);
  expect(fakes.calls.browser).toBe(2);
  const link = s.db.query("SELECT content_key,content_state,content_error FROM links WHERE id=?").get(id) as any;
  expect(link).toMatchObject({ content_state: "ready", content_error: null });
  expect(s.r2.get(link.content_key)).toBe("# second attempt");
  expect([...s.r2.values()]).not.toContain("# timed-out first attempt");
  expect(s.db.query("SELECT status,error FROM usage_events WHERE link_id=? ORDER BY rowid").all(id)).toEqual([
    { status: "failed", error: "The attempt timed out before the provider answered." },
    { status: "done", error: null },
  ]);
  expect(lastJob(s, id)).toMatchObject({ status: "done" });
});

test("an adapter that ignores the abort still can't publish a timed-out result: only the accepted attempt is stored", async () => {
  const s = await setup({ placeholder: true });
  ATTEMPT_BUDGET_MS.content = 20;
  let releaseFirst!: (markdown: string) => void;
  const first = new Promise<string>((resolve) => (releaseFirst = resolve));
  fakes.content = [{ wait: first }, { markdown: "# second attempt" }];
  // The abandoned call answers right after the accepted attempt stored its content, before it is saved.
  const content = s.env.CONTENT as unknown as { put: (k: string, v: string, o?: unknown) => Promise<void> };
  const put = content.put;
  content.put = async (k, v, o) => {
    await put(k, v, o);
    if (v === "# second attempt") { releaseFirst("# timed-out first attempt"); await Bun.sleep(5); }
  };
  const id = await save(s, "https://late.example/x");
  await s.runQueued();
  await Bun.sleep(5);
  const link = s.db.query("SELECT content_key,content_state FROM links WHERE id=?").get(id) as any;
  expect(link.content_state).toBe("ready");
  expect(s.r2.get(link.content_key)).toBe("# second attempt");
  expect([...s.r2.values()]).toEqual(["# second attempt"]);
});

test("real web adapter: a successful envelope is saved; an empty one fails fast", async () => {
  const s = await setup({ placeholder: true });
  fakes.browser = envelope(200, { success: true, result: "# Real page" });
  const id = await save(s, PUBLIC_URL);
  await s.runQueued();
  expect(await s.view(id)).toMatchObject({ content: "ready", err: null });
  fakes.browser = envelope(200, { success: true, result: "  " });
  await reextract(s, id);
  await s.runQueued();
  expect(fakes.calls.browser).toBe(2);
  expect(lastJob(s, id)).toMatchObject({ status: "failed", reason: "empty" });
});

const pageTitle = "TikTok - Make Your Day";
const frontmatter = `---\ntitle: "${pageTitle}"\n---\n`;

for (const [label, result, title, reason] of [
  ["frontmatter only", frontmatter, pageTitle, "empty"],
  ["nested page metadata", '---\ntitle: "News"\nmeta:\n  "og:title": "News"\n---', undefined, "empty"],
  ["a repeated frontmatter title", `${frontmatter}\n# ${pageTitle}\n`, undefined, "empty"],
  ["a repeated Browser title", `# ${pageTitle}`, pageTitle, "empty"],
  ["a login wall repeating its title", "# Log in to continue", "Log in to continue", "login_wall"],
] as const)
  test(`real web adapter: ${label} falls back to the preview with reason ${reason}`, async () => {
    const s = await setup();
    fakes.meta = { status: "ready", title: pageTitle };
    fakes.browser = envelope(200, { success: true, result, meta: { title } });
    const id = await save(s, PUBLIC_URL);
    await s.runQueued();
    expect(await s.view(id)).toMatchObject({ content: "partial", content_reason: reason, err: FAILURE_MESSAGES[reason] });
    expect([...s.r2.values()]).toEqual([pageTitle]);
    expect(fakes.calls.browser).toBe(1);
  });

test("real web adapter: frontmatter without a usable preview leaves a visible failure", async () => {
  const s = await setup({ placeholder: true });
  fakes.browser = envelope(200, { success: true, result: "---\r\nlang: en\r\n---" });
  const id = await save(s, PUBLIC_URL);
  await s.runQueued();
  expect(await s.view(id)).toMatchObject({ content: "failed", content_reason: "empty", err: FAILURE_MESSAGES.empty });
  expect(s.r2.size).toBe(0);
});

for (const [label, result] of [
  ["short text", "OK"],
  ["a notice between rules", "---\nNotice: Station closed until noon\n---"],
  ["prose between rules", "---\ntitle: Trains delayed\n\nTake the bus.\n---"],
  ["a link between rules", "---\nhttps://example.org\n---"],
  ["a distinct headline", `${frontmatter}# Trains resume at noon`],
  ["a short paragraph after a repeated title", `${frontmatter}# ${pageTitle}\n\nGo!`],
  ["an image", `${frontmatter}![Map](https://example.org/map.png)`],
] as const)
  test(`real web adapter: keeps ${label} intact`, async () => {
    const s = await setup();
    fakes.browser = envelope(200, { success: true, result, meta: { title: pageTitle } });
    const id = await save(s, PUBLIC_URL);
    await s.runQueued();
    expect(await s.view(id)).toMatchObject({ content: "ready", content_reason: null });
    expect([...s.r2.values()]).toEqual([result]);
  });

test("a failed preview stays out of Needs attention while Markdown is retrying, including after a reload", async () => {
  const s = await setup({ placeholder: true });
  fakes.meta = { http: 403 };
  fakes.content = [{ throws: "Markdown: HTTP 503" }, { throws: "Markdown: HTTP 503" }];
  const id = await save(s, "https://mixed.example/x");
  let during: Awaited<ReturnType<S["view"]>> | undefined;
  fakes.onContent = async () => {
    if (fakes.calls.content === 2) during = await s.view(id); // view() reloads GET /api/library
  };
  await s.runQueued();
  expect(during).toMatchObject({ status: "failed", preview_reason: "blocked", content: "queued", processing: true, attention: false, job: "running/Extracting content" });
  // Settled: both axes failed for good, with readable reasons.
  expect(await s.view(id)).toMatchObject({ status: "failed", preview_reason: "blocked", content: "failed", content_reason: "site_error", processing: false, attention: true });
});

test("a hanging Markdown call fails inside the attempt at its time budget and is retried once", async () => {
  const s = await setup({ placeholder: true });
  ATTEMPT_BUDGET_MS.content = 20;
  fakes.content = { pending: true };
  const id = await save(s, "https://hang.example/x");
  await s.runQueued();
  expect(fakes.calls.content).toBe(2);
  expect(logs.map((l) => [l.step, l.adapter, l.attempt, l.final, l.reason])).toEqual([["content", "web", 1, false, "timeout"], ["content", "web", 2, true, "timeout"]]);
  expect(await s.view(id)).toMatchObject({ content: "failed", content_reason: "timeout", err: FAILURE_MESSAGES.timeout });
});

test("an attempt ended by the engine's step timeout is still recorded, with the persisted step and attempt", async () => {
  const s = await setup({ placeholder: true });
  ATTEMPT_BUDGET_MS.content = 60_000; // the engine gives up first
  s.engine.timeoutMs = 20;
  fakes.content = { pending: true };
  const id = await save(s, "https://engine.example/x");
  await s.runQueued();
  expect(fakes.calls.content).toBe(2);
  expect(logs.map((l) => [l.step, l.adapter, l.attempt, l.max_attempts, l.final, l.reason])).toEqual([
    ["content", "web", 1, 2, false, "timeout"], // noticed when attempt 2 starts
    ["content", "web", 2, 2, true, "timeout"], // the step's final rejection, from record-failure
  ]);
  expect(lastJob(s, id)).toMatchObject({ status: "failed", reason: "timeout", error: FAILURE_MESSAGES.timeout });
});

test("a long-running attempt shows elapsed time against its budget, also after a reload", async () => {
  const s = await setup({ placeholder: true });
  const id = await save(s, "https://long.example/x");
  const batch = (s.db.query("SELECT batch_id FROM jobs WHERE link_id=?").get(id) as { batch_id: string }).batch_id;
  let shown: string | null = null;
  fakes.onContent = async () => {
    tick(40_000);
    const job = (await s.api(`/batches/${batch}`)).data.jobs[0] as Job; // what Activity polls after a reload
    shown = jobProgress(job).step;
  };
  await s.runQueued();
  expect(shown!).toBe("Extracting content · Attempt 1 of 2 · 40s of 1m 40s");
});

test("a bookkeeping failure after extraction shows the plain reason; the raw error goes only to the logs", async () => {
  const s = await setup({ placeholder: true });
  fakes.failSql = /content_state='ready'/; // the save-content write
  const id = await save(s, "https://busy.example/x");
  await s.runQueued();
  const v = await s.view(id);
  expect(v).toMatchObject({ content: "failed", err: FAILURE_MESSAGES.unknown, content_reason: "unknown" });
  expect(lastJob(s, id)).toMatchObject({ status: "failed", error: FAILURE_MESSAGES.unknown, reason: "unknown" });
  expect(logs.at(-1)).toMatchObject({ final: true, reason: "unknown", adapter: "web" });
  expect(String(logs.at(-1)!.detail)).toContain("SQLITE_BUSY");
});

test("an allowlisted adapter message is kept for users; the appended technical detail is not", async () => {
  const s = await setup({ placeholder: true });
  fakes.discoverError = `${ADAPTER_MESSAGES.instagramLogin} Rendered retry: Rendered post: HTTP 500`;
  const id = await save(s, "https://social.example/p/1");
  await s.runQueued();
  expect(await s.view(id)).toMatchObject({ content: "failed", err: ADAPTER_MESSAGES.instagramLogin });
  expect(logs.at(-1)).toMatchObject({ step: "content", adapter: "x", final: true });
  fakes.discoverError = "TypeError: Cannot read properties of undefined (reading 'text')";
  await reextract(s, id);
  await s.runQueued();
  expect(await s.view(id)).toMatchObject({ content: "failed", err: FAILURE_MESSAGES.unknown });
});

// FAC-645: a rate limit is its own reason, waits what the site asks for and stops at the usual attempts.
// The real preview and the real web adapter run here, against a mocked network and a simulated clock.

const SEARCH = "https://www.google.com/search?q=fixture";
const SORRY = "https://www.google.com/sorry/index?continue=https://www.google.com/search%3Fq%3Dfixture&q=token";
const redirect = (location: string, headers: Record<string, string> = {}) => new Response(null, { status: 302, headers: { location, ...headers } });
const html = (title: string) => new Response(`<title>${title}</title>`, { headers: { "content-type": "text/html" } });
const limited = (retryAfter?: string) => new Response("Too many requests", { status: 429, headers: { "content-type": "text/html", ...(retryAfter && { "Retry-After": retryAfter }) } });
/** What Browser Rendering answers for a page: its own 200, with the page's status and headers in `meta`. */
const rendered = (result: string, meta: Record<string, unknown> = {}) => envelope(200, { success: true, result, meta: { status: 200, title: "", ...meta } });
const UNUSUAL_TRAFFIC = "Our systems have detected unusual traffic from your computer network. This page checks to see if it's really you sending the requests, and not a robot.";
async function realExtraction(site: (url: string) => Response, browser: typeof fakes.browser) {
  const s = await setup();
  // An HTTP date has whole seconds, and tests in other files share this clock and can leave it between two.
  freezeClock();
  tick(1000 - (Date.now() % 1000));
  fakes.realMeta = true;
  fakes.browser = browser;
  network = mockNetwork(site);
  return s;
}
/** Every wait of the job, in seconds, under the step it belongs to. */
const waits = (s: S) => s.waits.map((w) => [w.name, w.ms / 1000]);
const html503 = () => new Response(null, { status: 503, headers: { "content-type": "text/html" } });
/** Answers in order, one per request to the site; the last one sticks. */
const answers = (...list: (() => Response)[]) => () => list[Math.min(network!.requests.length, list.length) - 1]!();
const PAGE = rendered("# Page\n\nBody");
const LIMITED_URL = "https://limited.example/page";

test("a Google search sent to the /sorry notice is rate_limited on both steps: 3 + 2 attempts, the notice is never requested", async () => {
  const s = await realExtraction(() => redirect(SORRY), rendered(UNUSUAL_TRAFFIC, { status: 429, finalUrl: SORRY }));
  const id = await save(s, SEARCH);
  await s.runQueued();
  expect(network!.requests.map((r) => r.url)).toEqual([SEARCH, SEARCH, SEARCH]);
  expect(fakes.calls.browser).toBe(2);
  expect(waits(s)).toEqual([["resolve-and-preview", 5], ["resolve-and-preview", 10], ["extract-content", 10]]);
  expect(logs.map((l) => [l.step, l.attempt, l.final, l.reason])).toEqual([
    ["preview", 1, false, "rate_limited"], ["preview", 2, false, "rate_limited"], ["preview", 3, true, "rate_limited"],
    ["content", 1, false, "rate_limited"], ["content", 2, true, "rate_limited"],
  ]);
  expect(await s.view(id)).toMatchObject({
    status: "failed", preview_reason: "rate_limited", content: "failed", content_reason: "rate_limited", processing: false,
    attention: true, attention_kind: "content", attention_reason: "rate_limited", err: FAILURE_MESSAGES.rate_limited, job: "failed/Needs attention",
  });
  expect(lastJob(s, id)).toMatchObject({ status: "failed", reason: "rate_limited", preview_reason: "rate_limited" });
  expect(s.r2.size).toBe(0);
  // Settled: nothing is queued or left holding a slot, so nothing asks Google again on its own.
  expect(s.sent).toEqual([]);
  expect(s.db.query("SELECT count(*) n FROM provider_leases").get()).toEqual({ n: 0 });
});

test("a batch of Google links under one rate limit stays bounded and every link ends rate_limited", async () => {
  const s = await realExtraction(() => redirect(SORRY), rendered(UNUSUAL_TRAFFIC, { status: 429, finalUrl: SORRY }));
  const ids: string[] = [];
  for (let i = 0; i < 11; i++) ids.push(await save(s, `${SEARCH}${i}`));
  await s.runQueued();
  expect(network!.requests).toHaveLength(11 * 3);
  expect(fakes.calls.browser).toBe(11 * 2);
  for (const id of ids) expect(await s.view(id)).toMatchObject({ preview_reason: "rate_limited", content_reason: "rate_limited", processing: false, job: "failed/Needs attention" });
  expect(s.sent).toEqual([]);
});

for (const [label, retryAfter] of [
  ["seconds that fit the usual backoff", () => "5"],
  ["a shorter value", () => "1"],
  ["an HTTP date that fits", () => new Date(Date.now() + 4_000).toUTCString()],
  ["a past date", () => new Date(Date.now() - 60_000).toUTCString()],
  ["no header", () => undefined],
  ["a negative number", () => "-30"],
  ["text", () => "soon"],
  ["a fraction", () => "30.5"],
] as const)
  test(`preview 429 with Retry-After as ${label}: the usual 5 s backoff, then it recovers`, async () => {
    const s = await realExtraction(() => (network!.requests.length === 1 ? limited(retryAfter()) : html("Recovered")), PAGE);
    const id = await save(s, LIMITED_URL);
    await s.runQueued();
    expect(waits(s)).toEqual([["resolve-and-preview", 5]]);
    expect(network!.requests).toHaveLength(2);
    expect(await s.view(id)).toMatchObject({ status: "ready", preview_reason: null, content: "ready", content_reason: null, attention: false, job: "done/Done" });
  });

// What a 429 may add to the queue: never more than the 25 s the usual backoffs already take (5 + 10 + 10).
for (const [label, site, previews, contents, expected] of [
  ["6 s does not fit the preview's first backoff: content waits it out", answers(() => limited("6")), 1, 1, [["wait-retry-after", 6]]],
  ["15 s, all the preview may wait, moves to content", answers(() => limited("15")), 1, 1, [["wait-retry-after", 15]]],
  ["16 s does not fit: nothing else is requested", answers(() => limited("16")), 1, 0, []],
  ["an HTTP date an hour away: nothing else is requested", answers(() => limited(new Date(Date.now() + 3_600_000).toUTCString())), 1, 0, []],
  ["10 s fits the second backoff", answers(html503, () => limited("10"), () => html("Page")), 3, 1, [["resolve-and-preview", 5], ["resolve-and-preview", 10]]],
  ["11 s after one wait does not fit what is left", answers(html503, () => limited("11")), 2, 0, [["resolve-and-preview", 5]]],
  ["1 s on the last attempt, with the preview's waits spent", answers(html503, html503, () => limited("1")), 3, 0, [["resolve-and-preview", 5], ["resolve-and-preview", 10]]],
] as const)
  test(`preview Retry-After: ${label}`, async () => {
    const s = await realExtraction(site, PAGE);
    const id = await save(s, LIMITED_URL);
    await s.runQueued();
    expect(network!.requests).toHaveLength(previews);
    expect(fakes.calls.browser).toBe(contents);
    expect(waits(s)).toEqual(expected as unknown as [string, number][]);
    const v = await s.view(id);
    if (contents) expect(v).toMatchObject({ content: "ready", content_reason: null, processing: false, job: "done/Done" });
    else expect(v).toMatchObject({ preview_reason: "rate_limited", content: "failed", content_reason: "rate_limited", attention: true, processing: false, job: "failed/Needs attention" });
    expect(s.db.query("SELECT count(*) n FROM provider_leases").get()).toEqual({ n: 0 });
  });

test("a Retry-After that does not fit is logged with what the site asked for, for the preview and the content it skips", async () => {
  const s = await realExtraction(() => limited("3600"), PAGE);
  await save(s, LIMITED_URL);
  await s.runQueued();
  expect(logs.map((l) => [l.step, l.attempt, l.max_attempts, l.final, l.reason, l.retry_after_s])).toEqual([["preview", 1, 3, true, "rate_limited", 3600], ["content", 1, 2, true, "rate_limited", 3600]]);
});

test("a batch of links whose site asks for a minute each frees its Browser slots without waiting at all", async () => {
  const s = await realExtraction(() => limited("60"), PAGE);
  const ids: string[] = [];
  for (let i = 0; i < 11; i++) ids.push(await save(s, `${LIMITED_URL}${i}`));
  await s.runQueued();
  expect(network!.requests).toHaveLength(11);
  expect(fakes.calls.browser).toBe(0);
  expect(waits(s)).toEqual([]);
  for (const id of ids) expect(await s.view(id)).toMatchObject({ content_reason: "rate_limited", processing: false });
});

test("whatever the mix of failures: at most 25 s of waits and 3 + 2 requests per link, and never one before a Retry-After is over", async () => {
  const previews = [undefined, "4", "9", "15", "503"], contents = [undefined, "9", "11", "503"];
  const s = await realExtraction(() => html("unused"), undefined);
  let longest = 0, n = 0;
  for (const a of previews) for (const b of previews) for (const c of previews) for (const d of contents) {
    network!.restore();
    const seen: { at: number; until: number }[] = [];
    const note = (answer: string | undefined) => void seen.push({ at: Date.now(), until: Date.now() + (answer && answer !== "503" ? Number(answer) * 1000 : 0) });
    let asked = 0, reads = 0;
    network = mockNetwork(() => { const answer = [a, b, c][asked++]; note(answer); return answer === "503" ? html503() : limited(answer); });
    fakes.browser = () => { reads++; note(d); return rendered("", { status: d === "503" ? 503 : 429, headers: d && d !== "503" ? { "retry-after": d } : {} })(); };
    const from = s.waits.length;
    await s.runJob(s.db.query<{ id: string }, [string]>("SELECT id FROM jobs WHERE link_id=?").get(await save(s, `${LIMITED_URL}${n++}`))!.id);
    const mix = [a, b, c, d].join();
    const total = s.waits.slice(from).reduce((sum, w) => sum + w.ms, 0);
    longest = Math.max(longest, total);
    if (total > 25_000) throw new Error(`${mix} waited ${total} ms`);
    if (asked > 3 || reads > 2) throw new Error(`${mix} made ${asked} + ${reads} requests`);
    seen.forEach((request, i) => { if (i && request.at < seen[i - 1]!.until) throw new Error(`${mix} asked again too soon`); });
  }
  expect(n).toBe(500);
  expect(longest).toBe(25_000);
  expect(s.db.query("SELECT count(*) n FROM jobs WHERE status<>'failed'").get()).toEqual({ n: 0 });
}, 60_000);

test("an engine restart after the wait before content keeps the decision and asks nothing twice", async () => {
  const s = await realExtraction(() => limited("12"), PAGE);
  s.engine.restartDuring = "wait-retry-after";
  const id = await save(s, LIMITED_URL);
  await s.runQueued();
  expect(s.engine.restartDuring).toBeUndefined();
  expect(network!.requests).toHaveLength(1);
  expect(fakes.calls.browser).toBe(1);
  expect(waits(s)).toEqual([["wait-retry-after", 12]]);
  expect(await s.view(id)).toMatchObject({ status: "failed", preview_reason: "rate_limited", content: "ready", job: "done/Done" });
});

test("an engine restart after a retry wait keeps counting attempts, and a later Retry-After still stops the job", async () => {
  const s = await realExtraction(answers(() => limited("5"), () => limited("3600")), PAGE);
  s.engine.restartDuring = "resolve-and-preview";
  const id = await save(s, LIMITED_URL);
  await s.runQueued();
  expect(s.engine.restartDuring).toBeUndefined();
  expect(network!.requests).toHaveLength(2);
  expect(fakes.calls.browser).toBe(0);
  expect(waits(s)).toEqual([["resolve-and-preview", 5]]);
  expect(logs.map((l) => [l.step, l.attempt, l.final])).toEqual([["preview", 1, false], ["preview", 2, true], ["content", 1, true]]);
  expect(await s.view(id)).toMatchObject({ content_reason: "rate_limited", processing: false });
});

for (const [label, retryAfter] of [["short", "12"], ["long", "3600"]] as const)
  test(`a ${label} Retry-After from a link shortener does not hold back the site it leads to`, async () => {
    const s = await realExtraction((url) => (url.startsWith("https://short.example/") ? redirect("https://article.example/p") : html("Article")), rendered("# Article\n\nOne"));
    const id = await save(s, "https://short.example/a");
    await s.runQueued();
    network!.restore();
    network = mockNetwork(() => limited(retryAfter));
    const before = s.waits.length;
    fakes.browser = rendered("# Article\n\nTwo");
    await reextract(s, id);
    await s.runQueued();
    expect(fakes.calls.browser).toBe(2);
    expect(waits(s).slice(before)).toEqual([]);
    expect(await s.view(id)).toMatchObject({ content: "ready", content_reason: null, job: "done/Done" });
    expect(lastJob(s, id)).toMatchObject({ preview_reason: "rate_limited" });
  });

for (const [label, retryAfter, asked, wait] of [
  ["does not fit", "3600", 0, []],
  ["fits", "12", 1, [["wait-retry-after", 12]]],
  ["is missing", undefined, 1, [["resolve-and-preview", 5], ["resolve-and-preview", 10]]],
] as const)
  test(`content that is discovered (a social post) follows the preview's Retry-After too: one that ${label}`, async () => {
    const s = await realExtraction(() => limited(retryAfter), undefined);
    let discovered = 0;
    fakes.discover = () => { discovered++; throw new LinkFailure("empty"); };
    const id = await save(s, LIMITED_URL);
    await s.runQueued();
    expect(discovered).toBe(asked);
    expect(waits(s)).toEqual(wait as unknown as [string, number][]);
    expect(await s.view(id)).toMatchObject({ content: "failed", content_reason: asked ? "empty" : "rate_limited", processing: false });
  });

test("the resolved site's own Retry-After, reached again through a shortener, does hold content back", async () => {
  const s = await realExtraction((url) => (url.startsWith("https://short.example/") ? redirect("https://www.article.example/p") : html("Article")), PAGE);
  const id = await save(s, "https://short.example/a");
  await s.runQueued();
  network!.restore();
  network = mockNetwork((url) => (url.startsWith("https://short.example/") ? redirect("https://www.article.example/p") : limited("3600")));
  await reextract(s, id);
  await s.runQueued();
  expect(network.requests).toHaveLength(2);
  expect(fakes.calls.browser).toBe(1); // only the first extraction
  expect(lastJob(s, id)).toMatchObject({ status: "failed", reason: "rate_limited" });
});

test("a shortener sent straight to Google's notice holds back a link already resolved to Google", async () => {
  const s = await realExtraction((url) => (url.startsWith("https://maps.example/") ? redirect("https://www.google.com/maps/place/x") : html("Place")), PAGE);
  const id = await save(s, "https://maps.example/a");
  await s.runQueued();
  network!.restore();
  network = mockNetwork(() => redirect(SORRY, { "Retry-After": "3600" }));
  await reextract(s, id);
  await s.runQueued();
  expect(network.requests).toHaveLength(1);
  expect(fakes.calls.browser).toBe(1);
  expect(lastJob(s, id)).toMatchObject({ status: "failed", reason: "rate_limited" });
});

// The real social adapters, which don't all read the site the link points to.
async function socialExtraction(url: string, site: (url: string) => Response) {
  const s = await realExtraction(site, rendered("must not be read"));
  fakes.realAdapter = true;
  const id = await save(s, url);
  await s.runQueued();
  return { s, id, hosts: network!.requests.map((r) => new URL(r.url).hostname) };
}

test("an X post is read from X's public widget, so x.com's Retry-After does not hold it back", async () => {
  const { s, id, hosts } = await socialExtraction("https://x.com/someone/status/1234567890123456789", (url) => (url.startsWith("https://x.com/") ? limited("3600") : new Response(null, { status: 404 })));
  expect(hosts).toEqual(["x.com", "cdn.syndication.twimg.com", "publish.x.com"]);
  expect(waits(s)).toEqual([]);
  expect((await s.view(id)).content_reason).not.toBe("rate_limited");
});

test("a TikTok post asks tiktok.com once when its Retry-After does not fit", async () => {
  const { s, id, hosts } = await socialExtraction("https://www.tiktok.com/@someone/video/7234567890123456789", () => limited("3600"));
  expect(hosts).toEqual(["www.tiktok.com"]);
  expect(await s.view(id)).toMatchObject({ content: "failed", content_reason: "rate_limited", processing: false });
});

test("a YouTube video asks youtube.com once when oEmbed's Retry-After does not fit", async () => {
  const { s, id, hosts } = await socialExtraction("https://www.youtube.com/watch?v=QAthrottle1", () => limited("3600"));
  expect(hosts).toEqual(["www.youtube.com"]);
  expect(await s.view(id)).toMatchObject({ preview_reason: "rate_limited", content: "failed", content_reason: "rate_limited", processing: false });
});

test("an Instagram post limited with a Retry-After on its own request is not rendered right after", async () => {
  const { s, id, hosts } = await socialExtraction("https://www.instagram.com/p/Cfixture123/", () => (network!.requests.length === 1 ? html("Instagram") : limited("30")));
  expect(hosts).toEqual(["www.instagram.com", "www.instagram.com"]);
  expect(fakes.calls.browser).toBe(0);
  expect(waits(s)).toEqual([]);
  expect((await s.view(id)).content_reason).toBe("rate_limited");
});

test("an Instagram post limited without a Retry-After is still rendered as a fallback", async () => {
  const { hosts } = await socialExtraction("https://www.instagram.com/p/Cfixture123/", () => (network!.requests.length === 1 ? html("Instagram") : limited()));
  expect(hosts).toHaveLength(2);
  expect(fakes.calls.browser).toBe(1);
});

const pageLimit = (retryAfter: string) => rendered("", { status: 429, headers: { "retry-after": retryAfter } });
const readerLimit = (retryAfter: string) => () => new Response(JSON.stringify({ success: false, errors: [{ message: "Rate limit exceeded" }] }), { status: 429, headers: { "Retry-After": retryAfter } });
for (const [label, answer] of [["the page's", pageLimit], ["the page reader's own", readerLimit]] as const) {
  test(`Markdown 429 with ${label} Retry-After within the backoff: waits 10 s and recovers`, async () => {
    const s = await realExtraction(() => html("Page"), () => (fakes.calls.browser === 1 ? answer("10")() : PAGE()));
    const id = await save(s, LIMITED_URL);
    await s.runQueued();
    expect(fakes.calls.browser).toBe(2);
    expect(waits(s)).toEqual([["extract-content", 10]]);
    expect(logs.map((l) => [l.step, l.reason, l.http_status, l.retry_after_s])).toEqual([["content", "rate_limited", 429, 10]]);
    expect(await s.view(id)).toMatchObject({ status: "ready", content: "ready", content_reason: null, attention: false, job: "done/Done" });
  });
  test(`Markdown 429 with ${label} Retry-After over the backoff: rate_limited after one request`, async () => {
    const s = await realExtraction(() => html("Page"), answer("11"));
    const id = await save(s, LIMITED_URL);
    await s.runQueued();
    expect(fakes.calls.browser).toBe(1);
    expect(waits(s)).toEqual([]);
    // The preview worked, so its metadata is used as content while the failure stays recorded.
    expect(await s.view(id)).toMatchObject({ status: "ready", content: "partial", content_reason: "rate_limited", processing: false, job: "failed/Used the preview" });
  });
}

test("a rate limited re-extract keeps the saved content and only Activity records it", async () => {
  const s = await realExtraction(() => html("Results"), rendered("# Results\n\nBody"));
  const id = await save(s, SEARCH);
  await s.runQueued();
  network!.restore();
  network = mockNetwork(() => redirect(SORRY));
  fakes.browser = rendered(UNUSUAL_TRAFFIC, { status: 429, finalUrl: SORRY });
  await reextract(s, id);
  await s.runQueued();
  expect(await s.view(id)).toMatchObject({ status: "ready", content: "ready", content_reason: "rate_limited", attention: false });
  expect(lastJob(s, id)).toMatchObject({ status: "failed", reason: "rate_limited", preview_reason: "rate_limited" });
  expect([...s.r2.values()]).toEqual(["# Results\n\nBody"]);
});
