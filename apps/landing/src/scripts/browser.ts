import { flip, reducedMotion, wait, watchVisibility } from "./motion";

type Group = { id: string; name: string; tone: number };
type Tab = { id: number; title: string; group: string; saved: boolean };

/**
 * Browser animation: Save adds the selected tabs that are not in the library yet,
 * Autogroup suggests a group for each and Apply moves them into Chrome tab groups,
 * which ends the selection, as in the app.
 * Loops while on screen, until the visitor pauses it.
 */
export function initBrowserDemo() {
  const root = document.querySelector<HTMLElement>("[data-browser]");
  if (!root) return;
  const { groups, tabs } = JSON.parse(root.dataset.browserData!) as { groups: Group[]; tabs: Tab[] };
  const q = <T extends Element = HTMLElement>(s: string) => root.querySelector<T>(s)!;
  const qa = <T extends Element = HTMLElement>(s: string) => [...root.querySelectorAll<T>(s)];

  const frame = q(".window");
  const strip = q("[data-strip]");
  const list = q("[data-tab-rows]");
  const status = q("[data-browser-status]");
  const tabEls = new Map(qa("[data-tab]").map((el) => [Number(el.dataset.tab), el]));
  const rowEls = new Map(qa("[data-row]").map((el) => [Number(el.dataset.row), el]));
  const labels = new Map(qa("[data-glabel]").map((el) => [el.dataset.glabel!, el]));
  const activeTab = strip.querySelector<HTMLElement>(".ctab-active")!;
  const buttons = {
    suggest: q('[data-step="suggest"]'),
    apply: q('[data-step="apply"]'),
    save: q('[data-step="save"]'),
  };

  let grouped = false;
  let visible = false;
  let paused = false;
  /** Waits, then holds for as long as the demo is paused or off screen. */
  const step = async (ms: number) => {
    await wait(ms);
    while (!visible || paused) await wait(100);
  };
  const savedMark = (t: Tab) => rowEls.get(t.id)!.querySelector<HTMLElement>("[data-saved]")!;
  const groupOf = (id: string) => groups.find((g) => g.id === id)!;

  /** Shows which bar action is running, like a pressed button. */
  const press = (key: keyof typeof buttons | null) => {
    for (const [k, b] of Object.entries(buttons)) b.classList.toggle("is-active", k === key);
  };

  const setCounts = () => {
    q("[data-ungrouped-count]").textContent = String(grouped ? 0 : tabs.length);
    for (const g of groups) {
      q(`[data-group-count="${g.id}"]`).textContent = String(grouped ? tabs.filter((t) => t.group === g.id).length : 0);
    }
  };

  const destChip = (t: Tab) => {
    const g = groupOf(t.group);
    const el = document.createElement("span");
    el.className = `dest chip t${g.tone}`;
    const dot = document.createElement("span");
    dot.className = "dot";
    el.append(dot, g.name);
    return el;
  };

  const suggest = async () => {
    status.textContent = "Autogroup suggests one of your groups, or none if nothing fits.";
    for (const t of tabs) {
      const cell = rowEls.get(t.id)!.querySelector<HTMLElement>("[data-dest]")!;
      const sk = document.createElement("span");
      sk.className = "skeleton h-5 w-20 rounded-md";
      cell.replaceChildren(sk);
    }
    if (!reducedMotion()) await step(500);
    for (const t of tabs) {
      const cell = rowEls.get(t.id)!.querySelector<HTMLElement>("[data-dest]")!;
      const chip = destChip(t);
      if (!reducedMotion()) chip.classList.add("is-new");
      cell.replaceChildren(chip);
      requestAnimationFrame(() => requestAnimationFrame(() => chip.classList.remove("is-new")));
      if (!reducedMotion()) await step(110);
    }
    status.textContent = "You check the suggestions, then apply.";
  };

  const order = () =>
    groups.flatMap((g) => tabs.filter((t) => t.group === g.id).map((t) => ({ g, t })));

  const apply = async () => {
    const movers = [...tabEls.values(), ...rowEls.values()];
    flip(movers, () => {
      for (const g of groups) {
        const label = labels.get(g.id)!;
        label.hidden = false;
        label.classList.add("pop-in");
        strip.insertBefore(label, activeTab);
        for (const t of tabs.filter((x) => x.group === g.id)) {
          const tabEl = tabEls.get(t.id)!;
          tabEl.classList.add("is-grouped");
          strip.insertBefore(tabEl, activeTab);
        }
      }
      for (const { t } of order()) list.append(rowEls.get(t.id)!);
    }, 700);
    grouped = true;
    frame.classList.remove("is-picked");
    setCounts();
    if (!reducedMotion()) await step(700);
    status.textContent = "Four tab groups, built from your descriptions.";
  };

  const save = async () => {
    const fresh = tabs.filter((t) => !t.saved);
    for (const t of fresh) {
      savedMark(t).hidden = false;
      await step(90);
    }
    status.textContent = `${fresh.length} new links in your library. The other ${tabs.length - fresh.length} were already there.`;
  };

  const reset = () => {
    const movers = [...tabEls.values(), ...rowEls.values()];
    flip(movers, () => {
      for (const t of tabs) {
        const tabEl = tabEls.get(t.id)!;
        tabEl.classList.remove("is-grouped");
        strip.insertBefore(tabEl, activeTab);
        const row = rowEls.get(t.id)!;
        savedMark(t).hidden = !t.saved;
        row.querySelector("[data-dest]")!.replaceChildren();
        list.append(row);
      }
      for (const l of labels.values()) {
        l.hidden = true;
        l.classList.remove("pop-in");
      }
    });
    grouped = false;
    frame.classList.add("is-picked");
    setCounts();
    status.textContent = "Eight tabs, no groups.";
  };

  setCounts();

  if (reducedMotion()) {
    // Show the sorted end state without movement.
    void (async () => {
      await suggest();
      await apply();
    })();
    return;
  }

  let started = false;
  const pause = q<HTMLButtonElement>("[data-pause]");
  pause.hidden = false;
  pause.addEventListener("click", () => {
    paused = !paused;
    for (const a of frame.getAnimations({ subtree: true })) {
      if (paused) a.pause();
      else if (a.playState === "paused") a.play();
    }
    pause.setAttribute("aria-label", paused ? "Play animation" : "Pause animation");
    for (const icon of qa("[data-pause-icon]")) icon.hidden = (icon.dataset.pauseIcon === "play") !== paused;
  });
  const run = async (key: keyof typeof buttons, fn: () => Promise<void>) => {
    press(key);
    await fn();
    await wait(300);
    press(null);
  };
  watchVisibility(root, (v) => {
    visible = v;
    if (!v || started) return;
    started = true;
    (async () => {
      for (;;) {
        await step(1000);
        await run("save", save);
        await step(1800);
        await run("suggest", suggest);
        await step(1400);
        await run("apply", apply);
        await step(3200);
        reset();
      }
    })();
  });
}
