// Optional notices of new alerts, by email and Slack. Both are off until their variable is set, and neither can fail
// or delay beyond its timeout what reported the alert.
import type { Alert } from "../src/types";
import { alertCause, alertTitle } from "../src/alerts";
import { adminEmails } from "./admin";
import { readConfig } from "./config";
import { consume } from "./limits";

/** Per destination, so an alert that keeps closing and coming back can't flood anyone. */
const DAILY_NOTICES = { window: 86_400, max: 20 };
const SLACK_TIMEOUT_MS = 5_000;
/** One failed link says little: a job alert is told from this many failures on. A refused Jev account is told at once. */
const JOB_NOTICE_COUNT = 5;

type Destination = { column: "email_episode" | "slack_episode"; send(alert: Notice): Promise<void> };
type Notice = Pick<Alert, "id" | "kind" | "subject" | "cause" | "episode" | "count" | "openedAt">;

const lines = (alert: Notice, url: string) => [
  alertTitle(alert),
  alertCause(alert),
  `Times: ${alert.count}. Since: ${alert.openedAt}.${alert.episode > 1 ? " It had been resolved before." : ""}`,
  url,
];

function destinations(env: Env): Destination[] {
  const found: Destination[] = [];
  const panel = () => `${readConfig(env).baseURL}/admin/alerts`;
  if (env.ALERT_EMAIL === "1")
    found.push({
      column: "email_episode",
      async send(alert) {
        const { results } = await env.DB.prepare('SELECT email FROM user WHERE "emailVerified"=1 AND lower(email) IN (SELECT value FROM json_each(?))')
          .bind(JSON.stringify(adminEmails(env))).all<{ email: string }>();
        if (!results.length) return;
        const text = lines(alert, panel());
        await env.EMAIL.send({
          to: results.map((r) => r.email),
          from: readConfig(env).emailFrom,
          subject: `Linklog alert: ${text[0]}`,
          text: `${text.join("\n\n")}\n`,
          // Every line is made of labels (see worker/alerts.ts) and our own address, so there is no markup to escape.
          html: `<!doctype html><html><body style="font-family:system-ui,sans-serif;line-height:1.5;color:#111">${text.map((line) => `<p>${line}</p>`).join("")}</body></html>`,
        });
      },
    });
  const hook = env.ALERT_SLACK_WEBHOOK_URL;
  if (hook) {
    if (hook.startsWith("https://hooks.slack.com/"))
      found.push({
        column: "slack_episode",
        async send(alert) {
          const res = await fetch(hook, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text: lines(alert, panel()).join("\n") }),
            signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
          });
          await res.body?.cancel();
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
        },
      });
    else console.error(JSON.stringify({ event: "alert_notice_failed", destination: "slack", reason: "not_a_slack_webhook" }));
  }
  return found;
}

/**
 * Tells each destination about the open alerts it has not heard of. An episode is claimed before it is sent, so
 * simultaneous runs send it once. A send that failed is left for the cron (`retry`), and only for it: a destination
 * that is down must not slow every failing request. It never throws.
 */
export async function sendNotices(env: Env, { retry = false } = {}) {
  for (const { column, send } of destinations(env)) {
    let claimed: Notice | null = null;
    try {
      const claim = env.DB.prepare(
        `UPDATE alerts SET ${column}=episode WHERE id=(
           SELECT id FROM alerts WHERE status='open' AND ${retry ? `coalesce(${column},0)` : column}<episode AND (kind<>'job' OR cause='account' OR count>=${JOB_NOTICE_COUNT}) ORDER BY seq LIMIT 1
         ) RETURNING id,kind,subject,cause,episode,count,opened_at openedAt`,
      );
      while ((claimed = await claim.first<Notice>())) {
        if (!(await consume(env.DB, `alert-notices:${column}`, DAILY_NOTICES))) throw new Error("Daily limit");
        await send(claimed);
      }
    } catch (error) {
      console.error(JSON.stringify({ event: "alert_notice_failed", destination: column.split("_")[0], reason: error instanceof Error ? error.name : "unknown" }));
      if (claimed) await env.DB.prepare(`UPDATE alerts SET ${column}=NULL WHERE id=? AND ${column}=?`).bind(claimed.id, claimed.episode).run().catch(() => {});
    }
  }
}
