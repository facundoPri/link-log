import { watchAlerts, reportError } from "./alerts";
import { createApp } from "./http/app";
import { cleanupBrowser } from "./browser";
import { finishAccountDeletions } from "./delete-account";
import { forgetDeletedLinkTitles } from "./delete-links";
import { dispatch, recover } from "./jobs";
import { consumeJevJobs } from "./jev-queue";
import { isJevQueue } from "./job-routing";
import { finishCancellations, watchCheckouts } from "./payments";
import { Operations } from "./ops/app";
import { indexContents } from "./search-index";
import { tidySlots } from "./slots";
import { LinkWorkflow } from "./workflow";
import { SlackImportWorkflow } from "./slack-import";
export { LinkWorkflow, Operations, SlackImportWorkflow };

const app = createApp();

export default {
  fetch: app.fetch,
  queue: (batch, env) => (isJevQueue(batch.queue) ? consumeJevJobs(batch, env) : dispatch(batch, env)),
  async scheduled(_event, env, ctx) {
    const tasks = { recover, tidySlots, cleanupBrowser, forgetDeletedLinkTitles, finishAccountDeletions, finishCancellations, watchCheckouts, indexContents, watchAlerts };
    for (const [name, task] of Object.entries(tasks))
      ctx.waitUntil(task(env).catch(async (error: unknown) => {
        await reportError(env, { kind: "background", subject: `cron/${name}`, error });
        throw error; // Workers Issues still sees the failed run.
      }));
  },
} satisfies ExportedHandler<Env, { id: string }>;
