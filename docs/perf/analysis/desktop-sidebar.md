## desktop-sidebar.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 823 | 200 | 241 |
| Scripting: function calls | 483 | 6182 | 230 |
| Scripting: event handlers | 488 | 14 | 241 |
| Scripting: timers and frames | 448 | 83 | 231 |
| Rendering: style recalculation | 3 | 6 | 1 |
| Rendering: layout | 38 | 4 | 18 |
| Rendering: pre-paint and layerize | 46 | 102 | 18 |
| Painting | 11 | 14 | 3 |
| Compositing commit | 15 | 57 | 4 |
| Garbage collection | 42 | 11 | 4 |

Long tasks (≥ 50 ms): 3, total blocking 526 ms. Longest: 241 ms at 1709 ms, 225 ms at 532 ms, 209 ms at 4 ms.

CPU profile: 1 profile(s), 827 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 43 | (garbage collector) |
| 25 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 21 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 16 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 15 | FD node_modules/react-dom/cjs/react-dom-client.production.js:6425 |
| 15 | oT node_modules/react-dom/cjs/react-dom-client.production.js:7768 |
| 13 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |
| 12 | wE node_modules/react-dom/cjs/react-dom-client.production.js:9962 |
| 11 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 10 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:170 |
| 9 | xU node_modules/react-dom/cjs/react-dom-client.production.js:4627 |
| 9 | EC node_modules/@radix-ui/react-presence/dist/index.mjs:28 |
| 9 | oP node_modules/lucide-react/dist/esm/shared/src/build/buildLucideIconNode.mjs:14 |
| 9 | querySelectorAll |
| 9 | yT node_modules/react-dom/cjs/react-dom-client.production.js:5454 |

| Self time by package | ms |
|---|---:|
| react-dom | 197 |
| (browser, GC, native) | 69 |
| @radix-ui/react-tooltip | 26 |
| @radix-ui/react-slot | 25 |
| src/ (app code) | 24 |
| @radix-ui/react-context | 21 |
| lucide-react | 19 |
| react | 13 |
| @radix-ui/react-presence | 12 |
| @radix-ui/react-popper | 9 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 9 | Tv src/components/LinkRow.tsx:41 |
| 8 | (anonymous) src/components/SelectionSurface.tsx:157 |
| 8 | b src/components/SelectionSurface.tsx:181 |
| 7 | EX src/lib/overlay.ts:4 |
| 6 | (anonymous) src/components/ui/button.tsx:47 |
| 4 | Y src/components/FadeScroll.tsx:13 |
| 4 | (anonymous) src/components/FadeScroll.tsx:10 |
| 4 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 3 | _7 src/lib/youtube.ts:14 |
| 2 | E0 src/components/ui/tooltip.tsx:32 |
| 2 | N8 src/components/TagChip.tsx:21 |
| 2 | EW src/lib/usePaintSelection.ts:18 |
| 2 | n5 src/components/ui/checkbox.tsx:8 |
| 2 | tag src/components/Sidebar.tsx:62 |
| 1 | h4 src/components/TagChip.tsx:11 |
