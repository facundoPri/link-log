// FAC-178: the `detail` of an error's log line names the failure and never copies text someone wrote or a URL.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { errorDetail } from "../worker/error-detail";
import { LinkFailure, logFailure } from "../worker/failures";
import { JevFailure, judge } from "../worker/ai/jev";
import { logJevFailure } from "../worker/handlers/jev-step";
import { finishUsage } from "../worker/usage";
import { dropUnusedPreview, storePreview } from "../worker/preview-content";
import { deleteLinkContent, deleteLinks } from "../worker/delete-links";
import { stopWorkflow } from "../worker/jobs";
import { fillSlots, wakeJobs } from "../worker/slots";
import { resetClock, setup } from "./worker-harness";

// Synthetic values only: what an error could quote from a user.
const PRIVATE = ["ana.synthetic@example.test", "private.example.test", "token=s3cr3t-synthetic", "Synthetic Person", "+54 11 5555 0100", "My secret title"];
const QUOTED = `https://private.example.test/inbox?token=s3cr3t-synthetic for Synthetic Person <ana.synthetic@example.test>, +54 11 5555 0100, "My secret title"`;

let lines: Record<string, unknown>[] = [];
let spies: { mockRestore(): void }[] = [];
beforeEach(() => {
  lines = [];
  spies = (["log", "warn", "error"] as const).map((level) => spyOn(console, level).mockImplementation((line: unknown) => {
    try { lines.push(JSON.parse(String(line))); } catch { /* not a structured event */ }
  }));
});
afterEach(() => { for (const s of spies) s.mockRestore(); resetClock(); });

/** The one line with this event, checked for what must never be in it. */
function logged(event: string) {
  const found = lines.filter((l) => l.event === event);
  expect(found.length).toBeGreaterThan(0);
  const text = JSON.stringify(found);
  for (const value of PRIVATE) expect(text).not.toContain(value);
  for (const line of found) expect(String(line.detail).length).toBeLessThanOrEqual(200);
  return found.at(-1)!;
}
const failing = (message: string) => async () => { throw new Error(`${message} ${QUOTED}`); };

test("an error keeps its type and the known parts of its message, and nothing else", () => {
  expect(errorDetail(new Error(`D1_ERROR: UNIQUE constraint failed: ${QUOTED}: SQLITE_CONSTRAINT`))).toBe("Error: D1_ERROR; SQLITE_CONSTRAINT; UNIQUE constraint failed");
  expect(errorDetail(new TypeError("fetch failed"))).toBe("TypeError: fetch failed");
  expect(errorDetail("Browser Rendering HTTP 403 code 10000: Authentication error")).toBe("Browser Rendering HTTP 403 code 10000; Authentication error");
  expect(errorDetail("TimeoutError: The operation timed out")).toBe("TimeoutError: timed out");
  expect(errorDetail(new Error("put: We encountered an internal error. Please try again. (10001)"))).toBe("Error: internal error; (10001)");
  expect(errorDetail(new Error("instance.not_found"))).toBe("Error: instance.not_found");
});

test("a message with no known part is not copied", () => {
  expect(errorDetail(new Error(QUOTED))).toBe("Error: unrecognized");
  expect(errorDetail(QUOTED)).toBe("unrecognized");
  for (const value of [undefined, null, 42, { message: QUOTED }]) expect(errorDetail(value)).toBe("unrecognized");
});

test("a word inside an address is not read as the failure", () => {
  expect(errorDetail(new Error("Could not open https://private.example.test/timeout/D1_ERROR"))).toBe("Error: unrecognized");
});

test("an error's name can't carry text either", () => {
  expect(errorDetail(Object.assign(new Error("timeout"), { name: "Synthetic Person" }))).toBe("Error: timeout");
  expect(errorDetail("Synthetic: timeout")).toBe("timeout");
});

test("the length is bounded, whatever the message's", () => {
  const every = "D1_ERROR SQLITE_BUSY UNIQUE constraint failed no such table database is locked D1 DB is overloaded Network connection lost storage operation exceeded timeout internal error service unavailable too many requests fetch failed";
  expect(errorDetail(new Error(every.repeat(50))).length).toBeLessThanOrEqual(200);
  const started = performance.now();
  expect(errorDetail(new Error("a".repeat(5_000_000)))).toBe("Error: unrecognized");
  expect(performance.now() - started).toBeLessThan(500);
});

test("a preview that can't be stored or removed is logged without what the error quotes", async () => {
  const env = { CONTENT: { put: failing("put: internal error (10001)"), delete: failing("delete: internal error (10001)") }, DB: { prepare: () => ({ bind: () => ({ first: async () => null }) }) } } as unknown as Env;
  const link = { user_id: "u", status: "ready", title: "My secret title", description: null, content_key: null } as unknown as Parameters<typeof storePreview>[2];
  expect(await storePreview(env, "key", link, { link_id: "l", job_id: "j" }, 2)).toBe(false);
  expect(logged("preview_fallback_store_failed")).toEqual({ event: "preview_fallback_store_failed", link_id: "l", job_id: "j", attempt: 2, final: true, detail: "Error: internal error; (10001)" });
  await dropUnusedPreview(env, "l", "key");
  expect(logged("preview_fallback_cleanup_failed")).toMatchObject({ link_id: "l", detail: "Error: internal error; (10001)" });
});

test("a job that can't be stopped, alone or while its link is deleted, is logged the same way", async () => {
  const env = { PROCESS_LINK: { get: async () => ({ terminate: failing("instance.in_finite_state"), status: async () => ({ status: "running" }) }) } } as unknown as Env;
  await expect(stopWorkflow(env, "job")).rejects.toThrow("Could not stop this job");
  expect(logged("job_terminate_failed")).toEqual({ event: "job_terminate_failed", job_id: "job", instance: "running", detail: "Error: instance.in_finite_state" });

  const s = await setup();
  const id = (await s.api("/links", "POST", { url: "https://detail.example/stop" })).data.id as string;
  s.db.query("UPDATE jobs SET status='running' WHERE link_id=?").run(id);
  (s.env as unknown as { PROCESS_LINK: unknown }).PROCESS_LINK = env.PROCESS_LINK;
  expect((await deleteLinks(s.env, s.userId, [id])).deleted).toEqual([id]);
  expect(logged("link_delete_stop_failed").detail).toBe("Error: Could not stop this job");
});

test("content that can't be cleaned up is logged the same way", async () => {
  await deleteLinkContent({ CONTENT: { list: failing("list: internal error (10001)") } } as unknown as Env, "user", ["link"]);
  expect(lines.filter((l) => l.event === "link_content_cleanup_failed")).toHaveLength(2);
  expect(logged("link_content_cleanup_failed").detail).toBe("Error: internal error; (10001)");
});

test("a usage row that can't be finished is logged the same way", async () => {
  await finishUsage({ DB: { prepare: () => ({ bind: () => ({ run: failing("D1_ERROR: SQLITE_BUSY") }) }) } } as unknown as Env, "usage", Date.now(), "fixture", {}, null);
  expect(logged("usage_finalize_failed").detail).toBe("Error: D1_ERROR; SQLITE_BUSY");
});

test("a provider's answer, which can quote the page or the tab it was sent, stays out of the link and Jev lines", () => {
  const at = { link_id: "l", job_id: "j", step: "content", adapter: "web", url: "https://site.example/x", attempt: 1, max_attempts: 2, final: false };
  logFailure(new LinkFailure("site_error", { http_status: 502, technical: `Browser Rendering HTTP 502 code 6002: ${QUOTED}` }), at);
  expect(logged("link_step_failed")).toMatchObject({ reason: "site_error", http_status: 502, domain: "site.example", detail: "Browser Rendering HTTP 502 code 6002" });
  logFailure(new LinkFailure("empty"), at);
  expect(logged("link_step_failed").detail).toBeNull();

  const failure = new JevFailure("sent", "provider_error", undefined, { http_status: 500, technical: `TypeSafe HTTP 500: ${QUOTED}` });
  logJevFailure({ env: {} as Env, failure, job: { id: "j", batch_id: "b", link_id: "l", kind: "lens" }, attempt: 1, maxAttempts: 2, final: true });
  expect(logged("jev_step_failed")).toMatchObject({ reason: "provider_error", http_status: 500, detail: "TypeSafe HTTP 500" });
});

test("a Jev outcome that can't be saved is logged the same way", async () => {
  const s = await setup();
  Object.assign(s.env as object, { JEV_PROVIDER: "fixture", ALLOW_FIXTURE_JEV: "1" });
  const id = (await s.api("/links", "POST", { url: "https://detail.example/outcome" })).data.id as string;
  const job = s.db.query("SELECT id,batch_id,link_id FROM jobs WHERE link_id=?").get(id) as { id: string; batch_id: string; link_id: string };
  s.db.query("UPDATE jobs SET status='running' WHERE id=?").run(job.id);
  const prepare = s.env.DB.prepare;
  (s.env.DB as unknown as { prepare: unknown }).prepare = (sql: string) =>
    sql.startsWith("UPDATE jobs SET jev_outcome=") ? { bind: () => ({ run: failing("D1_ERROR: SQLITE_BUSY") }) } : prepare(sql);
  await judge(s.env, { title: "t", content: "c" }, { q: { type: "noul", criteria: "Is it synthetic?" } } as unknown as Parameters<typeof judge>[2], job);
  expect(logged("jev_outcome_unsaved")).toMatchObject({ job_id: job.id, detail: "Error: D1_ERROR; SQLITE_BUSY" });
});

test("every fixed `technical` the Worker writes is recognized", async () => {
  const missing: string[] = [];
  let scanned = 0;
  for await (const file of new Bun.Glob("worker/**/*.ts").scan("."))
    for (const [, sentence] of (await Bun.file(file).text()).matchAll(/technical: "([^"]+)"/g)) {
      scanned++;
      if (errorDetail(sentence) !== sentence) missing.push(`${file}: ${sentence}`);
    }
  expect(scanned).toBeGreaterThan(10);
  expect(missing).toEqual([]);
});

test("a Browser slot whose job could not be woken, or that could not be handed over, says why", async () => {
  const s = await setup();
  await wakeJobs({ ...s.env, PROCESS_LINK: { get: failing("instance.not_found") } } as never, ["job-1"]);
  expect(logged("slot_wake_failed")).toMatchObject({ job_id: "job-1", detail: "Error: instance.not_found" });
  await fillSlots({ ...s.env, DB: { ...s.env.DB, batch: failing("D1_ERROR: database is locked") } } as never);
  expect(logged("slot_fill_deferred").detail).toBe("Error: D1_ERROR; database is locked");
});
