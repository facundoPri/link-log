// FAC-638: provider tokens, browser time, prices and costs are for operators only, on their own web. Real metered runs (an extraction, an
// auto-tag, a lens, a browser evaluation), then every private read and the replies of the writes that carry batches: none
// may hold those fields, whatever the server's settings for the operations web.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createApp } from "../worker/http/app";
import { lensFingerprint } from "@linklog/browser-protocol";
import { FAKE_CREEM_ENV } from "../qa/video/fake-creem";
import { OPS_VARS } from "./support/ops";
import { fakes, resetClock, setup } from "./worker-harness";

const FORBIDDEN = /token|usd|cost|price|rate_snapshot|browser_?ms|^usage$|^provider_|duration|^jev_/i;
/** Paths of the fields whose name is about provider use or cost, at any depth and inside JSON kept as text. */
function costFields(value: unknown, path = "$"): string[] {
  if (typeof value === "string" && /^[[{]/.test(value)) {
    try { return costFields(JSON.parse(value), `${path}(json)`); } catch { return []; }
  }
  if (Array.isArray(value)) return value.flatMap((v, i) => costFields(v, `${path}[${i}]`));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) => [...(FORBIDDEN.test(k) ? [`${path}.${k}`] : []), ...costFields(v, `${path}.${k}`)]);
}

let quiet: ReturnType<typeof spyOn>[];
beforeEach(() => void (quiet = (["log", "error"] as const).map((m) => spyOn(console, m).mockImplementation(() => {}))));
afterEach(() => { for (const s of quiet) s.mockRestore(); resetClock(); });

const ARTICLE = `# Transit plan approved\n\n${"The city council approved the new transit plan after a long public hearing. ".repeat(40)}`;
const EMAIL = "lifecycle@example.test"; // the harness's account

/** An account whose extraction, auto-tag, lens and browser evaluation were all metered. */
async function metered() {
  const s = await setup();
  Object.assign(s.env as object, { JEV_PROVIDER: "fixture", ALLOW_FIXTURE_JEV: "1", ...FAKE_CREEM_ENV });
  const runAll = async () => { while (s.sent.length || s.jevSent.length) await s.runQueued(); };
  fakes.browser = () => new Response(JSON.stringify({ success: true, result: ARTICLE }), { headers: { "content-type": "application/json", "x-browser-ms-used": "36000" } });
  const link = (await s.api("/links", "POST", { url: "https://93.184.216.34/page" })).data.id as string;
  await runAll();
  const lens = (await s.api("/lenses", "POST", { name: "Useful", type: "noul", question: "Is it useful?", threshold: 0.8 })).data.lenses[0].id as string;
  await s.api("/tags", "POST", { name: "news", description: "News articles" });
  const autotag = await s.api("/batches", "POST", { kind: "autotag", ids: [link] });
  const applied = await s.api("/batches", "POST", { kind: "lens", ids: [link], lensId: lens });
  await runAll();
  const stored = s.db.query("SELECT sum(input_tokens) tokens,sum(browser_ms) ms FROM usage_events").get() as { tokens: number; ms: number };
  expect(stored.tokens).toBeGreaterThan(0);
  expect(stored.ms).toBe(36_000);
  return { s, link, lens, batch: autotag.data.batchId as string, replies: [autotag.data, applied.data] };
}

test("no private read answers with tokens, browser time, prices or costs, and neither does an operator's own account", async () => {
  const { s, link, lens, batch } = await metered();
  const samples: Record<string, string> = {
    "/library": "/library",
    "/counts": "/counts",
    "/links": "/links",
    "/links/ids": "/links/ids",
    "/lenses/:id/verdicts": `/lenses/${lens}/verdicts`,
    "/domains": "/domains",
    "/links/:id/details": `/links/${link}/details`,
    "/links/:id/versions": `/links/${link}/versions`,
    "/links/:id/content": `/links/${link}/content?version=1`,
    "/batches": `/batches?active&ids=${batch}`,
    "/batches/:id": `/batches/${batch}`,
    "/open-failures": "/open-failures",
    "/browser/catalog": "/browser/catalog",
    "/usage/summary": "/usage/summary",
    "/settings": "/settings",
    "/payments/subscription": "/payments/subscription",
    "/sign-in-methods": "/sign-in-methods",
  };
  // Feedback (404 without an inbox) answers only a repository's name; the others read YouTube, Slack or a browser request, never metered calls.
  const elsewhere = ["/feedback", "/browser/youtube/:videoId/transcript", "/browser/evaluations/:requestId{[A-Za-z0-9_-]{1,80}}"];
  const reads = createApp().routes
    .filter((r) => r.method === "GET" && r.path.startsWith("/api/") && !/^\/api\/(auth|slack)\//.test(r.path))
    .map((r) => r.path.slice("/api".length));
  // A new read has to be listed here, so its answer is checked too.
  expect([...new Set(reads)].sort()).toEqual([...Object.keys(samples), ...elsewhere].sort());

  for (const path of Object.values(samples)) {
    for (const name of Object.keys(OPS_VARS)) delete (s.env as unknown as Record<string, unknown>)[name];
    const user = await s.api(path);
    expect([path, user.status]).toEqual([path, 200]);
    // What a plan would cost its user is theirs to read (FAC-176). It says nothing of what Linklog spends.
    expect([path, costFields(user.data).filter((field) => !/^\$\.payments\.plans\[\d\]\.price$/.test(field))]).toEqual([path, []]);
    Object.assign(s.env as object, OPS_VARS, { OPERATOR_EMAILS: EMAIL });
    expect((await s.api(path)).data).toEqual(user.data);
  }
});

test("the writes that answer with batches carry none either, whole or as a patch", async () => {
  const { s, link, lens, replies } = await metered();
  Object.assign(s.env as object, OPS_VARS, { OPERATOR_EMAILS: EMAIL });
  for (const headers of [{}, { "x-linklog-patch": "1" }] as Record<string, string>[]) {
    const run = await s.api("/batches", "POST", { kind: "lens", ids: [link], lensId: lens }, headers);
    expect(run.status).toBe(200);
    expect(run.data.batches.length).toBeGreaterThan(0);
    replies.push(run.data);
  }
  for (const reply of replies) expect(costFields(reply)).toEqual([]);
});

describe("a browser evaluation", () => {
  /** A lens evaluated on one open tab, as the extension asks for it. */
  async function evaluated() {
    const { s } = await metered();
    s.db.query("INSERT INTO lenses(id,user_id,name,type,question,options,created_at,scope) VALUES('bl',?,'Relevant','noul','Relevant?','{}','t','browser')").run(s.userId);
    const { libraryId } = (await s.api("/browser/catalog")).data;
    const lens = { type: "noul", question: "Relevant?", options: [], levels: [], criteria: { yes: "", no: "" } };
    const capture = { source: "dom", capturedAt: new Date().toISOString(), completeness: "complete", reasons: [], facts: [], description: "", siteName: "", markdown: "# Tab" };
    const started = await s.api("/browser/evaluations", "POST", {
      requestId: "costs", libraryId, sessionId: "s", kind: "lens", lens: { id: "bl", fingerprint: lensFingerprint(lens as never) },
      targets: [{ targetKey: "t", url: "https://x.dev/t", title: "Tab", capture }],
    });
    expect(started.status).toBeLessThan(300);
    while (s.jevSent.length) await s.runQueued();
    return { s, started, read: async () => (await s.api("/browser/evaluations/costs")).data };
  }

  test("answers with its verdict and no cost", async () => {
    const { started, read } = await evaluated();
    const result = await read();
    expect(result.targets[0].state).toBe("done");
    expect([started.data, result].flatMap((reply) => costFields(reply))).toEqual([]);
  });

  test("a failure stored before costs were private loses what it said about billing", async () => {
    const { s, started, read } = await evaluated();
    s.db.query("UPDATE jobs SET status='failed',error='Jev did not answer in time (may have been billed).' WHERE batch_id=?").run(started.data.batchId);
    s.db.query("UPDATE browser_targets SET answer=NULL WHERE request_id='costs'").run();
    expect((await read()).targets[0].error).toBe("Jev did not answer in time.");
  });
});

test.each([
  ["Jev did not answer in time (may have been billed).", "Jev did not answer in time."],
  ["Failed before calling Jev (no cost): saved data was briefly unavailable.", "Failed before calling Jev: saved data was briefly unavailable."],
  ["Jev refused the request: check the API key or the account balance. It may have been billed.", "Jev refused the request: check the API key or the account balance."],
  ["Cancelled: link deleted. Jev was already called (may have been billed).", "Cancelled: link deleted. Jev was already called."],
  ["Content missing", "Content missing"],
])("Activity: %j, stored by an earlier version, reads %j", async (stored, shown) => {
  const { s, batch } = await metered();
  s.db.query("UPDATE jobs SET status='failed',error=? WHERE batch_id=?").run(stored, batch);
  expect((await s.api(`/batches/${batch}`)).data.jobs[0].error).toBe(shown);
});
