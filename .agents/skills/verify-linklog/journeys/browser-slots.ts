// browser-slots (FAC-167, ADR 0015): links past the two Browser slots wait in line, and a slot that frees goes to the
// next one at once, whether its page finished or was cancelled. Accounts take turns: one link that Demo B saves does
// not wait for all of Demo A's. Runs on the local Workflows engine with the pool fixture, whose
// pages take 12 s. Launch with plain `V up` (two slots).
import type { Journey } from "../scripts/journey";
import { openActivity, openRun } from "../scripts/helpers";

type Job = { id: string; link_id: string; status: string; step: string };
const reading = (j: Job) => j.status === "running" && ["Fetching preview", "Extracting content"].includes(j.step);
const inLine = (j: Job) => j.status === "running" && j.step === "Waiting for Browser slot";

export default (async ({ page, api, apiAs, fixture, step, check, shot, note }) => {
  const urls = Array.from({ length: 7 }, (_, i) => fixture("pool", `${i + 1}`));

  await step("Save seven slow links at once: two are read, five wait in line");
  const { batches } = await api.send("POST", "/import", { urls });
  const batchId: string = batches[0].id;
  const jobs = async () => (await api.get(`/batches/${batchId}`)).jobs as Job[];
  const line = await check("API: two jobs read and five wait for a slot", async () => {
    const all = await jobs();
    return all.filter(reading).length === 2 && all.filter(inLine).length === 5 && all;
  });

  await step("Demo B saves one link while Demo A's are in line");
  const other = apiAs(1), savedAt = Date.now();
  const { batches: [otherBatch] } = await other.send("POST", "/import", { urls: [fixture("pool", "b")] });
  const otherJob = async () => (await other.get(`/batches/${otherBatch.id}`)).jobs[0] as Job;

  // Every change of who is reading, seen every 100 ms: how long a slot stays empty while others wait.
  const t0 = Date.now(), seen: { ms: number; reading: number; waiting: number; done: number }[] = [];
  let watching = true;
  const watch = (async () => {
    while (watching) {
      const all = await jobs(), now = { reading: all.filter(reading).length, waiting: all.filter(inLine).length, done: all.filter((j) => j.status === "done").length };
      const last = seen.at(-1);
      if (!last || last.reading !== now.reading || last.waiting !== now.waiting || last.done !== now.done) seen.push({ ms: Date.now() - t0, ...now });
      await new Promise((r) => setTimeout(r, 100));
    }
  })();
  watch.catch(() => {}); // awaited below, which reports it

  try {
    await step("Activity shows which ones wait");
    const panel = await openActivity(page);
    await openRun(page, /^Extract context/);
    await check("Panel: waiting jobs say so", async () => (await panel.getByText("Waiting to extract content").count()) > 0);
    await shot("01-waiting-in-line");

    await step("Cancel a link being read: the next in line starts right away");
    const victim = line.find(reading)!, waiting = new Set(line.filter(inLine).map((j) => j.id));
    await api.send("DELETE", `/jobs/${victim.id}`);
    const cancelledAt = Date.now();
    await check("API: another link is being read in its place", async () => (await jobs()).some((j) => waiting.has(j.id) && reading(j)), { timeout: 5_000 });
    await note("02-after-cancel", { startedAfterMs: Date.now() - cancelledAt });

    await step("Demo B's link gets the next turn, ahead of links Demo A saved before");
    await check("API: Demo B's link is being read", async () => { const j = await otherJob(); return reading(j) || j.status === "done"; }, { timeout: 40_000 });
    const behind = (await jobs()).filter(inLine).length;
    await note("02b-other-account", { startedAfterMs: Date.now() - savedAt, linksOfDemoAStillInLine: behind });
    await check("API: links of Demo A are still in line", () => behind > 0);

    await step("Cancel one that waits: it never starts, and the rest finish on their own");
    const skipped = (await jobs()).filter(inLine).at(-1)!;
    await api.send("DELETE", `/jobs/${skipped.id}`);
    await check("API: five done, two cancelled", async () => {
      const all = await jobs();
      return all.filter((j) => j.status === "done").length === 5 && all.filter((j) => j.step === "Cancelled").length === 2;
    }, { timeout: 90_000 });
  } finally {
    watching = false;
  }
  await watch;
  await note("03-timeline", seen);
  await check("Never more than two at once", () => seen.every((s) => s.reading <= 2));
  await shot("04-finished");
}) satisfies Journey;
