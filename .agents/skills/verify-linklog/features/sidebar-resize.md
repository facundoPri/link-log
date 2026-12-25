# Navigation sidebar: resize and icon rail

On a window at least 768 px wide the user drags the sidebar's right edge between 168 and 216 px. A drag below 120 px collapses it to a 48 px icon rail (the edge turns red while held). The rail shows the logo, the views, tags as colour dots, lenses with their icons, Activity (a spinner while a batch runs, a red dot while a failure is open) and the account, each with a name tooltip to the right. The toolbar toggle, ⌘\ (Ctrl+\), Enter or → on the handle, or a drag to the right past 120 px expand it to the last width. Hiding the sidebar completely is gone on desktop. Below 768 px nothing changes: no handle, a Sheet with the full sidebar.

## Sub-features

- `sidebar-resize` 168–216 px by drag, ← → in 8 px steps, double-click to 216, width in `localStorage["linklog.sidebar.width"]` (junk gives 216).
- `sidebar-rail` the mode in `localStorage["linklog.sidebar"]` (`open` or `rail`; the old `closed` is the rail), every rail control has an aria-label, creating (New tag, New lens, New group) is hidden in the rail, each icon opens the same view or filter as its row, the account opens the same menu.
- `sidebar-handle` 1 px line like the border at rest, 3 px ring colour on hover, focus or drag, 9 px grab area on the border, `col-resize`.
- `sidebar-motion` the width changes in one frame for toggle, ⌘\, double-click, keys and rail changes (FAC-604); the content fades in over 150 ms with `--ease-out-strong` (labels also slide in from the rail side on expand), and not while dragging or with reduced motion.
- `sidebar-truncation-tip` a label that is cut off (scrollWidth > clientWidth) shows its full text in a tooltip to the right on hover or focus; labels that fit show none. Browser mode's lens row keeps its switch whole.

## Proven by

`journeys/sidebar-resize.ts` at 1280, 900 and 390 px, with a scripted stand-in for the extension bridge to reach Browser mode. The Browser rail (groups as icons) is FAC-561 S3 and not covered.
