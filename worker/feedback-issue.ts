// Publishing a report as a GitHub issue (FAC-639, ADR 0007). The report is already stored: whatever happens here, it stays
// in the private inbox with the outcome.
import { inertText, issueFooter, type FeedbackKind, type IssueError, type IssueState, type PublicText, type SentIssue } from "../src/feedback";
import { readReport } from "./feedback";
import { HttpError, notFound } from "./http/context";
import { LIMITS, charge } from "./limits";
import { createIssue, findIssue, githubTarget, type GithubTarget } from "./github-issues";

type Asked = PublicText & { by: "author" | "admin" };

/** How long an attempt may still be running, or its issue still missing from GitHub's list. */
const SETTLE_MS = 120_000;
type Attempt = { kind: FeedbackKind; created_at: string; issue_ref: string; issue_state: IssueState | null; issue_attempted_at: number | null; issue_by: Asked["by"]; issue_title: string; issue_body: string; issue_repo: string | null; sensitive_by: string | null };

/**
 * Makes the report's one issue. GitHub has no idempotency key, so an attempt whose outcome is unknown (the answer got
 * lost, or the Worker stopped) is looked up by its reference first, and repeated only when GitHub has had time to list it.
 */
export async function publishReport(env: Env, id: string, asked: Asked): Promise<SentIssue | null> {
  const db = env.DB, target = githubTarget(env), now = Date.now();
  const last = await db.prepare("SELECT kind,created_at,issue_ref,issue_state,issue_attempted_at,issue_by,issue_title,issue_body,issue_repo,sensitive_by FROM feedback WHERE id=?").bind(id).first<Attempt>();
  if (!last) throw notFound("report");
  if (last.sensitive_by) throw new HttpError(409, "This report is marked as sensitive, so it can't be public.", "report-sensitive");
  if (last.issue_state === "published") throw new HttpError(409, "This report already has a public issue.", "issue-published");
  const age = now - (last.issue_attempted_at ?? 0);
  const unsure = last.issue_state === "unknown" || last.issue_state === "sending";
  // An unsure attempt keeps its own text until it is known not to exist: that is what GitHub may be showing.
  const text = unsure ? { by: last.issue_by, title: last.issue_title, body: last.issue_body } : asked;
  // And its repository, if the server uses another one by now.
  const askedAt = unsure && target && last.issue_repo ? { ...target, repo: last.issue_repo } : target;
  // Only one request takes the attempt: the others no longer find the state they read.
  const claim = last.issue_state === "sending" && age < SETTLE_MS ? null : await db
    .prepare("UPDATE feedback SET issue_state='sending',issue_attempted_at=?,issue_by=?,issue_title=?,issue_body=?,issue_repo=? WHERE id=? AND sensitive_by IS NULL AND issue_state IS ? AND issue_attempted_at IS ?")
    .bind(now, text.by, text.title, text.body, askedAt?.repo ?? last.issue_repo, id, last.issue_state, last.issue_attempted_at)
    .run();
  if (!claim?.meta.changes) throw new HttpError(409, "This report is being published. Try again in two minutes.", "issue-sending");

  if (unsure) {
    const found = askedAt ? await findIssue(askedAt, last.issue_ref, last.created_at) : "unreadable";
    if (askedAt && typeof found === "number") {
      await settle(db, id, published(askedAt, found));
      return sentIssue(db, id);
    }
    if (found === "unreadable" || age < SETTLE_MS) {
      await db.prepare("UPDATE feedback SET issue_state='unknown',issue_attempted_at=? WHERE id=?").bind(last.issue_attempted_at, id).run();
      throw new HttpError(409, found === "unreadable" ? "Could not check whether GitHub already has this issue. Try again later." : "GitHub doesn't list this issue yet. Try again in two minutes.", "issue-unknown");
    }
    const { meta } = await db.prepare("UPDATE feedback SET issue_by=?,issue_title=?,issue_body=?,issue_repo=? WHERE id=? AND issue_ref=?").bind(asked.by, asked.title, asked.body, target?.repo ?? null, id, last.issue_ref).run();
    // Its account was deleted meanwhile.
    if (!meta.changes) throw notFound("report");
  }

  if (!target) await settle(db, id, { state: "failed", error: "not_configured" });
  else {
    const outcome = await createIssue(target, { title: inertText(asked.title), body: `${inertText(asked.body)}\n\n---\n${issueFooter(last.kind, last.issue_ref)}` });
    await settle(db, id, outcome.state === "created" ? published(target, outcome.number) : outcome.state === "refused" ? { state: "failed", error: outcome.reason } : { state: "unknown" });
  }
  return sentIssue(db, id);
}

const published = (target: GithubTarget, number: number): End => ({ state: "published", number, url: `https://github.com/${target.repo}/issues/${number}` });
type End = { state: "published"; number: number; url: string } | { state: "failed"; error: IssueError } | { state: "unknown" };
async function settle(db: D1Database, id: string, end: End) {
  if (end.state !== "published") console.warn(JSON.stringify({ event: "feedback_issue_not_published", state: end.state, reason: "error" in end ? end.error : null }));
  await db
    .prepare("UPDATE feedback SET issue_state=?,issue_error=?,issue_number=?,issue_url=? WHERE id=?")
    .bind(end.state, "error" in end ? end.error : null, "number" in end ? end.number : null, "url" in end ? end.url : null, id)
    .run();
}

/** The author's own request, right after their report was stored. Sending the report again answers what happened to it. */
export async function publishForAuthor(env: Env, userId: string, id: string, text: PublicText): Promise<SentIssue | null> {
  const { issue } = await readReport(env.DB, id);
  if (issue) return sentIssue(env.DB, id);
  const asked: Asked = { ...text, by: "author" };
  const allowed = await charge(env.DB, [
    { key: `feedback-issues:${userId}`, limit: LIMITS.feedbackIssuesPerUser, cost: 1 },
    { key: "feedback-issues", limit: LIMITS.feedbackIssues, cost: 1 },
  ]);
  if (allowed)
    return publishReport(env, id, asked).catch((error) => {
      // A second copy of this request is publishing it, or the report is marked as sensitive.
      if (error instanceof HttpError) return sentIssue(env.DB, id);
      throw error;
    });
  // The text stays with the report, so an operator can publish it.
  await env.DB.prepare("UPDATE feedback SET issue_state='failed',issue_error='limit',issue_by=?,issue_title=?,issue_body=? WHERE id=? AND issue_state IS NULL").bind(asked.by, asked.title, asked.body, id).run();
  return sentIssue(env.DB, id);
}

/** What the author learns: the state and, once it is public, its address. Null when nothing was asked of GitHub. */
export async function sentIssue(db: D1Database, id: string): Promise<SentIssue | null> {
  const { issue } = await readReport(db, id);
  return issue && { state: issue.state, url: issue.url };
}
