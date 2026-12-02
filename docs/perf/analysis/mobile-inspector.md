## mobile-inspector.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 34917 | 2535 | 2564 |
| Scripting: function calls | 24309 | 18001 | 2455 |
| Scripting: event handlers | 23937 | 499 | 2459 |
| Scripting: timers and frames | 24310 | 520 | 2459 |
| Rendering: style recalculation | 2889 | 261 | 447 |
| Rendering: layout | 5309 | 50 | 507 |
| Rendering: pre-paint and layerize | 1553 | 858 | 90 |
| Painting | 493 | 193 | 12 |
| Compositing commit | 759 | 254 | 12 |
| Garbage collection | 944 | 129 | 24 |

Long tasks (≥ 50 ms): 29, total blocking 30020 ms. Longest: 2564 ms at 8518 ms, 2293 ms at 1639 ms, 2274 ms at 22511 ms, 2235 ms at 35564 ms, 2214 ms at 15881 ms.

CPU profile: 1 profile(s), 34910 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 2828 | focus |
| 1043 | (garbage collector) |
| 1021 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 899 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 726 | xU node_modules/react-dom/cjs/react-dom-client.production.js:4627 |
| 595 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 570 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:170 |
| 561 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 555 | query |
| 494 | YC node_modules/@radix-ui/react-slot/dist/index.mjs:81 |
| 473 | FD node_modules/react-dom/cjs/react-dom-client.production.js:6425 |
| 462 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |
| 448 | EC node_modules/@radix-ui/react-presence/dist/index.mjs:28 |
| 427 | uf.cloneElement node_modules/react/cjs/react.production.js:413 |
| 401 | VE node_modules/react-dom/cjs/react-dom-client.production.js:10497 |

| Self time by package | ms |
|---|---:|
| react-dom | 9739 |
| (browser, GC, native) | 5728 |
| @radix-ui/react-context | 1272 |
| @radix-ui/react-slot | 1197 |
| @radix-ui/react-tooltip | 1147 |
| src/ (app code) | 940 |
| react | 822 |
| @radix-ui/react-presence | 734 |
| lucide-react | 699 |
| @radix-ui/react-popper | 476 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 411 | Tv src/components/LinkRow.tsx:41 |
| 229 | (anonymous) src/components/ui/button.tsx:47 |
| 184 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 163 | i src/lib/utils.ts:4 |
| 142 | N8 src/components/TagChip.tsx:21 |
| 113 | _7 src/lib/youtube.ts:14 |
| 89 | EW src/lib/usePaintSelection.ts:18 |
| 83 | xN src/lib/tags.ts:8 |
| 69 | n5 src/components/ui/checkbox.tsx:8 |
| 65 | je src/lib/tags.ts:4 |
| 57 | Ev src/components/LinkRow.tsx:311 |
| 48 | (anonymous) src/components/SelectionSurface.tsx:157 |
| 48 | b src/components/SelectionSurface.tsx:181 |
| 47 | EX src/lib/overlay.ts:4 |
| 43 | E0 src/components/ui/tooltip.tsx:32 |
