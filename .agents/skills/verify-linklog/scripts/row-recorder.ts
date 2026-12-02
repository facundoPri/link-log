// Records, inside the page, every state each library row and each toast goes through, with the time of each change.
// A MutationObserver runs on the commit that changed the DOM, so a one-frame flash is recorded too (sampling would miss it).
// Used by the lean-polling journeys (FAC-600 slice 2) to prove rows go from "In progress…" straight to their result.
import type { Page } from "playwright-core";

export type RowState = { t: number; ip: boolean; text: string };
export type Recording = { rows: Record<string, RowState[]>; toasts: { t: number; text: string }[] };

/** A relative time ("just now", "3m ago") changes the row's text without any state change; it is masked. */
export const calm = (text: string) => text.replace(/\b(just now|now|\d+\s?(?:seconds?|minutes?|hours?|days?|[smhd]) ago)\b/gi, "·").replace(/\s+/g, " ").trim();

/** Starts recording on this page (idempotent: a second call restarts the recording). */
export async function startRecording(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __rec?: { stop: () => void } };
    w.__rec?.stop();
    const t0 = performance.now();
    const rows: Record<string, { t: number; ip: boolean; text: string }[]> = {};
    const toasts: { t: number; text: string }[] = [];
    const snap = (el: Element) => {
      const id = el.getAttribute("data-pick-id")!;
      const text = (el as HTMLElement).innerText.replace(/\s+/g, " ").trim();
      const list = (rows[id] ??= []);
      if (list.at(-1)?.text !== text) list.push({ t: Math.round(performance.now() - t0), ip: text.includes("In progress…"), text: text.slice(0, 240) });
    };
    const snapToasts = () => {
      const text = [...document.querySelectorAll("[data-sonner-toast]")].map((e) => (e as HTMLElement).innerText.replace(/\s+/g, " ").trim()).join(" || ");
      if (text && toasts.at(-1)?.text !== text) toasts.push({ t: Math.round(performance.now() - t0), text });
    };
    const rowsIn = (n: Node): Element[] => {
      const el = n.nodeType === 1 ? (n as Element) : n.parentElement;
      if (!el) return [];
      const own = el.closest("[data-pick-id]");
      return own ? [own] : [...el.querySelectorAll("[data-pick-id]")];
    };
    const mo = new MutationObserver((muts) => {
      const seen = new Set<Element>();
      let toast = false;
      for (const m of muts) {
        for (const r of rowsIn(m.target)) seen.add(r);
        for (const n of m.addedNodes) for (const r of rowsIn(n)) seen.add(r);
        if ((m.target as Element).closest?.("[data-sonner-toaster]") || (m.target.nodeType === 3 && m.target.parentElement?.closest("[data-sonner-toaster]"))) toast = true;
      }
      for (const r of seen) snap(r);
      if (toast) snapToasts();
    });
    mo.observe(document.body, { subtree: true, childList: true, characterData: true });
    for (const r of document.querySelectorAll("[data-pick-id]")) snap(r);
    w.__rec = Object.assign(() => {}, { stop: () => mo.disconnect(), rows, toasts }) as never;
  });
}

export async function readRecording(page: Page): Promise<Recording> {
  return page.evaluate(() => {
    const r = (window as unknown as { __rec: { rows: Recording["rows"]; toasts: Recording["toasts"] } }).__rec;
    return { rows: r.rows, toasts: r.toasts };
  });
}

/**
 * What the recording says about each row of a batch. `final` is the row's text once everything settled (read from the page).
 * - flicker: the row read "In progress…", left it, and read it again.
 * - intermediate: after leaving "In progress…" the row showed something other than its final text (neither the spinner label nor the result).
 * - stuck: the row still reads "In progress…" at the end.
 * - neverShown: the row never read "In progress…" (it appeared already settled, or never appeared): fine for work that was too quick to see.
 */
export function judgeRows(rec: Recording, ids: string[], final: Record<string, string>) {
  const out = { flicker: [] as string[], intermediate: [] as { id: string; seen: string }[], stuck: [] as string[], neverShown: 0, sawInProgress: 0, rows: ids.length, transitions: 0 };
  for (const id of ids) {
    const states = rec.rows[id] ?? [];
    const ipIdx = states.findIndex((s) => s.ip);
    if (ipIdx < 0) { out.neverShown++; continue; }
    out.sawInProgress++;
    let left = -1;
    for (let i = ipIdx; i < states.length; i++) {
      if (!states[i]!.ip && left < 0) left = i;
      else if (states[i]!.ip && left >= 0) { out.flicker.push(id); break; }
    }
    if (left >= 0) {
      out.transitions++;
      for (const s of states.slice(left)) if (calm(s.text) !== calm(final[id] ?? "")) { out.intermediate.push({ id, seen: s.text }); break; }
    }
    if (states.at(-1)?.ip) out.stuck.push(id);
  }
  return out;
}
