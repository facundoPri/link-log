import type { Link, Tag } from "../../src/types";
import { tagQuestions, validateAnswers, type Answer } from "./jev";
import { jobRunning } from "../attention";
/**
 * Validate the complete response before building a transaction that replaces the last evaluation.
 * Every statement applies only while `jobId` is still running: a cancelled job never replaces what a
 * later job (or the user) wrote.
 */
export function evaluationStatements(
  db: D1Database,
  link: Pick<Link, "id" | "content_version">,
  userId: string,
  tags: Tag[],
  answers: Record<string, Answer>,
  model: string,
  batchId: string,
  now: string,
  jobId: string,
) {
  validateAnswers(answers, tagQuestions(tags));
  // Every statement is scoped to the batch owner: a mismatched link or tag changes nothing.
  const owned = "link_id IN (SELECT id FROM links WHERE id=? AND user_id=?)";
  const statements = [
    db.prepare(`DELETE FROM link_tags WHERE ${owned} AND ${jobRunning}`).bind(link.id, userId, jobId),
    db.prepare(`DELETE FROM tag_evaluations WHERE ${owned} AND ${jobRunning}`).bind(link.id, userId, jobId),
  ];
  // D1 allows 100 bound parameters. Seven are shared and each tag contributes five.
  const perInsert = Math.floor((100 - 7) / 5);
  const accepted: string[] = [];
  for (let offset = 0; offset < tags.length; offset += perInsert) {
    const group = tags.slice(offset, offset + perInsert);
    const values = group.flatMap(tag => {
      const answer = answers[tag.id]!;
      if (answer.type !== "noul") throw new Error("Invalid answer.");
      if (answer.noul >= tag.threshold) accepted.push(tag.id);
      return [tag.id, answer.noul, tag.threshold, tag.version, tag.description];
    });
    statements.push(
      db.prepare(
        `INSERT INTO tag_evaluations(link_id,tag_id,probability,threshold,tag_version,description,content_version,model,evaluated_at,batch_id)
         WITH scores(tag_id,probability,threshold,version,description) AS (VALUES ${group.map(() => "(?,?,?,?,?)").join(",")})
         SELECT ?,t.id,s.probability,s.threshold,s.version,s.description,?,?,?,?
         FROM scores s JOIN tags t ON t.id=s.tag_id WHERE t.user_id=? AND ${jobRunning}`,
      ).bind(...values, link.id, link.content_version, model, now, batchId, userId, jobId),
    );
  }
  if (accepted.length)
    statements.push(
      db.prepare(
        `INSERT INTO link_tags(link_id,tag_id,origin) SELECT ?,id,'auto' FROM tags
         WHERE id IN (SELECT value FROM json_each(?)) AND user_id=? AND ${jobRunning}`,
      ).bind(link.id, JSON.stringify(accepted), userId, jobId),
    );
  return statements;
}
