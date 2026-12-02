// Where a QA first pass leaves what a recheck needs (FAC-594): `<store>/<PR>/first-pass.json` (which journeys ran, on which
// commit) and `<store>/<PR>/criteria.json` (a copy of the criteria file that was published). The store is machine-wide, like the
// slot ledger: ~/.linklog/qa, or LINKLOG_QA_DIR. qa-publish writes it on a real publish; qa-recheck reads it by PR number.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** What the first pass saw of a journey: its report said passed or failed, or that report was not at hand. */
export type JourneyStatus = "passed" | "failed" | "unknown";
export type FirstPass = { pr: number; commit: string | null; recordedAt: string; journeys: string[]; statuses: Record<string, JourneyStatus> };

export const qaStore = () => process.env.LINKLOG_QA_DIR || join(homedir(), ".linklog", "qa");

/** Saves the first pass of `pr`, replacing an earlier one. `criteriaFile` is the criteria.json that was published. */
export function recordFirstPass(pr: number, input: { journeys: string[]; commit: string | null; criteriaFile: string; statuses?: Record<string, JourneyStatus> }) {
  const dir = join(qaStore(), String(pr));
  mkdirSync(dir, { recursive: true });
  copyFileSync(input.criteriaFile, join(dir, "criteria.json"));
  const record: FirstPass = { pr, commit: input.commit, recordedAt: new Date().toISOString(), journeys: input.journeys, statuses: input.statuses ?? {} };
  const tmp = join(dir, ".first-pass.json.tmp");
  writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n");
  renameSync(tmp, join(dir, "first-pass.json")); // the record is what marks a first pass as complete: written last
  return dir;
}

/** The recorded first pass of `pr` with the directory that holds its criteria.json, or null when there is none. */
export function loadFirstPass(pr: number): (FirstPass & { dir: string }) | null {
  const dir = join(qaStore(), String(pr));
  const file = join(dir, "first-pass.json");
  if (!existsSync(file) || !existsSync(join(dir, "criteria.json"))) return null;
  try {
    const r = JSON.parse(readFileSync(file, "utf8")) as Partial<FirstPass>;
    const journeys = Array.isArray(r.journeys) ? r.journeys.filter((j): j is string => typeof j === "string" && !!j) : [];
    if (!journeys.length) return null;
    // A record without a status for a journey (an older one) counts as unknown.
    const statuses = Object.fromEntries(journeys.map((j) => [j, r.statuses?.[j] === "passed" || r.statuses?.[j] === "failed" ? r.statuses[j]! : "unknown"])) as Record<string, JourneyStatus>;
    return { pr, commit: r.commit ?? null, recordedAt: r.recordedAt ?? "", journeys, statuses, dir };
  } catch {
    return null;
  }
}
