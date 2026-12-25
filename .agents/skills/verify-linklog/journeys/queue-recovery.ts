// queue-recovery (FAC-646, ADR 0012): jobs whose queue message is gone, on the real local D1, Queue, Workflow and cron.
// A recent one is sent again and finishes; one that has waited over a day ends as a failure the owner sees and can retry.
// `up` runs the cron every 30 seconds, so allow a minute per check. Writes synthetic rows to the instance's D1.
import type { Journey } from "../scripts/journey";
import { openActivity } from "../scripts/helpers";

const DAY_MS = 24 * 60 * 60_000;

export default (async ({ page, api, fixture, step, check, shot, note, d1 }) => {
  const saved = async (name: string) => {
    const url = fixture("article", name);
    await api.send("POST", "/links", { url });
    return check(`API: ${name} is ready with content`, async () => {
      const l = await api.link(url);
      return l && !l.processing && l.content_state === "ready" && l;
    }, { timeout: 60_000 });
  };
  /** A job left queued in D1 `ago` ms ago, with no message in any queue. */
  const lost = (link: { id: string }, kind: "autotag" | "extract", ago: number) => {
    const [batch, job, at] = [crypto.randomUUID(), crypto.randomUUID(), new Date(Date.now() - ago).toISOString()];
    const tags = kind === "autotag" ? d1("SELECT id,name,description,threshold,version FROM tags WHERE user_id=(SELECT user_id FROM links WHERE id=?)", link.id) : [];
    d1("INSERT INTO batches(id,user_id,kind,config,created_at) SELECT ?,user_id,?,?,? FROM links WHERE id=?", batch, kind, JSON.stringify(kind === "autotag" ? { tags } : {}), at, link.id);
    d1("INSERT INTO jobs(id,batch_id,link_id,status,created_at) VALUES(?,?,?,'queued',?)", job, batch, link.id, at);
    return { batch, job };
  };
  const stored = (job: string) => d1("SELECT status,step,error,reason FROM jobs WHERE id=?", job)[0]!;
  const calls = (batch: string) => d1("SELECT count(*) n FROM usage_events WHERE service='jev' AND batch_id=?", batch)[0]!.n;

  await step("Set up: three links with content and a tag, then three jobs whose messages are gone");
  await api.ensure("/tags", { name: "qa-recovery" });
  const [recentLink, oldLink, unread] = [await saved("recent"), await saved("old"), await saved("unread")];
  // Every finished job on these links is older than the lost ones, as it would be.
  d1("UPDATE jobs SET created_at=?1,completed_at=?1 WHERE link_id IN (?2,?3)", new Date(Date.now() - 2 * DAY_MS).toISOString(), oldLink.id, unread.id);
  d1("UPDATE links SET content_key=NULL,content_state='queued' WHERE id=?", unread.id);
  const recent = lost(recentLink, "autotag", 60_000);
  const old = lost(oldLink, "autotag", DAY_MS + 60 * 60_000);
  const extraction = lost(unread, "extract", DAY_MS + 60 * 60_000);

  await step("The cron recovers the recent one and gives up on the old ones");
  await check("D1: the recent auto-tag ran, with one Jev call", () => stored(recent.job).status === "done" && calls(recent.batch) === 1, { timeout: 90_000 });
  await check("D1: the old auto-tag failed, with no Jev call", () => stored(old.job).status === "failed" && calls(old.batch) === 0, { timeout: 90_000 });
  await check("D1: the old extraction failed", () => stored(extraction.job).status === "failed", { timeout: 90_000 });
  await note("jobs", { recent: stored(recent.job), old: stored(old.job), extraction: stored(extraction.job), alerts: d1("SELECT kind,subject,cause,count,status FROM alerts") });
  await check("API: the unread link is free, neutral and out of Needs attention", async () => {
    const l = await api.link(unread.url);
    return l && !l.processing && l.content_state === "missing" && l.attention_kind === null;
  });

  await step("The owner sees the failure in Activity, with its reason");
  await page.reload();
  const panel = await openActivity(page);
  // Only this journey leaves a run with this reason open, and it retries it at the end.
  const reason = "This could not start for 24 hours. Try again.";
  const run = panel.getByRole("region", { name: "Needs attention" }).locator("button[aria-expanded]").filter({ hasText: reason });
  await check("Needs attention has the run, with its reason", async () => (await run.count()) === 1 && /^Auto-tag/.test(await run.innerText()));
  await run.click();
  const retry = panel.getByRole("button", { name: "Retry 1 failed" });
  await check("The open run lists its link", () => panel.getByText(oldLink.title, { exact: true }).isVisible());
  await shot("01-given-up");

  await step("Retry it from Activity");
  await retry.click();
  await check("API: the failure is no longer open", async () => !(await api.get("/open-failures")).failures.some((f: { id: string }) => f.id === old.job), { timeout: 60_000 });
  const total = () => d1("SELECT count(*) n FROM usage_events WHERE service='jev' AND link_id=?", oldLink.id)[0]!.n;
  await check("D1: the retried link was sent to Jev once", () => total() === 1);
  await check("The run left Needs attention", async () => (await run.count()) === 0);
  await shot("02-retried");
}) satisfies Journey;
