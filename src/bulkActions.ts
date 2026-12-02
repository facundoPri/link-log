import { Copy, ExternalLink, FileText, ClipboardList, Sparkles, Telescope, Trash2, type LucideIcon } from "lucide-react";
import { openLimitReason } from "./browser/openLinks";
import type { Batch, Link, Tag } from "./types";

// The only place that knows which selected links an action applies to. The desktop bar, the palette and the
// keyboard shortcuts all read it, so they cannot disagree. Adding an action is one entry in BULK_ACTIONS plus
// its runner in BulkRunners. Browser tabs have their own registry of the same shape (src/browser/tabActions.ts).

export type BulkContext = {
  tags: Tag[];
  /** Why Jev-backed actions can't run (not configured), or null. */
  jevReason: string | null;
  /** A batch submission is in flight. */
  running: boolean;
  /** Why the Linklog extension can't open tabs right now (missing, outdated, connecting), or null. */
  openReason: string | null;
  /** An open request is in flight. */
  opening: boolean;
  /** A delete request is in flight. */
  deleting: boolean;
};

export type Availability<T = Link> = {
  eligible: T[];
  skipped: { item: T; reason: string }[];
  /** Why the action can't start at all; the UI disables it. */
  blocked: string | null;
};

/** What the selection surfaces show and match keys against; the same for links and tabs. */
export type ActionMeta = {
  id: string;
  label: string;
  /** The palette's gutter heading; registries list actions in group order. "Danger" renders destructive. */
  group: string;
  /** Shown in a Kbd and matched against key presses: a letter, optionally prefixed with ⇧. */
  shortcut?: string;
  /** Needs a choice (a lens, a group) before it runs; `run` then receives the chosen id as `detail`. */
  picker?: string;
  /** Shown as its own button in the desktop bar. */
  promoted?: boolean;
  icon: LucideIcon;
  /** The desktop bar's text when it should say more than `label`, e.g. "Open 3". */
  barLabel?: (eligible: number) => string;
  /** The mobile drawer tile's label when `label` is too long for a quarter of the row. */
  tileLabel?: string;
  /** A warning worth reading before running it; shown as the reason when nothing else needs saying. */
  hint?: string;
};

export type SelectionAction<T, R, C> = ActionMeta & {
  availability: (items: T[], ctx: C) => Availability<T>;
  /** Tooltip/row text when only some of the items qualify. */
  partial?: (skipped: number, total: number) => string;
  run: (runners: R, eligible: T[], detail?: string) => void | Promise<void>;
};

/** What a runner needs from the app; each call goes through the same code path as the matching button always did. */
export type BulkRunners = {
  autotag: () => void;
  lens: (lensId: string) => void;
  extract: () => void;
  copy: (links: Link[], withTitles: boolean) => void;
  open: (links: Link[]) => void;
  /** Asks for confirmation before anything is deleted. */
  delete: (links: Link[]) => void;
};

export type BulkAction = SelectionAction<Link, BulkRunners, BulkContext>;

// Jev runs on links with content or with an extraction on the way; the others are skipped (or, for auto-tag,
// extracted first when the user asks).
export const lacksContent = (l: Link) => !l.content_key && l.content_state !== "queued";

export const everyItem = <T>(items: T[], blocked: string | null): Availability<T> => ({
  eligible: items,
  skipped: [],
  blocked,
});

/** Items that pass `ok` are eligible; the rest are skipped with `reason`. */
export const splitBy = <T>(items: T[], ok: (item: T) => boolean, reason: string, blocked: string | null): Availability<T> => ({
  eligible: items.filter(ok),
  skipped: items.filter((i) => !ok(i)).map((item) => ({ item, reason })),
  blocked,
});

const needsContent = (links: Link[], reason: string, blocked: string | null) =>
  splitBy(links, (l) => !lacksContent(l), reason, blocked);

const STILL_PROCESSING = "Some links are still processing";
export const plural = (n: number) => (n === 1 ? "link" : "links");

export const BULK_ACTIONS: BulkAction[] = [
  {
    id: "autotag",
    label: "Auto-tag",
    group: "Process",
    shortcut: "T",
    promoted: true,
    icon: Sparkles,
    // With links lacking content it still starts: the confirm dialog offers to extract them first.
    availability: (ls, ctx) =>
      needsContent(
        ls,
        "No content yet",
        ctx.jevReason ?? (!ctx.tags.length ? "Create a tag first" : ctx.running ? STILL_PROCESSING : null),
      ),
    partial: (n, total) => `${n} of ${total} ${plural(total)} have no content yet`,
    run: (h) => h.autotag(),
  },
  {
    id: "lens",
    label: "Lens",
    group: "Process",
    shortcut: "L",
    picker: "lens",
    promoted: true,
    icon: Telescope,
    availability: (ls, ctx) => {
      const av = needsContent(ls, "Needs context first", ctx.jevReason);
      if (av.blocked) return av;
      if (!av.eligible.length && ls.length)
        return { ...av, blocked: `${ls.length} of ${ls.length} ${plural(ls.length)} need context first` };
      return ctx.running ? { ...av, blocked: STILL_PROCESSING } : av;
    },
    partial: (n, total) => `${n} of ${total} ${plural(total)} have no content and will be skipped`,
    run: (h, _eligible, lensId) => {
      if (lensId) h.lens(lensId);
    },
  },
  {
    id: "extract",
    label: "Extract context",
    group: "Process",
    shortcut: "E",
    icon: FileText,
    tileLabel: "Extract",
    availability: (ls, ctx) => everyItem(ls, ctx.running ? STILL_PROCESSING : null),
    run: (h) => h.extract(),
  },
  {
    id: "open",
    label: "Open",
    group: "Share",
    shortcut: "O",
    promoted: true,
    icon: ExternalLink,
    barLabel: (n) => `Open ${n}`,
    availability: (ls, ctx) =>
      everyItem(ls, ctx.openReason ?? openLimitReason(ls.length) ?? (ctx.opening ? "Opening links…" : null)),
    run: (h, eligible) => h.open(eligible),
  },
  {
    id: "copy",
    label: "Copy URLs",
    group: "Share",
    shortcut: "C",
    icon: Copy,
    availability: (ls) => everyItem(ls, null),
    run: (h, eligible) => h.copy(eligible, false),
  },
  {
    id: "copy-titles",
    label: "Copy URLs + titles",
    group: "Share",
    shortcut: "⇧C",
    icon: ClipboardList,
    availability: (ls) => everyItem(ls, null),
    run: (h, eligible) => h.copy(eligible, true),
  },
  // FAC-46. No single-key shortcut for a destructive action; ⌘K finds it by name. Every link is eligible: the server
  // cancels whatever is still processing it, and Activity shows those jobs as cancelled because the link was deleted.
  {
    id: "delete",
    label: "Delete",
    group: "Danger",
    icon: Trash2,
    barLabel: (n) => `Delete ${n} ${plural(n)}`,
    availability: (ls, ctx) => everyItem(ls, ctx.deleting ? "Deleting links…" : null),
    run: (h, eligible) => h.delete(eligible),
  },
];

export type ActionState<T = unknown> = {
  action: ActionMeta;
  availability: Availability<T>;
  /** The action can't be started. */
  disabled: boolean;
  /** Why it is disabled, what the skipped links mean, or the action's hint; null when there's nothing to say. */
  reason: string | null;
  /** "eligible/total" when only some links qualify. */
  badge: string | null;
  /** Waits for selected links still being read (`pendingStates`): its counts are only the loaded part. */
  pending?: boolean;
};

export function actionState<T, C>(action: SelectionAction<T, never, C>, selected: T[], ctx: C): ActionState<T> {
  const availability = action.availability(selected, ctx);
  const { eligible, skipped, blocked } = availability;
  return {
    action,
    availability,
    disabled: !!blocked || !selected.length,
    reason: blocked ?? (skipped.length ? [action.partial?.(skipped.length, selected.length) ?? `${skipped.length} skipped`, action.hint].filter(Boolean).join(". ") : (action.hint ?? null)),
    badge: !blocked && eligible.length < selected.length ? `${eligible.length}/${selected.length}` : null,
  };
}

export const actionStates = <T, C>(actions: SelectionAction<T, never, C>[], selected: T[], ctx: C) =>
  actions.map((a) => actionState(a, selected, ctx));

/**
 * The states while selected links are still being read by id (select all past the loaded rows): every action waits,
 * so none runs on part of the selection. A read that failed says so instead.
 */
export function pendingStates<T>(states: ActionState<T>[], loading: number, failed: boolean): ActionState<T>[] {
  if (!loading) return states;
  const reason = failed ? `Couldn't load ${loading} selected ${plural(loading)}. Select them again to retry.` : `Loading ${loading} ${plural(loading)}…`;
  return states.map((s) => ({ ...s, disabled: true, reason, badge: null, pending: true }));
}

/** Why every action waits while selected links load, for a surface with no tooltips (the phone's Actions sheet). */
export const pendingReason = (states: readonly ActionState[]) => states.find((s) => s.pending)?.reason ?? null;

/** A button's label ("Delete 3 links"), with no count while the selected links load: it would count only the loaded part. */
export const barLabelOf = (s: ActionState) =>
  (!s.pending && s.action.barLabel?.(s.availability.eligible.length)) || s.action.label;

/** Runs an action by id on its eligible items, through the registry's runner. */
export const runAction =
  <T, R, C>(actions: SelectionAction<T, R, C>[], states: ActionState<T>[], runners: R) =>
  (id: string, detail?: string) => {
    const action = actions.find((a) => a.id === id);
    const state = states.find((s) => s.action.id === id);
    if (action && state) void action.run(runners, state.availability.eligible, detail);
  };

type KeyLike = Pick<KeyboardEvent, "key" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey">;

/** The action a key press runs. Letters only: ⌘/Ctrl/Alt combinations belong to the app and the browser. */
export function actionForKey<A extends ActionMeta>(e: KeyLike, actions: A[]): A | null {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  return (
    actions.find((a) => {
      if (!a.shortcut) return false;
      const shift = a.shortcut.startsWith("⇧");
      return shift === e.shiftKey && a.shortcut.slice(shift ? 1 : 0).toLowerCase() === e.key.toLowerCase();
    }) ?? null
  );
}

export type KeyRoute<A> =
  /** Open the command palette (or the phone drawer), or close it when it is the open overlay. */
  | { kind: "palette" }
  /** ⌘K while another dialog or menu is open, or held down (a repeat): swallowed, so the browser's own ⌘K doesn't fire either. */
  | { kind: "ignore" }
  | { kind: "action"; action: A };

export type KeyScene = {
  /** Items selected in the current view. */
  selected: number;
  paletteOpen: boolean;
  /** Focus is in a text field. */
  typing: boolean;
  /** A dialog, sheet, menu or listbox is open (the palette counts when it is open). */
  overlay: boolean;
};

/**
 * What one key press does on a selection surface. ⌘K is the only command key: it always opens the palette,
 * whatever the selection, and closes it again. Letters run selection actions only with a selection and
 * nothing else in the way.
 */
export function routeKey<A extends ActionMeta>(e: KeyLike & { repeat?: boolean }, actions: A[], scene: KeyScene): KeyRoute<A> | null {
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k")
    return e.repeat || (scene.overlay && !scene.paletteOpen) ? { kind: "ignore" } : { kind: "palette" };
  if (!scene.selected || e.repeat || scene.typing || scene.overlay) return null;
  const action = actionForKey(e, actions);
  return action ? { kind: "action", action } : null;
}

/** The batch toast's progress line: jobs that have settled, however they ended, out of all of them. */
export const batchProgressNote = (b: Pick<Batch, "total" | "done" | "failed" | "cancelled">) =>
  `${b.done + b.failed + b.cancelled} of ${b.total}`;

/**
 * The running batch toast, the only progress indicator: its progress line, Cancel, and Activity. Opening
 * Activity keeps the toast on screen.
 */
export const runningBatchToast = ({ batch, onCancel, onActivity }: {
  batch: Pick<Batch, "total" | "done" | "failed" | "cancelled">;
  onCancel: () => void;
  onActivity: () => void;
}) => ({
  description: batchProgressNote(batch),
  cancel: { label: "Cancel", onClick: onCancel },
  action: { label: "Activity", onClick: (event: { preventDefault(): void }) => { event.preventDefault(); onActivity(); } },
});
