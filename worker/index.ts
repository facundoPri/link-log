import { createApp } from "./http/app";
import { cleanupBrowser } from "./browser";
import { forgetDeletedLinkTitles } from "./delete-links";
import { dispatch, recover } from "./jobs";
import { consumeJevJobs } from "./jev-queue";
import { isJevQueue } from "./job-routing";
import { LinkWorkflow } from "./workflow";
import { SlackImportWorkflow } from "./slack-import";
export { LinkWorkflow, SlackImportWorkflow };

const app = createApp();

export default {
  fetch: app.fetch,
  queue: (batch, env) => (isJevQueue(batch.queue) ? consumeJevJobs(batch, env) : dispatch(batch, env)),
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(recover(env));
    ctx.waitUntil(cleanupBrowser(env));
    ctx.waitUntil(forgetDeletedLinkTitles(env));
  },
} satisfies ExportedHandler<Env, { id: string }>;
