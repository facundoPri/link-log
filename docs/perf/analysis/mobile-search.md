## mobile-search.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 9496 | 7468 | 2595 |
| Scripting: function calls | 6774 | 12277 | 1914 |
| Scripting: event handlers | 18689 | 1579 | 2595 |
| Scripting: timers and frames | 24 | 70 | 7 |
| Rendering: style recalculation | 7 | 37 | 1 |
| Rendering: layout | 724 | 26 | 664 |
| Rendering: pre-paint and layerize | 442 | 148 | 102 |
| Painting | 239 | 56 | 11 |
| Compositing commit | 106 | 40 | 12 |
| Garbage collection | 281 | 40 | 19 |

Long tasks (≥ 50 ms): 19, total blocking 7909 ms. Longest: 2595 ms at 8513 ms, 911 ms at 2647 ms, 887 ms at 1638 ms, 857 ms at 1 ms, 544 ms at 3681 ms.

CPU profile: 1 profile(s), 9499 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 328 | (garbage collector) |
| 324 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 244 | FD node_modules/react-dom/cjs/react-dom-client.production.js:6425 |
| 243 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 229 | oT node_modules/react-dom/cjs/react-dom-client.production.js:7768 |
| 211 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 184 | wE node_modules/react-dom/cjs/react-dom-client.production.js:9962 |
| 168 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:170 |
| 167 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 163 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |
| 123 | N1 node_modules/react-dom/cjs/react-dom-client.production.js:14406 |
| 121 | EC node_modules/@radix-ui/react-presence/dist/index.mjs:28 |
| 112 | WY node_modules/react-dom/cjs/react-dom-client.production.js:11830 |
| 107 | m5 node_modules/react-dom/cjs/react-dom-client.production.js:10454 |
| 106 | setAttribute |

| Self time by package | ms |
|---|---:|
| react-dom | 3028 |
| (browser, GC, native) | 973 |
| @radix-ui/react-context | 367 |
| @radix-ui/react-tooltip | 351 |
| src/ (app code) | 341 |
| @radix-ui/react-slot | 340 |
| lucide-react | 209 |
| @radix-ui/react-presence | 195 |
| react | 165 |
| @radix-ui/react-popper | 146 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 126 | Tv src/components/LinkRow.tsx:41 |
| 76 | Om src/App.tsx:94 |
| 66 | b src/components/SelectionSurface.tsx:181 |
| 66 | (anonymous) src/components/SelectionSurface.tsx:157 |
| 64 | EX src/lib/overlay.ts:4 |
| 64 | (anonymous) src/components/ui/button.tsx:47 |
| 59 | (anonymous) src/App.tsx:445 |
| 58 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 54 | (anonymous) src/App.tsx:453 |
| 50 | (anonymous) src/App.tsx:487 |
| 46 | N8 src/components/TagChip.tsx:21 |
| 29 | _7 src/lib/youtube.ts:14 |
| 28 | EW src/lib/usePaintSelection.ts:18 |
| 26 | xN src/lib/tags.ts:8 |
| 22 | n5 src/components/ui/checkbox.tsx:8 |
