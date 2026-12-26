import { api } from "./api";
import { plural } from "./lib/format";
import type { Batch, LibraryPatch } from "./types";

// Sends a selection to POST /api/batches in chunks of 100. For lenses, a chunk whose links all lack
// content is refused with the links it skipped; that only leaves those links out and the other chunks still run.
// Any other error stops, as before. The first of several chunks also names the whole selection, so a plan with no room
// for all of it refuses before any chunk runs. A refusal after a chunk ran is marked `started`, so nobody says that
// nothing did.
export type BatchReply = { batchId?: string; skipped?: string[] };
/** A selection this long says enough: no plan runs as many, and the server refuses a request of 2 MB. */
const SELECTION_SENT = 40_000;
/** The body of POST /api/batches. Extracting has no monthly limit, so it never names the selection. */
export const batchBody = (kind: "autotag" | "extract" | "lens", ids: string[], lensId?: string, selection?: string[]) =>
  ({ kind, ids, lensId, ...(selection && kind !== "extract" && { selection }) });
export async function submitInChunks<T extends BatchReply>(
  ids: string[],
  send: (chunk: string[], selection?: string[]) => Promise<T>,
  onChunk: (reply: T) => void = () => {},
) {
  const batchIds: string[] = [],
    skipped: string[] = [];
  let refused: Error | null = null;
  for (let offset = 0; offset < ids.length; offset += 100) {
    try {
      const reply = await send(ids.slice(offset, offset + 100), !offset && ids.length > 100 ? ids.slice(0, SELECTION_SENT) : undefined);
      onChunk(reply);
      if (reply.batchId) batchIds.push(reply.batchId);
      skipped.push(...(reply.skipped ?? []));
    } catch (e) {
      const left = (e as { data?: BatchReply }).data?.skipped;
      if (!left) throw batchIds.length ? Object.assign(e as Error, { started: true }) : e;
      skipped.push(...left);
      refused = e as Error;
    }
  }
  // Nothing ran at all: the refusal itself is the answer.
  if (!batchIds.length && refused) throw refused;
  return { batchIds, skipped };
}

/** A selection of up to 50,000 UUIDs fits in one POST (1.95 MB). The Worker chunks queue sends after commit. */
export async function submitBatches(
  { kind, ids, lensId, extractFirst }: { kind: "autotag" | "extract" | "lens"; ids: string[]; lensId?: string; extractFirst: boolean },
  patch: (data: LibraryPatch) => void,
) {
  const send = (body: object) => api<LibraryPatch & { batchId: string; skipped: string[] }>("/batches", "POST", body);
  if (kind !== "autotag") return submitInChunks<LibraryPatch & BatchReply>(ids, (chunk, selection) => send(batchBody(kind, chunk, lensId, selection)), patch);
  const reply = await send({ kind, ids, autoTagSelection: true, extractFirst });
  patch(reply);
  return { batchIds: [reply.batchId], skipped: reply.skipped };
}

/**
 * How the UI words a run of each batch kind: the sidebar reads "Auto-tagging 3/7", the toast "Auto-tagging 3 links…"
 * and then "Auto-tagged 3 links".
 */
export const BATCH_WORDS: Record<Batch["kind"], { running: string; verb: string; done: string; noun: "link" | "tab" }> = {
  extract: { running: "Extracting", verb: "Extracting context for", done: "Extracted", noun: "link" },
  preview: { running: "Fetching preview", verb: "Fetching previews for", done: "Fetched previews for", noun: "link" },
  autotag: { running: "Auto-tagging", verb: "Auto-tagging", done: "Auto-tagged", noun: "link" },
  lens: { running: "Applying lens", verb: "Applying lens to", done: "Lens applied to", noun: "link" },
  query: { running: "Applying lens", verb: "Applying lens to", done: "Lens applied to", noun: "link" },
  "browser-lens": { running: "Applying lens", verb: "Applying lens to", done: "Lens applied to", noun: "tab" },
  "browser-autogroup": { running: "Autogrouping", verb: "Autogrouping", done: "Suggested groups for", noun: "tab" },
};

export type DeleteReply = { deleted: string[]; cancelled: number };
/** What a delete toast adds when jobs still processing the deleted links were cancelled with them (ADR 0003). */
export const cancelledNote = (cancelled: number, links: number) =>
  cancelled ? `Cancelled ${plural(cancelled, "job")} still processing ${links === 1 ? "it" : "them"}.` : undefined;
/** DELETE /api/links/:id, the Inspector's and a row's single delete: the same cleanup and cancel as a bulk delete. */
export async function deleteLink(id: string) {
  const patch = await api<LibraryPatch & { cancelled: number }>(`/links/${id}`, "DELETE");
  return { patch, note: cancelledNote(patch.cancelled, 1) };
}
/**
 * Sends a selection to POST /api/links/delete in chunks of 100 (FAC-46). The first failed request stops the run.
 * Its answer may only have been lost after the server committed, so `present` reads which of its links still exist
 * before they are reported; when that read fails too, they count as not deleted. Links not deleted are `untouched`.
 * `cancelled` counts the jobs that were still processing the deleted links and were cancelled with them.
 */
export async function deleteInChunks<T extends DeleteReply>(
  ids: string[],
  send: (chunk: string[]) => Promise<T>,
  onChunk: (reply: T) => void = () => {},
  present: (chunk: string[]) => Promise<Set<string>> = async (chunk) => new Set(chunk),
) {
  const deleted: string[] = [];
  let cancelled = 0;
  for (let offset = 0; offset < ids.length; offset += 100) {
    const chunk = ids.slice(offset, offset + 100);
    try {
      const reply = await send(chunk);
      onChunk(reply);
      deleted.push(...reply.deleted);
      cancelled += reply.cancelled;
    } catch (e) {
      const still = await present(chunk).catch(() => new Set(chunk));
      deleted.push(...chunk.filter((id) => !still.has(id)));
      return { deleted, cancelled, untouched: [...chunk.filter((id) => still.has(id)), ...ids.slice(offset + 100)], error: e as Error };
    }
  }
  return { deleted, cancelled, untouched: [] as string[], error: null };
}
