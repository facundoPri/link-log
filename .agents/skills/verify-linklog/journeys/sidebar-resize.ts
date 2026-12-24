// sidebar-resize: the navigation sidebar's right edge drags between 168 and 216px, collapses to a 48px icon rail when the
// drag goes below 120px (red edge while held), and expands back to the last width from the toolbar toggle, ⌘\, Enter on
// the handle, → or a drag to the right. Every rail icon keeps its target and shows its name and count in a tooltip. The
// handle is a 1px line (3px ring colour on hover or drag) with a 9px grab area, width changes in one frame and the sidebar's content
// fades in over 150ms (labels slide in from the rail side on expand; FAC-604), truncated labels get a tooltip and labels that fit don't. Phone width is
// unchanged: no handle, the Sheet shows the full sidebar. In Browser mode the rail lists the window's groups as colour dots
// (click filters, tooltip = name + tab count) and the browser lenses as aria-pressed toggles (FAC-561 S1 + S2 + S3, FAC-577).
import { PROTOCOL_VERSION } from "@linklog/browser-protocol";
import type { Page } from "playwright-core";
import type { Journey } from "../scripts/journey";
import { activityOf, closeActivity } from "../scripts/helpers";

// A stand-in for the extension that connects Browser mode with a window of six tabs: three in a titled blue group,
// one in an untitled red group, two ungrouped. Tab and group shapes follow journeys/extension-version.ts.
function fakeBridge() {
  if (!sessionStorage.getItem("fakeBridge")) return;
  const mark = () => (document.documentElement.dataset.linklogBridge = "1");
  if (document.documentElement) mark();
  else document.addEventListener("DOMContentLoaded", mark);
  const post = (body: Record<string, unknown>) => window.postMessage({ channel: "linklog-bridge", from: "extension", ...body }, location.origin);
  const reply = (id: string, result: unknown) => post({ response: { id, ok: true, result } });
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!data || data.channel !== "linklog-bridge" || data.from !== "page") return;
    const { id, command } = data.request;
    if (command === "hello") return reply(id, { protocol: Number(sessionStorage.getItem("fakeProtocol")), extensionVersion: "fake", installationId: "fake", browserSessionId: "fake", windowId: 1, capabilities: ["tabs", "groups", "lenses", "capture"], contentAccess: true });
    if (command === "snapshot") {
      const tab = (tabId: number, groupId: number | null, title: string) => ({
        tabId, tabInstanceId: `t-${tabId}`, documentRevision: 1, windowId: 1, index: tabId, groupId, title, url: `https://article.qa.example/rail-${tabId}`,
        favIconUrl: null, status: "complete", active: false, pinned: false, audible: false, discarded: false, frozen: false, content: "available",
        firstSeenAt: 1, sleep: null, capturedAt: null, load: null,
      });
      const group = (groupId: number, title: string, color: string) => ({ groupId, windowId: 1, title, color, collapsed: false, description: "", pinnedId: null });
      const tabs = [tab(1, 10, "Research one"), tab(2, 10, "Research two"), tab(3, 10, "Research three"), tab(4, 11, "Untitled group tab"), tab(5, null, "Loose one"), tab(6, null, "Loose two")];
      return reply(id, { revision: 1, windowId: 1, tabs, groups: [group(10, "Research", "blue"), group(11, "", "red")], linklogTabs: 0, loadRun: null });
    }
    if (command === "results") return reply(id, { results: {} });
    if (command === "pending") return reply(id, { requests: [] });
    if (command === "previews") return reply(id, { previews: [] });
    reply(id, {});
  });
}

/** Widths of the sidebar on every animation frame for `ms`, to tell an animation from a jump. */
const sampleWidths = (page: Page, ms: number) =>
  page.evaluate(
    (ms) =>
      new Promise<number[]>((resolve) => {
        const aside = document.querySelector("aside")!;
        const out: number[] = [];
        const t0 = performance.now();
        const tick = () => {
          out.push(Math.round(aside.getBoundingClientRect().width));
          if (performance.now() - t0 < ms) requestAnimationFrame(tick);
          else resolve(out);
        };
        tick();
      }),
    ms,
  );

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("https://api.github.com/**", (route) => route.fulfill({ status: 404, body: "{}" }));
  await page.setViewportSize({ width: 1280, height: 820 });
  const longTag = "qa-tag-name-far-too-long-for-the-sidebar";
  const shortTag = "qa-rail-tag";
  const lensName = "qa-rail-lens";
  const browserLens = "qa-browser-lens-with-a-very-long-name";
  await api.ensure("/tags", { name: longTag });
  await api.ensure("/tags", { name: shortTag });
  await api.ensure("/lenses", { name: lensName, type: "noul", question: "Is this worth reading?" });
  await api.ensure("/lenses", { name: browserLens, type: "noul", question: "Is this tab worth keeping?", scope: "browser" });
  // A link that fails for good, so "Needs attention" is in the sidebar.
  const gone = fixture("gone", "rail");
  await api.send("POST", "/links", { url: gone });
  await check("API: the failing link is flagged", async () => (await api.link(gone))?.attention_kind, { timeout: 60_000 });
  await page.reload();

  const handle = page.getByRole("separator", { name: "Resize sidebar" });
  const aside = page.locator("aside").first();
  const toggle = page.getByRole("button", { name: "Toggle sidebar" });
  const tip = page.locator('[data-slot="tooltip-content"]');
  const width = () => aside.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  const storedWidth = () => page.evaluate(() => localStorage.getItem("linklog.sidebar.width"));
  const storedMode = () => page.evaluate(() => localStorage.getItem("linklog.sidebar"));
  const title = () => page.getByRole("heading", { level: 1 }).first().innerText();
  const isRail = async () => (await width()) === 48 && (await handle.getAttribute("aria-valuenow")) === "48";
  const grab = async () => {
    const box = (await handle.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const drag = async (toX: number) => {
    const { x, y } = await grab();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(toX, y, { steps: 8 });
    await page.mouse.up();
  };
  const line = () =>
    handle.locator("span").evaluate((el) => {
      const probe = (color: string) => {
        const p = document.createElement("i");
        p.style.background = color;
        document.body.append(p);
        const c = getComputedStyle(p).backgroundColor;
        p.remove();
        return c;
      };
      const cs = getComputedStyle(el);
      return {
        width: Math.round(el.getBoundingClientRect().width),
        color: cs.backgroundColor,
        border: probe("var(--border)"),
        ring: probe("var(--ring)"),
        destructive: probe("var(--destructive)"),
      };
    });
  const railButton = (name: string | RegExp) => aside.getByRole("button", { name });
  const waitTip = (text: string | RegExp) => check(`Tooltip shows ${text}`, () => tip.filter({ hasText: text }).first().isVisible());
  const noTip = async () => {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    // A tooltip with a grace area closes on the second pointer move after the pointer leaves, as it does for a person.
    await page.mouse.move(700, 400, { steps: 4 });
    await check("No tooltip is left open", async () => (await tip.count()) === 0);
  };

  await step("Desktop: the sidebar starts at 216px with an accessible handle");
  await check("Handle is visible", () => handle.isVisible());
  await check("Sidebar is 216px wide", async () => (await width()) === 216);
  await check("Handle is focusable and exposes the range", async () =>
    (await handle.getAttribute("tabindex")) === "0" &&
    (await handle.getAttribute("aria-valuemin")) === "48" &&
    (await handle.getAttribute("aria-valuemax")) === "216" &&
    (await handle.getAttribute("aria-valuenow")) === "216");
  await shot("01-desktop-216");

  await step("The handle: a 1px line like the border, 9px grab area on the border, col-resize");
  await page.mouse.move(700, 400);
  await check("At rest the line is 1px and the same colour as the border", async () => {
    const l = await line();
    return l.width === 1 && l.color === l.border;
  });
  await check("The grab area is 9px wide and centred on the border", async () => {
    const box = (await handle.boundingBox())!;
    const edge = (await aside.boundingBox())!.x + (await width());
    return Math.round(box.width) === 9 && Math.abs(box.x + box.width / 2 - (edge - 0.5)) <= 1;
  });
  await check("The cursor is col-resize", async () => (await handle.evaluate((el) => getComputedStyle(el).cursor)) === "col-resize");
  const { x: hx, y: hy } = await grab();
  await page.mouse.move(hx, hy);
  await check("On hover the line is 3px in the ring colour", async () => {
    const l = await line();
    return l.width === 3 && l.color === l.ring;
  });
  await shot("02-handle-hover");
  await page.mouse.move(700, 400);
  await check("Off the handle it is a 1px border again", async () => (await line()).width === 1);

  await step("Drag the edge to 190px: it follows the pointer with no transition");
  {
    const { x, y } = await grab();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(190 + (await aside.boundingBox())!.x, y, { steps: 8 });
    await check("While dragging the width follows the pointer to 190px", async () => Math.abs((await width()) - 190) <= 1);
    await check("While dragging the line is 3px in the ring colour and the width does not animate", async () => {
      const l = await line();
      return l.width === 3 && l.color === l.ring && (await aside.evaluate((el) => getComputedStyle(el).transitionDuration)) === "0s";
    });
    await page.mouse.up();
  }
  await check("Sidebar rests at 190px", async () => Math.abs((await width()) - 190) <= 1);
  await check("aria-valuenow is 190", async () => Math.abs(Number(await handle.getAttribute("aria-valuenow")) - 190) <= 1);
  await check("Width saved in linklog.sidebar.width", async () => Math.abs(Number(await storedWidth()) - 190) <= 1);

  await step("Drag to 140px (past 168, above 120): it stops at 168px and does not collapse");
  await drag(140);
  await check("Sidebar is 168px", async () => (await width()) === 168);
  await check("It is not the rail", async () => (await aside.getAttribute("data-rail")) === null);
  await note("labels-at-168", await page.getByRole("navigation", { name: "Library" }).innerText());
  await shot("03-desktop-168");

  await step("Truncated labels get a tooltip to the right, labels that fit get none (FAC-577)");
  const longRow = aside.getByRole("button", { name: new RegExp(`^${longTag}`) });
  await check("The long tag label is truncated at 168px", async () =>
    (await aside.getByText(longTag, { exact: true }).evaluate((el) => el.scrollWidth > el.clientWidth)) === true);
  await longRow.hover();
  await waitTip(longTag);
  await check("The tooltip is to the right of the sidebar", async () => {
    const t = (await tip.first().boundingBox())!;
    return t.x >= (await aside.boundingBox())!.x + 168 - 1;
  });
  await shot("04-truncated-tooltip");
  await noTip();
  await longRow.focus();
  await waitTip(longTag);
  await noTip();
  const attention = aside.getByRole("button", { name: /^Needs attention/ });
  await check("Needs attention is in the sidebar", () => attention.isVisible());
  const cut = (loc: ReturnType<typeof aside.getByText>) => loc.evaluate((el) => el.scrollWidth > el.clientWidth);
  await attention.hover();
  if (await cut(aside.getByText("Needs attention", { exact: true }))) await waitTip("Needs attention");
  else await check("Needs attention fits, so no tooltip", async () => (await tip.count()) === 0, { timeout: 1500 });
  await noTip();
  await aside.getByRole("button", { name: /^All links/ }).hover();
  await check("All links fits, so it has no tooltip", async () => (await tip.count()) === 0, { timeout: 1500 });
  await noTip();
  const email = aside.getByText("demo-a@linklog.test", { exact: true });
  await email.hover();
  if (await cut(email)) await waitTip("demo-a@linklog.test");
  else await check("The email fits, so no tooltip", async () => (await tip.count()) === 0, { timeout: 1500 });
  await noTip();
  await aside.getByRole("button", { name: /^Activity/ }).hover();
  await check("Activity fits, so it has no tooltip", async () => (await tip.count()) === 0, { timeout: 1500 });
  await noTip();

  await step("Drag far to the left (below 120): the edge turns red while held and releasing collapses to the rail");
  {
    const { x, y } = await grab();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(40, y, { steps: 8 });
    await check("Held below 120px the sidebar stays at 168px", async () => (await width()) === 168);
    await check("The edge is red", async () => {
      const l = await line();
      return l.color === l.destructive;
    });
    await shot("05-collapse-held");
    await page.mouse.up();
  }
  await check("Released: the sidebar is the 48px rail", isRail);
  await check("The rail is remembered", async () => (await storedMode()) === "rail");
  await check("The width before the drag is kept", async () => (await storedWidth()) === "168");
  await check("The edge is back to the border", async () => (await line()).width === 1);
  await shot("06-rail");

  await step("Rail: every control has a name, and creating is for the expanded sidebar");
  const names = await aside.getByRole("button").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")));
  await note("rail-buttons", names);
  await check("Every rail button has an aria-label", async () => names.length >= 8 && names.every(Boolean));
  await check("The logo shows no text", async () => !(await aside.innerText()).includes("Linklog"));
  await check("No New tag, New lens or New group", async () =>
    (await page.getByRole("button", { name: /^New (tag|lens|group)/ }).count()) === 0);
  await check("The rail draws its separators between the views, tags and lenses, 32px wide", async () => {
    const rules = aside.locator("[role=separator]:not([aria-label])");
    const boxes = await Promise.all((await rules.all()).map((r) => r.boundingBox()));
    await note("rail-separators", boxes);
    return boxes.length === 2 && boxes.every((b) => b && Math.round(b.width) === 32 && Math.round(b.height) === 1);
  });
  await check("Tags are dots and lenses are icons", async () =>
    (await railButton(new RegExp(`^${shortTag}`)).count()) === 1 && (await railButton(new RegExp(`^${lensName}`)).count()) === 1);

  await step("Rail: hovering or focusing an icon shows its name and count to the right");
  await railButton(/^All links/).hover();
  await waitTip("All links");
  await check("The tooltip carries the count", async () => /\d/.test(await tip.first().innerText()));
  await check("The tooltip is to the right of the rail", async () => (await tip.first().boundingBox())!.x >= 48 - 1);
  await shot("07-rail-tooltip");
  await noTip();
  await railButton(new RegExp(`^${shortTag}`)).focus();
  await waitTip(shortTag);
  await noTip();
  await railButton(/^demo-a@linklog.test/).hover();
  await waitTip("demo-a@linklog.test");
  await noTip();

  await step("Rail: each icon goes where its row goes");
  await railButton(/^Untagged/).click();
  await check("Untagged opens the untagged view", async () => (await title()).startsWith("Untagged"));
  await check("Untagged is the active icon", async () => (await railButton(/^Untagged/).getAttribute("data-active")) === "true");
  await railButton(/^Needs attention/).click();
  await check("Needs attention opens its view", async () => (await title()).startsWith("Needs attention"));
  await railButton(/^All links/).click();
  await check("All links opens the library", async () => (await title()).startsWith("All links"));
  await railButton(new RegExp(`^${shortTag}`)).click();
  await check("A tag dot filters by that tag", async () =>
    (await title()).startsWith("Tagged") && (await railButton(new RegExp(`^${shortTag}`)).getAttribute("aria-pressed")) === "true");
  await railButton(new RegExp(`^${shortTag}`)).click();
  await check("Clicking it again removes the filter", async () => (await railButton(new RegExp(`^${shortTag}`)).getAttribute("aria-pressed")) === "false");
  await railButton(new RegExp(`^${lensName}`)).click();
  await check("A lens icon opens the lens", async () => (await title()).startsWith(lensName));
  await check("The rail is still the rail", isRail);
  await railButton(/^All links/).click();
  await railButton(/^Activity/).click();
  await check("Activity opens", () => activityOf(page).isVisible());
  await closeActivity(page);
  await railButton(/^demo-a@linklog.test/).click();
  await check("The account opens the same menu as the sidebar", async () =>
    (await page.getByRole("menuitem", { name: "Settings" }).isVisible()) && (await page.getByRole("menuitem", { name: "Sign out" }).isVisible()));
  await shot("08-rail-account-menu");
  await page.keyboard.press("Escape");

  await step("Expand with the toolbar toggle: the width changes in one frame, the content fades in over 150ms");
  {
    const samples = sampleWidths(page, 700);
    await toggle.click();
    const widths = await samples;
    await note("toggle-expand-widths", widths);
    await check("The width never passes through values between 48 and 168", async () => widths.every((w) => w === 48 || w === 168));
    await check("It ends at 168px", async () => widths.at(-1) === 168);
  }
  await check("The sidebar has no width transition, and its content fades in 150ms with --ease-out-strong", async () =>
    aside.evaluate((el) => {
      const probe = document.createElement("i");
      probe.style.transitionTimingFunction = "var(--ease-out-strong)";
      document.body.append(probe);
      const strong = getComputedStyle(probe).transitionTimingFunction;
      probe.remove();
      const content = getComputedStyle(el.firstElementChild!);
      return getComputedStyle(el).transitionDuration === "0s" && content.animationName === "enter" && content.animationDuration === "0.15s" && content.animationTimingFunction === strong;
    }));
  await check("The sidebar shows its labels again", () => aside.getByText("All links", { exact: true }).isVisible());
  await check("The mode is open", async () => (await storedMode()) === "open");
  await shot("09-expanded-168");

  await step("⌘\\ switches to the rail and back (Ctrl+\\ too)");
  await page.locator("body").click({ position: { x: 700, y: 5 } });
  await page.keyboard.press("Control+Backslash");
  await check("Ctrl+\\ collapses to the rail", isRail);
  await page.keyboard.press("Control+Backslash");
  await check("Ctrl+\\ again expands to 168px", async () => (await width()) === 168);
  await page.keyboard.press("Meta+Backslash");
  await check("⌘\\ collapses to the rail", isRail);
  await page.keyboard.press("Meta+Backslash");
  await check("⌘\\ again expands to 168px", async () => (await width()) === 168);
  await check("Nothing hides the sidebar: it is always on screen", () => aside.isVisible());

  await step("Rail: drag the edge to the right past 120 to expand");
  await toggle.click();
  await check("Back on the rail", isRail);
  {
    const { x, y } = await grab();
    const left = (await aside.boundingBox())!.x;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(left + 90, y, { steps: 6 });
    await check("Below 120px it is still the rail", isRail);
    await page.mouse.move(left + 200, y, { steps: 6 });
    await check("Past 120px it follows the pointer, already showing the labels", async () =>
      Math.abs((await width()) - 200) <= 1 && (await aside.getByText("All links", { exact: true }).isVisible()));
    await shot("10-rail-drag-expanding");
    await page.mouse.up();
  }
  await check("Released at 200px", async () => Math.abs((await width()) - 200) <= 1);
  await check("200 is saved and the mode is open", async () => Math.abs(Number(await storedWidth()) - 200) <= 1 && (await storedMode()) === "open");

  await step("Rail: a drag that stays below 120 keeps the rail");
  await toggle.click();
  await check("On the rail", isRail);
  await drag((await aside.boundingBox())!.x + 100);
  await check("Still the rail after a short drag", isRail);
  await check("The last width is not lost", async () => Math.abs(Number(await storedWidth()) - 200) <= 1);

  await step("Rail: dragging out to 140px and holding shows 168px, not the stored 200px");
  {
    const { x, y } = await grab();
    const left = (await aside.boundingBox())!.x;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(left + 90, y, { steps: 4 });
    // One move across 120px: the frame that switches rail to sidebar is the last one painted, so only React can overwrite it.
    await page.mouse.move(left + 140, y);
    // Hold still: the sidebar must stay where the drag painted it, not jump to the stored width.
    const held = await sampleWidths(page, 400);
    await note("held-widths", held);
    await check("Held at 140px the sidebar measures 168px on every frame", async () => held.every((w) => w === 168));
    await check("It already shows the labels", () => aside.getByText("All links", { exact: true }).isVisible());
    await page.mouse.up();
  }
  await check("Released at 140px it is still 168px", async () => (await sampleWidths(page, 400)).every((w) => w === 168));
  await check("168 is saved and the mode is open", async () => (await storedWidth()) === "168" && (await storedMode()) === "open");
  await drag((await aside.boundingBox())!.x + 200);
  await toggle.click();
  await check("On the rail for the keyboard step", isRail);

  await step("Keyboard: Enter on the handle toggles the rail, → expands it, ← and → resize");
  await page.keyboard.press("Shift"); // a key press makes the next focus a keyboard focus, which :focus-visible needs
  await handle.focus();
  await check("The focused handle shows the 3px ring line", async () => (await line()).width === 3);
  await page.keyboard.press("Enter");
  await check("Enter expands to the last width", async () => Math.abs((await width()) - 200) <= 1);
  await page.keyboard.press("Enter");
  await check("Enter again collapses to the rail", isRail);
  await page.keyboard.press("ArrowLeft");
  await check("← on the rail does nothing", isRail);
  await page.keyboard.press("ArrowRight");
  await check("→ on the rail expands it", async () => Math.abs((await width()) - 200) <= 1);
  await page.keyboard.press("ArrowLeft");
  await check("← narrows by 8px", async () => Math.abs(Number(await handle.getAttribute("aria-valuenow")) - 192) <= 1);
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowLeft");
  await check("← stops at 168 and does not collapse", async () => (await handle.getAttribute("aria-valuenow")) === "168" && (await width()) === 168);
  for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight");
  await check("→ stops at 216", async () => (await handle.getAttribute("aria-valuenow")) === "216" && (await width()) === 216);
  {
    const samples = sampleWidths(page, 700);
    await page.keyboard.press("ArrowLeft");
    const widths = await samples;
    await check("A keyboard step changes the width in one frame", async () => widths.at(-1) === 208 && widths.every((w) => w === 216 || w === 208));
  }
  await page.locator("body").click({ position: { x: 700, y: 5 } });
  await check("Tab reaches the handle from the page", async () => {
    await page.keyboard.press("Tab");
    return handle.evaluate((el) => el === document.activeElement);
  }, { timeout: 30_000 });

  await step("Double-click the edge: back to 216px, also from the rail");
  await drag((await aside.boundingBox())!.x + 180);
  await handle.dblclick();
  await check("Double-click returns to 216px", async () => (await width()) === 216);
  await check("216 is saved", async () => (await storedWidth()) === "216");
  await toggle.click();
  await check("On the rail", isRail);
  await handle.dblclick();
  await check("Double-click on the rail expands to 216px", async () => (await width()) === 216);

  await step("Link panel (FAC-578, FAC-604): it animates in 150ms, follows its own edge with no transition, and stays put while the sidebar is dragged");
  await page.getByText("gone.qa.example").first().click();
  const panelHandle = page.getByRole("separator", { name: "Resize inspector" });
  const panel = panelHandle.locator("..");
  const panelState = () =>
    panel.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { left: Math.round(el.getBoundingClientRect().left), width: Math.round(el.getBoundingClientRect().width), transition: cs.transitionProperty, transitionMs: cs.transitionDuration, animation: cs.animationName, animationMs: cs.animationDuration };
    });
  await check("The panel is open", () => panelHandle.isVisible());
  await check("Opening it animates in 150ms", async () => {
    const p = await panel.evaluate((el) => ({ name: getComputedStyle(el).animationName, ms: getComputedStyle(el).animationDuration }));
    return p.name !== "none" && p.ms === "0.15s";
  });
  await check("At rest its width keeps a 150ms transition", async () => (await panelState()).transitionMs === "0.15s" && (await panelState()).transition !== "none");
  await check("The opening animation has finished", () => panel.evaluate((el) => el.getAnimations().every((a) => a.playState === "finished")));
  {
    const box = (await panelHandle.boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    const lag: number[] = [];
    for (const x of [940, 900, 860, 900, 930, 880]) {
      await page.mouse.move(x, y);
      // Two frames later the panel's edge must be at the pointer.
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      lag.push(Math.abs((await panelState()).left - x));
    }
    await note("panel-edge-lag-px", lag);
    await check("Dragging its own edge turns the transition off", async () => (await panelState()).transition === "none");
    await check("Its edge is within 1px of the pointer, frame after frame", async () => lag.every((d) => d <= 1));
    await page.mouse.up();
  }
  await check("Released, the transition is back to 150ms", async () => (await panelState()).transitionMs === "0.15s" && (await panelState()).transition !== "none");
  {
    const before = await panelState();
    const frames = page.evaluate(
      () =>
        new Promise<number[]>((resolve) => {
          const panelEl = document.querySelectorAll("aside")[1]!;
          const out: number[] = [];
          const t0 = performance.now();
          const tick = () => {
            out.push(Math.round(panelEl.getBoundingClientRect().left));
            if (performance.now() - t0 < 900) requestAnimationFrame(tick);
            else resolve(out);
          };
          tick();
        }),
    );
    await drag((await aside.boundingBox())!.x + 180);
    await drag((await aside.boundingBox())!.x + 216);
    const lefts = await frames;
    await check("The panel does not move while the sidebar edge is dragged", async () => lefts.every((l) => l === before.left));
  }
  await check("The sidebar edge is dragged back to 216", async () => (await width()) === 216);
  await page.getByRole("button", { name: "Close inspector" }).click();
  await check("Closing the panel removes it", async () => (await panelHandle.count()) === 0);
  await shot("14-link-panel-open");

  await step("Reload keeps both states");
  await drag((await aside.boundingBox())!.x + 184);
  await page.reload();
  await check("Expanded: still 184px after a reload", async () => Math.abs((await width()) - 184) <= 1);
  await check("aria-valuenow is 184", async () => Math.abs(Number(await handle.getAttribute("aria-valuenow")) - 184) <= 1);
  await toggle.click();
  await check("Rail", isRail);
  await page.reload();
  await check("Rail: still the rail after a reload", isRail);
  await check("The rail is not animated on load", async () => (await sampleWidths(page, 200)).every((w) => w === 48));
  await shot("11-rail-after-reload");
  await toggle.click();
  await check("Expanding after the reload returns to 184px", async () => Math.abs((await width()) - 184) <= 1);

  await step("A stored \"closed\" from before the rail migrates to the rail; garbage width falls back to 216");
  await page.evaluate(() => {
    localStorage.setItem("linklog.sidebar", "closed");
    localStorage.setItem("linklog.sidebar.width", "wide");
  });
  await page.reload();
  await check("closed is the rail", isRail);
  await check("It is stored as rail now", async () => (await storedMode()) === "rail");
  await toggle.click();
  await check("Expanded garbage width is 216px", async () => (await width()) === 216);

  await step("Reduced motion: the width does not animate");
  await page.emulateMedia({ reducedMotion: "reduce" });
  {
    const samples = sampleWidths(page, 500);
    await toggle.click();
    const widths = await samples;
    await check("Collapsing jumps straight to 48px", async () => widths.at(-1) === 48 && widths.every((w) => w === 48 || w === 216));
  }
  {
    const samples = sampleWidths(page, 500);
    await toggle.click();
    const widths = await samples;
    await check("Expanding jumps straight to 216px", async () => widths.at(-1) === 216 && widths.every((w) => w === 48 || w === 216));
  }
  await page.emulateMedia({ reducedMotion: "no-preference" });

  await step("Tablet (900px) behaves like desktop");
  await page.setViewportSize({ width: 900, height: 820 });
  await page.reload();
  await check("Handle is there", () => handle.isVisible());
  await drag(30);
  await check("Collapses to the rail", isRail);
  await check("Icons still navigate", async () => {
    await railButton(/^Untagged/).click();
    return (await title()).startsWith("Untagged");
  });
  await shot("12-tablet-900-rail");
  await toggle.click();
  await check("Expands again", async () => (await width()) >= 168);
  await shot("13-tablet-900-expanded");

  await step("Browser mode: the lens row keeps its switch and truncates only the name");
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.evaluate((protocol) => {
    localStorage.setItem("linklog.sidebar", "open");
    localStorage.setItem("linklog.sidebar.width", "168");
    sessionStorage.setItem("fakeBridge", "1");
    sessionStorage.setItem("fakeProtocol", String(protocol));
  }, PROTOCOL_VERSION);
  await page.addInitScript(fakeBridge);
  await page.reload();
  await check("Sidebar is 168px", async () => (await width()) === 168);
  await aside.getByRole("button", { name: /^Browser/ }).click();
  const lensRow = aside.getByRole("button", { name: new RegExp(`^${browserLens}`) });
  await check("The browser lens row is listed", () => lensRow.isVisible());
  await check("Its name is truncated", async () => (await aside.getByText(browserLens, { exact: true }).evaluate((el) => el.scrollWidth > el.clientWidth)) === true);
  await check("The switch is whole: 24px wide and inside the sidebar", async () => {
    const sw = (await lensRow.locator("span[aria-hidden]").last().boundingBox())!;
    const edge = (await aside.boundingBox())!.x + 168;
    return Math.round(sw.width) === 24 && sw.x + sw.width <= edge;
  });
  await lensRow.hover();
  await waitTip(browserLens);
  await shot("14-browser-lens-168");
  await noTip();
  await toggle.click().catch(() => page.keyboard.press("Control+Backslash"));
  await check("Browser mode collapses to the rail too", isRail);
  await check("The rail keeps the views, Activity and the account", async () =>
    (await railButton(/^All links/).isVisible()) && (await railButton(/^Activity/).isVisible()) && (await railButton(/^demo-a@/).isVisible()));
  await check("The rail shows no library tags or lenses in Browser mode", async () => (await railButton(new RegExp(`^${shortTag}`)).count()) === 0);
  await shot("15-browser-rail");

  await step("Browser rail: groups are colour dots, lenses are toggle icons, the row menus stay in the expanded sidebar");
  const rows = () => page.locator("[data-tab-id]").evaluateAll((els) => els.map((el) => el.textContent ?? ""));
  const research = railButton(/^Research, 3$/);
  const untitled = railButton(/^Unnamed group, 1$/);
  const ungrouped = railButton(/^Ungrouped, 2$/);
  const lensIcon = railButton(new RegExp(`^${browserLens}$`));
  const stored = () => page.evaluate(() => localStorage.getItem("linklog.browser.activeLenses") ?? "[]");
  await check("The window's six tabs are listed", async () => (await rows()).length === 6);
  await check("Each group is a button named with its tab count, and Ungrouped follows", async () =>
    (await research.isVisible()) && (await untitled.isVisible()) && (await ungrouped.isVisible()));
  await check("The group dot has the group's colour (blue, then red)", async () => {
    const dot = (b: typeof research) => b.locator("span[aria-hidden]").evaluate((el) => getComputedStyle(el).backgroundColor);
    const [blue, red] = [await dot(research), await dot(untitled)];
    return blue !== red && blue !== "rgba(0, 0, 0, 0)" && red !== "rgba(0, 0, 0, 0)";
  });
  await check("The browser lens is an icon button, not pressed yet", async () => (await lensIcon.getAttribute("aria-pressed")) === "false");
  await check("Library lenses and tags stay off the rail", async () => (await railButton(new RegExp(`^${lensName}`)).count()) === 0);
  await check("Rows have no menus and the rail has no create buttons", async () =>
    (await aside.getByRole("button", { name: /options for|^New (group|browser lens)/ }).count()) === 0);
  await check("Every button on the Browser rail has an accessible name", async () =>
    (await aside.getByRole("button").evaluateAll((els) => els.every((el) => (el.getAttribute("aria-label") ?? "").length > 0))) === true);

  await step("Hover and focus show a group's name and its tab count");
  await research.hover();
  await waitTip("Research");
  await check("The tooltip carries the count: 3", () => tip.filter({ hasText: /Research\s*3/ }).first().isVisible());
  await shot("17-browser-rail-group-tooltip");
  await noTip();
  await untitled.focus();
  await waitTip("Unnamed group");
  await check("Focus shows the count too: 1", () => tip.filter({ hasText: /Unnamed group\s*1/ }).first().isVisible());
  await noTip();

  await step("A group dot toggles the filter; the expanded sidebar shows the same state");
  await research.click();
  await check("The dot is pressed", async () => (await research.getAttribute("aria-pressed")) === "true");
  await check("Only the group's three tabs are listed", async () => (await rows()).length === 3 && (await rows()).every((r) => r.includes("Research")));
  await shot("18-browser-rail-group-filter");
  await untitled.click();
  await check("A second dot adds to the filter: four tabs", async () => (await rows()).length === 4);
  await untitled.click();
  await research.click();
  await check("Clicking again turns the filter off", async () => (await research.getAttribute("aria-pressed")) === "false" && (await rows()).length === 6);
  await ungrouped.click();
  await check("Ungrouped filters to the two loose tabs", async () => (await rows()).length === 2 && (await ungrouped.getAttribute("aria-pressed")) === "true");
  await ungrouped.click();
  await research.click();

  await step("A lens icon toggles the lens");
  await lensIcon.hover();
  await waitTip(browserLens);
  await noTip();
  await lensIcon.click();
  await check("The icon is pressed", async () => (await lensIcon.getAttribute("aria-pressed")) === "true");
  await check("The lens is on: it is stored as active", async () => (await stored()).length > 2);
  await shot("19-browser-rail-lens-on");

  await step("Expand back: the sidebar shows the same filter and lens state");
  await toggle.click();
  await check("Expanded", async () => (await width()) === 168);
  await check("The Research row is active", async () => (await aside.getByRole("button", { name: /^Research/ }).getAttribute("data-active")) === "true");
  await check("The lens row is pressed", async () => (await aside.getByRole("button", { name: new RegExp(`^${browserLens}`) }).getAttribute("aria-pressed")) === "true");
  await shot("20-browser-expanded-same-state");
  await toggle.click();
  await check("Back on the rail", isRail);
  await check("The rail still shows both", async () =>
    (await research.getAttribute("aria-pressed")) === "true" && (await lensIcon.getAttribute("aria-pressed")) === "true");
  await lensIcon.click();
  await research.click();
  await check("Lens off again", async () => (await lensIcon.getAttribute("aria-pressed")) === "false" && (await stored()) === "[]");
  await check("Filter off again", async () => (await research.getAttribute("aria-pressed")) === "false");

  await step("Browser rail at tablet width (900px)");
  await page.setViewportSize({ width: 900, height: 820 });
  await check("Still the rail, with the group dots", async () => (await width()) === 48 && (await research.isVisible()));
  // The pointer is still over the dot from the last click; a tooltip opens on a pointer move, so leave first.
  await page.mouse.move(700, 400, { steps: 4 });
  await research.hover();
  await waitTip("Research");
  await shot("21-browser-rail-tablet-900");
  await noTip();
  await page.setViewportSize({ width: 1280, height: 820 });
  await railButton(/^All links/).click();
  await check("The All links icon leaves Browser mode", async () => (await title()).startsWith("All links"));

  await step("Active vs hover: the active rail item has a 1px ring and a foreground icon, hover has neither (FAC-581)");
  {
    // Computed style of a rail button and its icon, with var(--x) colours resolved the way the page resolves them.
    const look = (b: ReturnType<typeof railButton>) =>
      b.evaluate((el) => {
        const probe = (color: string) => {
          const p = document.createElement("i");
          p.style.background = color;
          p.style.color = color;
          document.body.append(p);
          const cs = getComputedStyle(p);
          const out = { bg: cs.backgroundColor, fg: cs.color };
          p.remove();
          return out;
        };
        const cs = getComputedStyle(el);
        const icon = el.querySelector("svg, span[aria-hidden]");
        return {
          bg: cs.backgroundColor,
          shadow: cs.boxShadow,
          iconColor: icon ? getComputedStyle(icon).color : null,
          // Tailwind's ring-foreground/20: the foreground colour mixed to 20% opacity.
          ringColor: probe("color-mix(in oklab, var(--foreground) 20%, transparent)").bg,
          foreground: probe("var(--foreground)").fg,
          muted: probe("var(--muted-foreground)").fg,
          accent: probe("var(--accent)").bg,
        };
      });
    const ring = (s: { shadow: string; ringColor: string }) => s.shadow.includes("inset") && s.shadow.includes(s.ringColor) && /\b1px\b/.test(s.shadow) && !/\b[2-9]px\b/.test(s.shadow.replace(/rgba?\([^)]*\)/g, ""));
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.evaluate(() => {
      localStorage.setItem("linklog.sidebar", "rail");
      sessionStorage.removeItem("fakeBridge");
    });
    await page.reload();
    await check("Rail", isRail);
    const allLinks = railButton(/^All links/);
    const untagged = railButton(/^Untagged/);
    await page.mouse.move(700, 400, { steps: 3 });
    const active = await look(allLinks);
    await check("Library rail: the active item keeps the accent background", async () => active.bg === active.accent);
    await check("Library rail: the active item has a 1px inset ring, foreground at 20%", async () => ring(active));
    await check("Library rail: the active item's icon is the foreground colour", async () => active.iconColor === active.foreground);
    await untagged.hover();
    // A hovered ghost button tints with the accent (half strength in dark mode) and fades in, so poll until it has.
    await check("Library rail: a hovered item has an accent background and no ring", async () => {
      const h = await look(untagged);
      return h.bg !== "rgba(0, 0, 0, 0)" && !ring(h);
    });
    await check("Library rail: a hovered icon stays muted-foreground; an idle one is too", async () => {
      const h = await look(untagged);
      await page.mouse.move(700, 400, { steps: 3 });
      const idle = await look(untagged);
      await untagged.hover();
      return h.iconColor === h.muted && idle.iconColor === idle.muted && active.iconColor !== h.iconColor;
    });
    await check("Library rail: active and hovered differ", async () => ring(active) && !ring(await look(untagged)));
    await shot("22-rail-active-vs-hover");
    await page.mouse.move(700, 400, { steps: 3 });
    await page.evaluate((protocol) => {
      sessionStorage.setItem("fakeBridge", "1");
      sessionStorage.setItem("fakeProtocol", String(protocol));
    }, PROTOCOL_VERSION);
    await page.reload();
    await railButton(/^Browser/).click();
    const group = railButton(/^Research, 3$/);
    const other = railButton(/^Unnamed group, 1$/);
    await group.click();
    await other.hover();
    await check("Browser mode: the active group has a 1px inset ring, foreground at 20%", async () => ring(await look(group)));
    await check("Browser mode: a hovered group has an accent background and no ring", async () => {
      const h = await look(other);
      return h.bg !== "rgba(0, 0, 0, 0)" && !ring(h);
    });
    await check("Browser mode: the active group is pressed, the hovered one is not", async () =>
      (await group.getAttribute("aria-pressed")) === "true" && (await other.getAttribute("aria-pressed")) === "false");
    const dot = (b: typeof group) => b.locator("span[aria-hidden]").evaluate((el) => getComputedStyle(el).backgroundColor);
    await check("Browser mode: the colour dots keep their colour, active, hovered or idle", async () => {
      const [on, hover] = [await dot(group), await dot(other)];
      await group.click();
      await page.mouse.move(700, 400, { steps: 3 });
      const off = await dot(group);
      const idle = await dot(other);
      await group.click();
      await other.hover();
      return on === off && hover === idle;
    });
    await shot("23-browser-rail-active-vs-hover");
    await group.click();
    await page.mouse.move(700, 400, { steps: 3 });
    await railButton(/^All links/).click();
  }

  await step("Scroll fade: 24 tags at 900×560 fade the middle's bottom, then both edges, then the top (FAC-581)");
  {
    await page.evaluate(() => sessionStorage.removeItem("fakeBridge"));
    for (let i = 1; i <= 24; i++) await api.ensure("/tags", { name: `qa-fade-${String(i).padStart(2, "0")}` });
    await page.setViewportSize({ width: 900, height: 560 });
    await page.reload();
    // The sidebar is drawn before the library answers; measure the middle once its 24 tags are in it.
    await page.locator("aside").first().getByRole("button", { name: /qa-fade-24/ }).first().waitFor({ state: "attached", timeout: 30_000 });
    const mid = () => page.locator("aside").first().locator("[data-scroll-fade]");
    // The 16px fade is a mask on the scroller: the colour stop is 16px in from the edge while there is more to scroll that way.
    const fade = () =>
      mid().evaluate((el) => {
        const mask = getComputedStyle(el).maskImage;
        const topPx = Number(/rgb\(0, 0, 0\) (\d+(?:\.\d+)?)px/.exec(mask)?.[1] ?? 0);
        const bottomPx = Number(/calc\(100% - (\d+(?:\.\d+)?)px\)/.exec(mask)?.[1] ?? 0);
        return {
          top: el.scrollTop,
          more: el.scrollHeight - el.clientHeight - el.scrollTop,
          mask,
          topPx,
          bottomPx,
          scrolls: el.scrollHeight > el.clientHeight,
        };
      });
    const scrollTo = (where: "top" | "bottom" | number) =>
      mid().evaluate((el, w) => {
        el.scrollTop = w === "top" ? 0 : w === "bottom" ? el.scrollHeight : w;
      }, where);
    const settle = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const regions = [
      ["Rail", async () => { if (!(await isRail())) await toggle.click(); await check("Rail", isRail); }],
      ["Expanded sidebar", async () => { if (await isRail()) await toggle.click(); await check("Expanded", async () => (await width()) >= 168); }],
    ] as const;
    for (const [name, open] of regions) {
      await open();
      await scrollTo("top");
      await settle();
      const atTop = await fade();
      await check(`${name}: the middle scrolls at 900×560`, async () => atTop.scrolls);
      await check(`${name}: at the top only the bottom edge fades`, async () => atTop.topPx === 0 && atTop.bottomPx === 16);
      await check(`${name}: scroll-padding-block is 16px, so a focused item never lands under the fade`, async () =>
        mid().evaluate((el) => {
          const cs = getComputedStyle(el);
          return cs.scrollPaddingTop === "16px" && cs.scrollPaddingBottom === "16px";
        }));
      await shot(`24-${name === "Rail" ? "rail" : "sidebar"}-fade-bottom`);
      await scrollTo(40);
      await settle();
      const between = await fade();
      await check(`${name}: scrolled partway both edges fade`, async () => between.topPx === 16 && between.bottomPx === 16);
      await shot(`25-${name === "Rail" ? "rail" : "sidebar"}-fade-both`);
      await scrollTo("bottom");
      await settle();
      const atEnd = await fade();
      await check(`${name}: at the end the bottom fade is gone and the top one shows`, async () => atEnd.more <= 1 && atEnd.topPx === 16 && atEnd.bottomPx === 0);
      await shot(`26-${name === "Rail" ? "rail" : "sidebar"}-fade-top`);
      await scrollTo("top");
    }
    await page.setViewportSize({ width: 1280, height: 1400 });
    await settle();
    const roomy = await fade();
    await check("With room for everything there is no fade", async () => !roomy.scrolls && roomy.topPx === 0 && roomy.bottomPx === 0);
    await page.setViewportSize({ width: 1280, height: 820 });
  }

  await step("Phone width (390px): no handle and no rail, the Sheet still shows the full sidebar");
  await page.evaluate(() => {
    localStorage.setItem("linklog.sidebar", "rail");
    sessionStorage.removeItem("fakeBridge");
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await check("No handle", async () => (await handle.count()) === 0);
  await check("No sidebar column", async () => (await page.locator("aside").count()) === 0);
  await page.getByRole("button", { name: "Toggle sidebar" }).click();
  const menu = page.getByRole("dialog", { name: "Menu" });
  await check("The Sheet opens with the full sidebar", () => menu.getByRole("button", { name: /All links/ }).isVisible());
  await check("The Sheet shows labels, not the rail", () => menu.getByText("All links", { exact: true }).isVisible());
  await check("The Sheet has no handle", async () => (await menu.getByRole("separator").count()) === 0);
  await check("The Sheet finished sliding in", async () => (await menu.boundingBox())?.x === 0);
  await shot("16-mobile-390");
  await check("No page errors", () => errors.length === 0, { timeout: 1000 });
}) satisfies Journey;
