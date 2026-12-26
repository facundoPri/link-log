import { isLocalEnv, isLoopbackHost, type AppEnv } from "../config";

/**
 * The operations web (docs/operations-web.md): the private page where the people who run this server read feedback, costs
 * and alerts. `issuer` and `audience` are what Cloudflare Access signs its tokens with, and `operators` whom this server
 * lets in, whatever Access's own policy says.
 */
export type OpsConfig = { origin: string; issuer: string; audience: string; operators: string[] };

/** A bare origin over HTTPS, or a loopback one on a local or test server. Null for anything else. */
function originOf(value: string | undefined, local: boolean) {
  try {
    const url = new URL(value?.trim() ?? "");
    if (url.href !== `${url.origin}/`) return null;
    return url.protocol === "https:" ? url : local && isLoopbackHost(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

const emailsOf = (list: string | undefined) => (list ?? "").split(",").map((email) => email.trim().toLowerCase()).filter(Boolean);

const ADDRESS = /^[^\s@,;"'<>]+@[^\s@,;"'<>]+$/;

let warned = "";
/**
 * The operations web's configuration, or null unless all of it is there and valid: then nobody operates this server from
 * the web, and everything that would need somebody to (taking feedback, emailing alerts) is off. Half a configuration is
 * a mistake, and so is a server set to be run by somebody (ADMIN_EMAILS is how it was before) when nobody can: it is
 * logged by name, once.
 */
export function opsConfig(env: Env): OpsConfig | null {
  const local = isLocalEnv(String(env.APP_ENV ?? "") as AppEnv);
  const app = originOf(env.BETTER_AUTH_URL, local), url = originOf(env.OPS_URL, local), issuer = originOf(env.OPS_ACCESS_TEAM_DOMAIN, local);
  const audience = env.OPS_ACCESS_AUD?.trim() ?? "", operators = emailsOf(env.OPERATOR_EMAILS);
  const valid = {
    // On an address of its own, or it would not be separate from the app.
    OPS_URL: !!url && !!app && url.host !== app.host,
    // Only Access signs for operators: no value here may point the check at another issuer's keys.
    OPS_ACCESS_TEAM_DOMAIN: !!issuer && (issuer.hostname.endsWith(".cloudflareaccess.com") || (local && isLoopbackHost(issuer.hostname))),
    OPS_ACCESS_AUD: /^\w+$/.test(audience),
    OPERATOR_EMAILS: operators.length > 0 && operators.every((email) => ADDRESS.test(email)),
  };
  const wrong = Object.entries(valid).filter(([, ok]) => !ok).map(([name]) => name).join(", ");
  if (!wrong) return { origin: url!.origin, issuer: issuer!.origin, audience, operators };
  const wanted = env.OPS_URL || env.OPS_ACCESS_TEAM_DOMAIN || env.OPS_ACCESS_AUD || env.OPERATOR_EMAILS || env.ADMIN_EMAILS || env.FEEDBACK_INBOX === "1" || env.ALERT_EMAIL === "1";
  if (warned !== (wanted ? wrong : "")) {
    warned = wanted ? wrong : "";
    if (wanted) console.error(JSON.stringify({ event: "ops_config_error", missing_or_invalid: wrong }));
  }
  return null;
}

/**
 * Whether people can send feedback: there is an operations web where it is read, and whoever set it up said its inbox is
 * in use, after opening it. A report nobody can read would be worse than no form.
 */
export const takesFeedback = (env: Env) => opsConfig(env) !== null && env.FEEDBACK_INBOX === "1";
