// FAC-642: which failed jobs become alerts. Ours and the provider's do, grouped; what a site or the user decided
// does not. Simulated batches run through the real Workflow, dispatch and Jev queue consumer.
import { afterEach, expect, test } from "bun:test";
import type { AlertFeed } from "../src/types";
import { LinkFailure } from "../worker/failures";
import { dispatch, fakes, resetClock, setup } from "./worker-harness";

afterEach(resetClock);
const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

type S = Awaited<ReturnType<typeof setup>>;
const start = async () => {
  const s = await setup();
  Object.assign(s.env, { ADMIN_EMAILS: "lifecycle@example.test" });
  return s;
};
const alerts = async (s: S) => ((await s.api("/admin/alerts")).data as AlertFeed).alerts;
const groups = async (s: S) => (await alerts(s)).map((a) => [a.subject, a.cause, a.count]);
/** Saves `n` links. Their extraction is queued, not run. */
const save = async (s: S, n: number, base = "https://private.example/secret-path") =>
  ((await s.api("/import", "POST", { urls: Array.from({ length: n }, (_, i) => `${base}-${i}?token=hunter2`) })).data.links as { id: string }[]).map((l) => l.id);

test("a batch that our page reader fails is one alert with every occurrence, and names nothing of the user", async () => {
  const s = await start();
  fakes.content = { error: new LinkFailure("service_unavailable", { technical: "HTTP 401 https://private.example token hunter2", retryable: false }) };
  await save(s, 20);
  await s.runQueued();
  const [alert, ...rest] = await alerts(s);
  expect(rest).toEqual([]);
  expect(alert).toMatchObject({ kind: "job", subject: "extract/web", cause: "service_unavailable", count: 20, status: "open" });
  expect(s.db.query("SELECT status FROM jobs WHERE id=?").get(alert!.jobId!)).toEqual({ status: "failed" });
  const stored = JSON.stringify([s.db.query("SELECT * FROM alerts").all(), alert]);
  for (const secret of ["private.example", "secret-path", "hunter2", "lifecycle@", s.userId, "Title of"]) expect(stored).not.toContain(secret);
});
