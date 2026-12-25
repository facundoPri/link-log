# Motion

How the app moves, and what must stay still. The bar (FAC-604): the same or a better experience, faster. Every `animate-in` uses `--ease-out-strong`, and exits are shorter than entrances.

## Sub-features

- `motion-sidebar` the desktop sidebar changes width in one frame (one layout per toggle, no frame over 50 ms on the perf seed). Its content fades in over 150 ms; expanding also slides the labels in 8 px from the rail side. Not while dragging or under reduced motion.
- `motion-sheet` the mobile sidebar, the narrow link panel and Activity (a sheet under 1100 px) open in 300 ms and close in 200 ms on `--ease-drawer` (`cubic-bezier(0.32, 0.72, 0, 1)`).
- `motion-palette` ⌘K opens and closes in the key press's own frame: no animation on the content or the overlay.
- `motion-popups` dialogs open in 200 ms and close in 150 ms, menus and popovers slide 4 px, the selection bar and the link panel take 150 ms, the result card 200 ms, all on `--ease-out-strong`.
- `motion-tooltip` the first tooltip (`delayed-open`) animates 150 ms with a 4 px slide; the next ones across the rail or a toolbar (`instant-open`) appear with no animation.
- `motion-button` a Button transitions `scale`, so the 150 ms press comes back; the resize handle's line scales instead of animating `left` and `width`.
- `motion-reduced` under `prefers-reduced-motion` pulses and skeletons play once, spinners keep turning at 1 s, `scroll-behavior` is auto, and the Inspector's jump to a media section scrolls with `behavior: "auto"` (a unit test; the journey has no content with media).

## Proven by

`journeys/motion.ts` at 1280 and 390 px. `MOTION_BASELINE=1` records the numbers without the final checks, for a run on a commit before the fixes. The numbers are in `motion-metrics.json`.
