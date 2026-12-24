import { reducedMotion } from "./motion";

/** Opens a sample link in the reader on click, or with the arrow keys as in the app's list. */
export function initLibrary() {
  const list = document.querySelector<HTMLElement>("[data-library]");
  if (!list) return;
  const tabs = [...list.querySelectorAll<HTMLElement>("[role=tab]")];
  const readerOf = (tab: HTMLElement) => document.getElementById(tab.getAttribute("aria-controls")!)!;

  const open = (tab: HTMLElement) => {
    for (const t of tabs) {
      const selected = t === tab;
      t.setAttribute("aria-selected", String(selected));
      t.tabIndex = selected ? 0 : -1;
      readerOf(t).classList.toggle("open", selected);
    }
  };

  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => {
      open(tab);
      // Stacked layouts put the reader under the list, often below the fold.
      readerOf(tab).scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
    });
    tab.addEventListener("keydown", (e) => {
      const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      const target = tabs[(next + tabs.length) % tabs.length]!;
      open(target);
      target.focus();
    });
  });
}
