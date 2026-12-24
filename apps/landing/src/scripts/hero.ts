import { demoClock, flip } from "./motion";

const URLS = [
  "https://inkandswitch.com/local-first",
  "https://seriouseats.com/lemon-orzo",
  "https://developer.chrome.com/docs/extensions/mv3",
];

/**
 * Loops the hero story: links are pasted, each row fetches a preview, reads the
 * page and receives the tags whose rules it matches. Pauses off screen.
 */
export function initHeroDemo() {
  const root = document.querySelector<HTMLElement>("[data-hero-demo]");
  if (!root) return;

  const $ = <T extends Element = HTMLElement>(sel: string, el: ParentNode = root) => el.querySelector<T>(sel)!;
  const $$ = <T extends Element = HTMLElement>(sel: string, el: ParentNode = root) => [
    ...el.querySelectorAll<T>(sel),
  ];

  const incoming = $$("[data-incoming]");
  const allRows = $$(".hero-row");
  const dialog = $("[data-dialog]");
  const typed = $("[data-typed]");
  const linkCount = $("[data-link-count]");
  const save = $("[data-save]");
  const action = $("[data-run]");
  const counts = $$("[data-count]");

  const setCount = (key: string, delta: number, bump = false) => {
    const el = counts.find((c) => c.dataset.count === key);
    if (!el) return;
    el.textContent = String(Number(el.dataset.base) + delta);
    if (bump) {
      el.classList.remove("bumped");
      void el.offsetWidth;
      el.classList.add("bumped");
    }
  };

  const showFinal = () => {
    dialog.classList.remove("is-open");
    action.hidden = true;
    action.classList.remove("pressed");
    save.style.transform = "";
    for (const row of incoming) {
      row.style.opacity = "";
      row.classList.remove("is-fresh");
      row.hidden = false;
      $("[data-skel]", row).style.opacity = "0";
      $("[data-title]", row).style.opacity = "1";
      $("[data-status]", row).style.opacity = "0";
      $$("[data-chip]", row).forEach((c) => c.classList.remove("pop-enter"));
      $$("[data-chip]", row).forEach((c) => setCount(c.dataset.chip!, 1));
    }
    setCount("all", 3);
  };

  demoClock(root, showFinal, async (step) => {
    // Tags added during the current cycle, to update the sidebar counts.
    const added = new Map<string, number>();

    const reset = () => {
      added.clear();
      for (const row of incoming) {
        row.hidden = true;
        row.style.opacity = "";
        row.classList.remove("is-fresh");
        $("[data-skel]", row).style.opacity = "1";
        $("[data-title]", row).style.opacity = "0";
        const status = $("[data-status]", row);
        status.style.opacity = "1";
        $("[data-status-text]", row).textContent = "Fetching preview";
        $$("[data-chip]", row).forEach((c) => c.classList.add("pop-enter"));
      }
      counts.forEach((c) => (c.textContent = c.dataset.base!));
      typed.textContent = "";
      linkCount.textContent = "0 links";
    };

    const typeUrls = async () => {
      dialog.classList.add("is-open");
      await step(500);
      for (const [i, url] of URLS.entries()) {
        for (const ch of url) {
          typed.textContent += ch;
          await step(18);
        }
        linkCount.textContent = `${i + 1} link${i ? "s" : ""}`;
        if (i < URLS.length - 1) typed.textContent += "\n";
        await step(220);
      }
      await step(500);
      save.style.transform = "scale(0.94)";
      await step(160);
      save.style.transform = "";
      await step(200);
      dialog.classList.remove("is-open");
    };

    const readRow = async (row: HTMLElement, delay: number) => {
      const status = $("[data-status]", row);
      const statusText = $("[data-status-text]", row);
      await step(delay);
      await step(500);
      $("[data-skel]", row).style.opacity = "0";
      $("[data-title]", row).style.opacity = "1";
      statusText.textContent = "Reading page";
      await step(650);
      status.style.opacity = "0";
    };

    const tagRow = async (row: HTMLElement) => {
      const status = $("[data-status]", row);
      $("[data-status-text]", row).textContent = "Auto tagging";
      status.style.opacity = "1";
      await step(650);
      status.style.opacity = "0";
      for (const chip of $$("[data-chip]", row)) {
        chip.classList.remove("pop-enter");
        const tag = chip.dataset.chip!;
        added.set(tag, (added.get(tag) ?? 0) + 1);
        setCount(tag, added.get(tag)!, true);
        await step(120);
      }
      await step(250);
      row.classList.remove("is-fresh");
    };

    const cycle = async () => {
      reset();
      await step(900);
      await typeUrls();
      await step(200);
      flip(allRows, () => {
        for (const row of incoming) {
          row.hidden = false;
          row.classList.add("is-fresh");
        }
      });
      setCount("all", 3, true);
      await Promise.all(incoming.map((row, i) => readRow(row, i * 220)));
      action.hidden = false;
      await step(1050);
      action.classList.add("pressed");
      await step(300);
      action.hidden = true;
      action.classList.remove("pressed");
      await Promise.all(incoming.map(tagRow));
      await step(4000);
      for (const row of incoming) row.style.opacity = "0";
      await step(400);
      flip(allRows, () => incoming.forEach((r) => (r.hidden = true)));
      await step(600);
    };

    showFinal();
    await step(2800);
    for (;;) await cycle();
  });
}
