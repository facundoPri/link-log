// FAC-563: every dollar amount the server returns is the AI cost (service 'jev') only. Page rendering (Browser
// Rendering) and reading text in images (OCR) are never priced in dollars, whatever the Show costs setting says.
import { beforeEach, describe, expect, test } from "bun:test";
import { TestD1 } from "./support/d1";
import { client, makeEnv } from "./support/env";
import { testSession } from "./support/auth.test-instance";
import type { Batch, Job, UsageEvent, UsageTotals } from "../src/types";

let db: TestD1, env: Env, call: ReturnType<typeof client>;
let A: { userId: string; cookie: string };
let seeded = 0;

beforeEach(async () => {
  db = await TestD1.migrated();
  ({ env } = makeEnv(db));
  call = client(env);
  A = await testSession(env, "a@example.test");
});

/** One extract batch with one job, a rendering call, an OCR call, a free fetch and an AI call, all priced. */
function seedMixedRun() {
  const n = ++seeded, at = new Date().toISOString();
  const ids = { linkId: `l${n}`, batchId: `b${n}`, jobId: `j${n}` };
  db.sqlite.query("INSERT INTO links(id,user_id,original_url,url,domain,title,created_at) VALUES(?,?,?,?,'seed.example','t',?)").run(ids.linkId, A.userId, `https://seed.example/${n}`, `https://seed.example/${n}`, at);
  db.sqlite.query("INSERT INTO batches(id,user_id,kind,config,created_at) VALUES(?,?,'extract','{}',?)").run(ids.batchId, A.userId, at);
  db.sqlite.query("INSERT INTO jobs(id,batch_id,link_id,status,step,created_at) VALUES(?,?,?,'done','Done',?)").run(ids.jobId, ids.batchId, ids.linkId, at);
  const call_ = (service: string, provider: string, input: number | null, output: number | null, browserMs: number | null, usd: number | null) =>
    db.sqlite
      .query("INSERT INTO usage_events(id,user_id,batch_id,job_id,link_id,provider,service,operation,status,input_tokens,output_tokens,browser_ms,estimated_usd,rate_snapshot,created_at) VALUES(?,?,?,?,?,?,?,'op','done',?,?,?,?,'{}',?)")
      .run(crypto.randomUUID(), A.userId, ids.batchId, ids.jobId, ids.linkId, provider, service, input, output, browserMs, usd, at);
  call_("browser-markdown", "cloudflare", null, null, 36_000, 0.0009);
  call_("browser-content", "cloudflare", null, null, 3_600, 0.00009);
  call_("image-ocr", "cloudflare", 1200, 200, null, 0.00018);
  call_("image-fetch", "public-cdn", null, null, null, 0);
  call_("jev", "typesafe", 1_000_000, 40, null, 0.042);
  return ids;
}
const get = async <T>(path: string) => {
  const res = await call(path, { cookie: A.cookie });
  expect(res.status).toBe(200);
  return (await res.json()) as T;
};

describe("dollar amounts are AI cost only", () => {
  test("a batch's usd (in the library) sums its AI calls, and its OCR carries tokens but no dollars", async () => {
    const { batchId } = seedMixedRun();
    const batch = (await get<{ batches: Batch[] }>("/api/library")).batches.find((b) => b.id === batchId)!;
    expect(batch.usage!.usd).toBeCloseTo(0.042, 12);
    expect(batch.usage!.ocr).toEqual({ images: 1, input_tokens: 1200, output_tokens: 200, model: null });
    expect(batch.usage!.browser_ms).toBe(39_600); // what was done stays visible, without money
  });

  test("a batch with no AI call has no dollar amount, not zero", async () => {
    const { batchId, jobId } = seedMixedRun();
    db.sqlite.query("DELETE FROM usage_events WHERE service='jev'").run();
    const batch = (await get<{ batches: Batch[] }>("/api/library")).batches.find((b) => b.id === batchId)!;
    expect(batch.usage!.usd).toBeNull();
    const job = (await get<{ jobs: Job[] }>(`/api/batches/${batchId}`)).jobs.find((j) => j.id === jobId)!;
    expect(job.usage!.usd).toBeNull();
  });

  test("a job's usd (in Activity) sums its AI calls only", async () => {
    const { batchId, jobId } = seedMixedRun();
    const job = (await get<{ jobs: Job[] }>(`/api/batches/${batchId}`)).jobs.find((j) => j.id === jobId)!;
    expect(job.usage!.usd).toBeCloseTo(0.042, 12);
    expect(job.usage!.ocr).toEqual({ images: 1, input_tokens: 1200, output_tokens: 200, model: null });
  });

  test("Activity's totals sum the AI calls only, and every call is still counted", async () => {
    seedMixedRun();
    const { totals } = await get<{ totals: UsageTotals }>("/api/usage");
    expect(totals.usd).toBeCloseTo(0.042, 12);
    expect(totals).toMatchObject({ calls: 5, browser_ms: 39_600, input_tokens: 1_001_200, output_tokens: 240 });
  });

  test("the per-call list carries a dollar amount for AI calls only", async () => {
    seedMixedRun();
    const { events } = await get<{ events: UsageEvent[] }>("/api/usage");
    const amounts = Object.fromEntries(events.map((e) => [e.service, [e.estimated_usd, e.usd]]));
    expect(amounts).toEqual({
      "browser-markdown": [null, null],
      "browser-content": [null, null],
      "image-ocr": [null, null],
      "image-fetch": [null, null],
      jev: [0.042, 0.042],
    });
  });

  test("a call of a service nothing recognizes has no dollar amount, in the list and the totals", async () => {
    const { batchId, jobId, linkId } = seedMixedRun();
    db.sqlite.query("INSERT INTO usage_events(id,user_id,batch_id,job_id,link_id,provider,service,operation,status,estimated_usd,created_at) VALUES(?,?,?,?,?,'cloudflare','video-asr','op','done',0.5,?)")
      .run(crypto.randomUUID(), A.userId, batchId, jobId, linkId, new Date().toISOString());
    const { totals, events } = await get<{ totals: UsageTotals; events: UsageEvent[] }>("/api/usage");
    expect(totals.usd).toBeCloseTo(0.042, 12);
    expect(events.find((e) => e.service === "video-asr")).toMatchObject({ estimated_usd: null, usd: null });
  });
});

describe("unknown-cost calls are AI calls only", () => {
  /** A finished call with no estimate. */
  const unpriced = (service: string) => {
    const { batchId, jobId, linkId } = seedMixedRun();
    db.sqlite.query("DELETE FROM usage_events WHERE batch_id=?").run(batchId);
    db.sqlite.query("UPDATE batches SET kind='autotag' WHERE id=?").run(batchId); // an AI call belongs to an AI run
    db.sqlite.query("INSERT INTO usage_events(id,user_id,batch_id,job_id,link_id,provider,service,operation,status,estimated_usd,created_at) VALUES(?,?,?,?,?,'p',?,'op','failed',NULL,?)")
      .run(crypto.randomUUID(), A.userId, batchId, jobId, linkId, service, new Date().toISOString());
    return { batchId, jobId };
  };
  const counts = async (batchId: string, jobId: string) => ({
    batch: (await get<{ batches: Batch[] }>("/api/library")).batches.find((b) => b.id === batchId)!.usage!.unknown_cost_calls,
    job: (await get<{ jobs: Job[] }>(`/api/batches/${batchId}`)).jobs.find((j) => j.id === jobId)!.usage!.unknown_cost_calls,
    total: (await get<{ totals: UsageTotals }>("/api/usage")).totals.unknown_cost_calls,
    month: (await get<{ month: { total: { unknownCostCalls: number } } }>("/api/usage/summary")).month.total.unknownCostCalls,
  });

  test.each([["browser-markdown"], ["browser-content"], ["image-ocr"], ["video-asr"]])("an unpriced %s call does not count", async (service) => {
    const { batchId, jobId } = unpriced(service);
    expect(await counts(batchId, jobId)).toEqual({ batch: 0, job: 0, total: 0, month: 0 });
  });

  test("an unpriced AI call counts in Activity, the batch rows and the month", async () => {
    const { batchId, jobId } = unpriced("jev");
    expect(await counts(batchId, jobId)).toEqual({ batch: 1, job: 1, total: 1, month: 1 });
  });
});
