// The private feedback inbox (FAC-639, ADR 0007).
import type { FeedbackContext, FeedbackItem, FeedbackKind, FeedbackStatus } from "../src/feedback";
import { HttpError, badRequest, notFound } from "./http/context";
import { LIMITS, chargeOrThrow } from "./limits";

export type NewReport = { id: string; kind: FeedbackKind; message: string; canContact: boolean; context: FeedbackContext };

/**
 * Stores a report under the id its page chose. Sending it again (the answer got lost) stores nothing and answers false;
 * the same id with other text, or someone else's id, is refused.
 */
export async function storeReport(db: D1Database, userId: string, report: NewReport) {
  const known = await db.prepare("SELECT user_id=?2 AND kind=?3 AND message=?4 same FROM feedback WHERE id=?1").bind(report.id, userId, report.kind, report.message).first<{ same: number }>();
  if (known?.same) return false;
  if (known) throw new HttpError(409, "This report was already sent with other text. Send it as a new one.");
  await chargeOrThrow(db, [{ key: `feedback:${userId}`, limit: LIMITS.feedbackPerUser, cost: 1, code: "feedback" }], "You have sent several reports this hour. Try again later.");
  const now = new Date().toISOString();
  const { meta } = await db
    .prepare("INSERT INTO feedback(id,user_id,kind,message,can_contact,context,created_at,updated_at,issue_ref) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
    .bind(report.id, userId, report.kind, report.message, report.canContact ? 1 : 0, JSON.stringify(report.context), now, now, crypto.randomUUID())
    .run();
  // Two copies sent at once: the other one stored it.
  return meta.changes > 0;
}

type Row = { id: string; kind: FeedbackKind; message: string; context: string; email: string | null; status: FeedbackStatus; admin_note: string; created_at: string };
// The address leaves the database only for a report whose author agreed to be contacted.
const ITEM = `SELECT f.id,f.kind,f.message,f.context,f.status,f.admin_note,f.created_at,CASE f.can_contact WHEN 1 THEN u.email END email
  FROM feedback f JOIN "user" u ON u.id=f.user_id`;
const itemOf = (row: Row): FeedbackItem => ({
  id: row.id,
  kind: row.kind,
  message: row.message,
  context: JSON.parse(row.context) as FeedbackContext,
  email: row.email,
  status: row.status,
  note: row.admin_note,
  createdAt: row.created_at,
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

/** Changes what the admin keeps on a report. Absent fields stay as they are. */
export async function updateReport(db: D1Database, id: string, change: { status?: FeedbackStatus; note?: string }) {
  const now = new Date().toISOString();
  await db
    .prepare(
      `UPDATE feedback SET status=coalesce(?2,status),admin_note=coalesce(?3,admin_note),updated_at=?4,
         closed_at=CASE coalesce(?2,status) WHEN 'closed' THEN coalesce(closed_at,?4) END WHERE id=?1`,
    )
    .bind(id, change.status ?? null, change.note ?? null, now)
    .run();
  return readReport(db, id);
}
