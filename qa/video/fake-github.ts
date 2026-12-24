// A fake of api.github.com's Issues endpoints for the QA Worker (qa/video/worker-entry.ts) and the Worker tests: create an
// issue and list a repository's issues, the two calls Linklog makes (worker/github-issues.ts). Nothing reaches GitHub.
// A marker in an issue's title picks a failure, so a journey can cause one from the page:
//  - [qa:503] (any status) answers it every time; [qa:503-once] only the first time that title is sent;
//  - [qa:lost] creates the issue and then drops the connection, the first time: the caller can't tell it exists;
//  - [qa:dropped] drops the connection the first time without creating anything.

/** Configuration the QA Worker runs with (qa/video/wrangler.qa.jsonc) and the tests use. */
export const FAKE_GITHUB_ENV = {
  FEEDBACK_GITHUB_REPO: "qa-fake/linklog",
  FEEDBACK_GITHUB_TOKEN: "qa-fake-github-token",
};

export type FakeIssue = { number: number; title: string; body: string; html_url: string; updated_at: string };

export function createFakeGithub({ FEEDBACK_GITHUB_REPO: repo, FEEDBACK_GITHUB_TOKEN: token } = FAKE_GITHUB_ENV) {
  const issues: FakeIssue[] = [];
  const attempts = new Map<string, number>();
  const answer = (status: number, message: string, headers: Record<string, string> = {}) => Response.json({ message }, { status, headers });
  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (!request.headers.get("user-agent")) return answer(403, "Request forbidden by administrative rules.");
    if (request.headers.get("authorization") !== `Bearer ${token}`) return answer(401, "Bad credentials");
    if (url.pathname !== `/repos/${repo}/issues`) return answer(404, "Not Found");
    if (request.method === "GET") {
      const size = Number(url.searchParams.get("per_page") ?? 30), page = Number(url.searchParams.get("page") ?? 1);
      const since = Date.parse(url.searchParams.get("since") ?? "") || 0;
      return Response.json([...issues].reverse().filter((i) => Date.parse(i.updated_at) >= since).slice((page - 1) * size, page * size));
    }
    const { title, body } = (await request.json()) as { title: string; body: string };
    const attempt = (attempts.get(title) ?? 0) + 1;
    attempts.set(title, attempt);
    const [, marker = "", once] = /\[qa:(\d{3}|lost|dropped)(-once)?\]/.exec(title) ?? [];
    if (/^\d/.test(marker) && (!once || attempt === 1)) return answer(Number(marker), "QA failure", marker === "429" ? { "retry-after": "60" } : {});
    if (marker === "dropped" && attempt === 1) throw new TypeError("QA: connection dropped");
    const number = issues.length + 1;
    const issue = { number, title, body, html_url: `https://github.com/${repo}/issues/${number}`, updated_at: new Date().toISOString() };
    issues.push(issue);
    if (marker === "lost" && attempt === 1) throw new TypeError("QA: connection dropped");
    return Response.json(issue, { status: 201 });
  }
  return { issues, handle };
}
