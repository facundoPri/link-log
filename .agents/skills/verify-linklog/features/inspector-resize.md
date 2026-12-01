# Link side panel resize

A user opens a link and a side panel (the inspector) shows its details on the right. On a window at least 1100 px wide they widen or narrow it by dragging its left edge. The width stays within 320 px and the smaller of 720 px and 60% of the window, is kept when they open another link and after a reload, and returns to 400 px on a double-click. Under 1100 px the panel is a drawer and has no edge to drag. The Browser view's tab inspector is rendered in the same panel (`src/App.tsx`), but this harness can't drive that view without the extension, so it isn't proven here. Resizing the navigation sidebar is a separate feature, not covered here.

## Sub-features

- `resize-drag` dragging the edge sets the width to the distance from the pointer to the window's right edge, so the edge follows the pointer.
- `resize-limits` the width never goes under 320 px or over `min(720 px, 60% of the window)`, also when the pointer goes past the window edge or the button is released outside the window.
- `resize-persist` the width stays when another link is opened and after a reload (`localStorage["linklog.inspector"]`; a missing or out-of-range value falls back to 400 px).
- `resize-reset` a double-click on the edge sets 400 px and stores it.
- `resize-narrow` under 1100 px the inspector opens as a drawer and has no resize handle.

## How to get to it (user POV)

- Click a link row on a window at least 1100 px wide. The panel opens on the right, with the handle on its left border: hover turns it brand-colored and the cursor becomes a column resize.
- Press on that edge, move the pointer sideways and release. Double-click the edge to reset.

## Driving it with verify.ts

Preconditions:

- The baseline from `README.md`. `journeys/inspector-resize-limits.ts` is the reference: it covers every sub-feature with two `article` fixtures.
- A viewport of at least 1100 px: `page.setViewportSize({ width: 1400, height: 900 })`. The default 1280 px works too (its cap is 720 px, since 60% of 1280 is 768).

- **Open.** Click the row's title (`page.getByText(link.title, { exact: true }).first()`) after its title is in the API. The handle is `page.getByRole("separator", { name: "Resize inspector" })`. Its parent is the panel: read `handle.locator("..").evaluate((el) => el.getBoundingClientRect().width)`. A fresh browser profile starts at 400.
- **Drag.** Take `handle.boundingBox()`, `page.mouse.move(centerX, 450)`, `page.mouse.down()`, `page.mouse.move(targetX, 450, { steps: 20 })`, `page.mouse.up()`. The panel is `1400 - targetX` px wide (`targetX = 900` gives 500).
- **Limits.** Drag to `x = 2`: 720 px on a 1400 px window, 660 px on a 1100 px one. Drag to `x = window.width - 1`: 320 px. Move the pointer to `x = -60` before `mouse.up()`: the drag ends and the width is clamped; `document.body.style.cursor` and `userSelect` are empty again.
- **Persist.** Set a width (for example 520), click the other link's row: the same width shows. Read `localStorage.getItem("linklog.inspector")` back, then `page.reload()` and open a link: the width is unchanged.
- **Reset.** `handle.dblclick()`: 400 px, stored as `"400"`.
- **Narrow.** `page.setViewportSize({ width: 1000, height: 800 })`: `handle.count()` is 0 and the details open in a right-hand drawer.
- **Proof.** `shot` the panel at its widest and narrowest, and read the width back from the DOM and from `localStorage`; the width lives in the browser, not in the API, so `api` has nothing to confirm.

## Gotchas

- Measure the width after it settles (two reads about 120 ms apart that agree), not right after `mouse.up()`.
- Press on the handle, not beside it: a press that misses selects page text, and the next drag then looks broken. Check `document.elementFromPoint(x, y)` is the handle (it carries `aria-label="Resize inspector"`) before `mouse.down()`.
- Pick the 60% cap against the viewport: at 1100 px it is 660 px, so a 720 px expectation fails there.
- The list shrinks as the panel grows. At 1100 px with the panel at 660 px the list column is about 225 px and its toolbar overlaps the panel header; that is the current layout, not a failed drag.
- This journey checks widths and persistence, not smoothness. Whether the edge keeps up with the pointer (long tasks while dragging, content not re-rendered) is a performance claim: FAC-560 (PR #63) has its own journey for it.
- Not covered: a drag interrupted by the OS (Esc, alt-tab), touch, and Safari or Firefox.
