// Optional notices of new alerts, by email and Slack. Both are off until their variable is set, and neither can fail
// or delay beyond its timeout what reported the alert.
import type { Alert } from "../src/types";
import { alertCause, alertTitle } from "../src/alerts";
import { adminEmails } from "./admin";
import { readConfig } from "./config";
import { errorType } from "./http/context";
import { consume } from "./limits";

/** Per destination, so an alert that keeps closing and coming back can't flood anyone. */
const DAILY_NOTICES = { window: 86_400, max: 20 };
const SLACK_TIMEOUT_MS = 5_000;
/** One failed link says little: a job alert is told from this many failures on. A refused Jev account is told at once. */
const JOB_NOTICE_COUNT = 5;

type Destination = { name: "email" | "slack"; send(alert: Notice): Promise<void> };
type Notice = Pick<Alert, "id" | "kind" | "subject" | "cause" | "episode" | "count" | "openedAt">;

const lines = (alert: Notice, url: string) => [
  alertTitle(alert),
  alertCause(alert),
  `Times: ${alert.count}. Since: ${alert.openedAt}.${alert.episode > 1 ? " It had been resolved before." : ""}`,
  url,
];

async function destinations(env: Env): Promise<Destination[]> {
  const found: Destination[] = [];
  const panel = () => `${readConfig(env).baseURL}/admin/alerts`;
  const admins = env.ALERT_EMAIL !== "1" ? [] : await env.DB.prepare('SELECT email FROM user WHERE "emailVerified"=1 AND lower(email) IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(adminEmails(env))).all<{ email: string }>().then((r) => r.results, failed("email"));
  // With nobody to write to there is no destination yet, so an admin who verifies later still hears of what is open.
  if (admins.length)
    found.push({
      name: "email",
      async send(alert) {
        const text = lines(alert, panel());
        await env.EMAIL.send({
          to: admins.map((r) => r.email),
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
        name: "slack",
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

const failed = (destination: string) => (error: unknown) => {
  console.error(JSON.stringify({ event: "alert_notice_failed", destination, errorType: errorType(error) }));
  return [];
};

/** How long a run may take to send a notice before another run may send it. Also the wait after a failed send. */
const CLAIM_MS = 4 * 60_000;

/**
 * Tells each destination about the open alerts it has not heard of. A run takes an alert before sending it, so
 * simultaneous runs send it once. If the send fails or the run dies, a later one sends it when the claim runs out: a
 * destination that is down is not asked again by every fault, and no notice is lost. It never throws.
 */
export async function sendNotices(env: Env) {
  for (const { name, send } of await destinations(env)) {
    const [episode, claimed] = [`${name}_episode`, `${name}_claimed_at`];
    try {
      for (;;) {
        const now = Date.now();
        const alert = await env.DB.prepare(
          `UPDATE alerts SET ${claimed}=? WHERE id=(
             SELECT id FROM alerts WHERE status='open' AND ${episode}<episode AND ${claimed}<=? AND (kind<>'job' OR cause='account' OR count>=${JOB_NOTICE_COUNT}) ORDER BY seq LIMIT 1
           ) RETURNING id,kind,subject,cause,episode,count,opened_at openedAt`,
        ).bind(now, now - CLAIM_MS).first<Notice>();
        if (!alert) break;
        if (!(await consume(env.DB, `alert-notices:${name}`, DAILY_NOTICES))) throw new Error("Daily limit");
        await send(alert);
        // A send slower than its claim may find a newer episode told, or another run's claim: it leaves both alone.
        await env.DB.prepare(`UPDATE alerts SET ${episode}=max(${episode},?),${claimed}=CASE ${claimed} WHEN ? THEN 0 ELSE ${claimed} END WHERE id=?`)
          .bind(alert.episode, now, alert.id).run();
      }
    } catch (error) {
      failed(name)(error);
    }
  }
}
