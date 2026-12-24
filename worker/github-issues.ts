// The GitHub calls behind a public feedback issue (FAC-639, ADR 0007): create one, or find one whose answer was lost.
// Never log the token, or a report's text: only the outcome.

import type { IssueError } from "../src/feedback";

/** Where feedback issues go, or null when the server has no repository and token for them: then every report is private. */
export type GithubTarget = { repo: string; token: string };
export function githubTarget(env: Env): GithubTarget | null {
  const repo = env.FEEDBACK_GITHUB_REPO?.trim() ?? "", token = env.FEEDBACK_GITHUB_TOKEN?.trim();
  return token && /^[\w.-]+\/[\w.-]+$/.test(repo) ? { repo, token } : null;
}

const TIMEOUT_MS = 10_000;
const call = ({ repo, token }: GithubTarget, query: string, init: RequestInit = {}) =>
  fetch(`https://api.github.com/repos/${repo}/issues${query}`, {
    ...init,
    // A renamed repository redirects: the token goes only to the address it was configured for.
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${token}`, "user-agent": "linklog", "x-github-api-version": "2022-11-28" },
  });

/** Why GitHub refused. `access`: the token or the repository's name is wrong, or the token can't write issues. */
export type Refusal = Exclude<IssueError, "not_configured" | "limit">;
/** `unknown`: the answer never came or was a server error, so the issue may or may not exist. */
export type CreateOutcome = { state: "created"; number: number } | { state: "refused"; reason: Refusal } | { state: "unknown" };

const refusal = (res: Response): Refusal =>
  res.status === 429 || (res.status === 403 && (res.headers.has("retry-after") || res.headers.get("x-ratelimit-remaining") === "0"))
    ? "rate_limited"
    : res.status === 410 ? "issues_disabled" : res.status === 400 || res.status === 422 ? "rejected" : "access";

export async function createIssue(target: GithubTarget, issue: { title: string; body: string }): Promise<CreateOutcome> {
  try {
    const res = await call(target, "", { method: "POST", body: JSON.stringify(issue) });
    if (res.status >= 300 && res.status < 500) return { state: "refused", reason: refusal(res) };
    const { number } = (await res.json()) as { number?: unknown };
    return res.status === 201 && Number.isInteger(number) ? { state: "created", number: number as number } : { state: "unknown" };
  } catch {
    return { state: "unknown" };
  }
}

const PAGES = 5, PER_PAGE = 100;
/**
 * The number of the issue whose text carries `ref`, null when GitHub lists none since `since`, or "unreadable" when it
 * can't be told (GitHub failed, or there are more issues than this reads).
 */
export async function findIssue(target: GithubTarget, ref: string, since: string): Promise<number | null | "unreadable"> {
  // Five minutes of slack between the two clocks; GitHub takes the time without milliseconds.
  const from = new Date(Date.parse(since) - 300_000).toISOString().replace(/\.\d+Z$/, "Z");
  try {
    for (let page = 1; page <= PAGES; page++) {
      const res = await call(target, `?state=all&sort=created&direction=desc&per_page=${PER_PAGE}&page=${page}&since=${encodeURIComponent(from)}`);
      if (!res.ok) return "unreadable";
      const issues = (await res.json()) as { number: number; body: string | null }[];
      const found = issues.find((i) => i.body?.includes(ref));
      if (found) return found.number;
      if (issues.length < PER_PAGE) return null;
    }
  } catch {}
  return "unreadable";
}
