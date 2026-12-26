// The private feedback inbox (FAC-639, ADR 0007).
import { MAX_ISSUE_TITLE, MAX_MESSAGE, publicTextProblem, type FeedbackContext, type FeedbackItem, type FeedbackKind, type FeedbackStatus, type IssueError, type IssueState, type PublicText } from "../src/feedback";
import { HttpError, badRequest, notFound } from "./http/context";
import { LIMITS, chargeOrThrow } from "./limits";

/** Text of 1 to `max` characters, without the space around it. */
export function textOf(value: unknown, max: number, what: string) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > max) throw badRequest(`${what} must have 1 to ${max} characters.`);
  return text;
}

/** The text of a public issue, with the explicit agreement to publish it. */
export function publicTextOf(value: unknown): PublicText {
  const { title, body, consent } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (consent !== true) throw badRequest("Publishing needs an explicit agreement: send consent as true.");
  const text = { title: textOf(title, MAX_ISSUE_TITLE, "The public title"), body: textOf(body, MAX_MESSAGE, "The public text") };
  const problem = publicTextProblem(text);
  if (problem) throw badRequest(problem);
  return text;
}

export type NewReport = { id: string; kind: FeedbackKind; message: string; canContact: boolean; sensitive: boolean; context: FeedbackContext };

/**
 * Stores a report under the id its page chose. Sending it again (the answer got lost) stores nothing and answers false;
 * the same id with other text, or someone else's id, is refused.
 */
export async function storeReport(db: D1Database, userId: string, report: NewReport): Promise<boolean> {
  const known = await db.prepare("SELECT user_id=?2 AND kind=?3 AND message=?4 same FROM feedback WHERE id=?1").bind(report.id, userId, report.kind, report.message).first<{ same: number }>();
  if (known?.same) return false;
  if (known) throw new HttpError(409, "This report was already sent with other text. Send it as a new one.");
  await chargeOrThrow(db, [{ key: `feedback:${userId}`, limit: LIMITS.feedbackPerUser, cost: 1, code: "feedback" }], "You have sent several reports this hour. Try again later.");
  const now = new Date().toISOString();
  const { meta } = await db
    .prepare("INSERT INTO feedback(id,user_id,kind,message,can_contact,sensitive_by,context,created_at,updated_at,issue_ref) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
    .bind(report.id, userId, report.kind, report.message, report.canContact ? 1 : 0, report.sensitive ? "author" : null, JSON.stringify(report.context), now, now, crypto.randomUUID())
    .run();
  // Two copies sent at once: the other one stored it, so this one is compared with what it stored.
  return meta.changes > 0 || storeReport(db, userId, report);
}

type IssueColumns = { issue_state: IssueState | null; issue_by: "author" | "admin"; issue_title: string; issue_body: string; issue_error: IssueError | null; issue_number: number | null; issue_url: string | null };
type Row = IssueColumns & { id: string; kind: FeedbackKind; message: string; context: string; email: string | null; status: FeedbackStatus; admin_note: string; sensitive_by: "author" | "admin" | null; created_at: string };
// The address leaves the database only for a report whose author agreed to be contacted.
const ITEM = `SELECT f.id,f.kind,f.message,f.context,f.status,f.admin_note,f.sensitive_by,f.created_at,f.issue_state,f.issue_by,f.issue_title,f.issue_body,f.issue_error,f.issue_number,f.issue_url,CASE f.can_contact WHEN 1 THEN u.email END email
  FROM feedback f JOIN "user" u ON u.id=f.user_id`;
const itemOf = (row: Row): FeedbackItem => ({
  id: row.id,
  kind: row.kind,
  message: row.message,
  context: JSON.parse(row.context) as FeedbackContext,
  email: row.email,
  status: row.status,
  note: row.admin_note,
  sensitive: row.sensitive_by,
  createdAt: row.created_at,
  issue: row.issue_state && { state: row.issue_state, url: row.issue_url, number: row.issue_number, by: row.issue_by, title: row.issue_title, body: row.issue_body, error: row.issue_error },
});

const PAGE = 30;
/** One page of the inbox, newest first. `cursor` is the `next` of the page before: the last report's time and id. */
export async function listReports(db: D1Database, status: FeedbackStatus | null, cursor: string | null) {
  const [, at = null, id = null] = cursor === null ? [] : (/^([\d-]+T[\d:.]+Z)\|([\w-]+)$/.exec(cursor) ?? []);
  if (cursor !== null && at === null) throw badRequest("Unknown cursor.");
  const { results } = await db
    .prepare(`${ITEM} WHERE (?1 IS NULL OR f.status=?1) AND (?2 IS NULL OR (f.created_at,f.id)<(?2,?3)) ORDER BY f.created_at DESC,f.id DESC LIMIT ${PAGE + 1}`)
    .bind(status, at, id)
    .all<Row>();
  const items = results.slice(0, PAGE).map(itemOf), last = items.at(-1);
  return { items, next: results.length > PAGE && last ? `${last.createdAt}|${last.id}` : null };
}

/** One report as the inbox lists it, or a 404. */
export async function readReport(db: D1Database, id: string) {
  const row = await db.prepare(`${ITEM} WHERE f.id=?`).bind(id).first<Row>();
  if (!row) throw notFound("report");
  return itemOf(row);
}

/**
 * Changes what the operators keep on a report. Absent fields stay as they are, and so does the author's own sensitive mark.
 * A report whose issue is public, or may be, can't be marked as sensitive: the mark promises there is none.
 */
export async function updateReport(db: D1Database, id: string, change: { status?: FeedbackStatus; note?: string; sensitive?: boolean }) {
  const now = new Date().toISOString();
  const { meta } = await db
    .prepare(
      `UPDATE feedback SET status=coalesce(?2,status),admin_note=coalesce(?3,admin_note),updated_at=?4,
         sensitive_by=CASE WHEN sensitive_by='author' OR ?5 IS NULL THEN sensitive_by WHEN ?5 THEN 'admin' END,
         closed_at=CASE coalesce(?2,status) WHEN 'closed' THEN coalesce(closed_at,?4) END
       WHERE id=?1 AND (?5 IS NOT 1 OR issue_state IS NULL OR issue_state='failed')`,
    )
    .bind(id, change.status ?? null, change.note ?? null, now, change.sensitive ?? null)
    .run();
  const report = await readReport(db, id);
  if (!meta.changes) throw new HttpError(409, "This report has a public issue, or may have one, so it can't be marked as sensitive.", "issue-published");
  return report;
}
