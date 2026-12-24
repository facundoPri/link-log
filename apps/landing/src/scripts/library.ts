import { reducedMotion } from "./motion";

/**
 * Opens a sample link in the reader on click, or with the arrow keys as in the app's list. The tab
 * roles are added here, so without the script the list is never announced as something it can't do.
 */
export function initLibrary() {
  const list = document.querySelector<HTMLElement>("[data-library]");
  if (!list) return;
  const tabs = [...list.querySelectorAll<HTMLButtonElement>("[data-reader]")];
  const readerOf = (tab: HTMLElement) => document.getElementById(tab.dataset.reader!)!;

  const open = (tab: HTMLElement) => {
    for (const t of tabs) {
      const selected = t === tab;
      t.setAttribute("aria-selected", String(selected));
      t.classList.toggle("selected", selected);
      t.tabIndex = selected ? 0 : -1;
      readerOf(t).classList.toggle("open", selected);
    }
  };

  list.role = "tablist";
  list.ariaLabel = "Sample library";
  list.ariaOrientation = "vertical";
  tabs.forEach((tab, i) => {
    const reader = readerOf(tab);
    tab.role = "tab";
    tab.setAttribute("aria-controls", reader.id);
    tab.disabled = false;
    reader.role = "tabpanel";
    reader.setAttribute("aria-labelledby", tab.id);
    reader.tabIndex = 0;

    tab.addEventListener("click", () => {
      open(tab);
      // Narrow layouts put the reader under the list, often below the fold.
      if (reader.getBoundingClientRect().top < list.getBoundingClientRect().bottom) return;
      reader.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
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
  open(tabs[0]!);
}
