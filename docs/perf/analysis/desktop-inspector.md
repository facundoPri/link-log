## desktop-inspector.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 6919 | 6721 | 729 |
| Scripting: function calls | 4465 | 2317 | 706 |
| Scripting: event handlers | 4365 | 273 | 711 |
| Scripting: timers and frames | 4528 | 342 | 707 |
| Rendering: style recalculation | 1518 | 52 | 143 |
| Rendering: layout | 541 | 33 | 115 |
| Rendering: pre-paint and layerize | 327 | 389 | 21 |
| Painting | 168 | 84 | 5 |
| Compositing commit | 89 | 97 | 6 |
| Garbage collection | 365 | 81 | 9 |

Long tasks (≥ 50 ms): 18, total blocking 5255 ms. Longest: 729 ms at 10680 ms, 711 ms at 12242 ms, 647 ms at 2779 ms, 613 ms at 8650 ms, 610 ms at 6699 ms.

CPU profile: 1 profile(s), 6916 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 770 | uP node_modules/sonner/dist/index.mjs:889 |
| 372 | (garbage collector) |
| 159 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 153 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 141 | FD node_modules/react-dom/cjs/react-dom-client.production.js:6425 |
| 100 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |
| 100 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 96 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 95 | query |
| 87 | YC node_modules/@radix-ui/react-slot/dist/index.mjs:81 |
| 82 | oT node_modules/react-dom/cjs/react-dom-client.production.js:7768 |
| 82 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:170 |
| 74 | EC node_modules/@radix-ui/react-presence/dist/index.mjs:28 |
| 64 | uf.cloneElement node_modules/react/cjs/react.production.js:413 |
| 64 | yT node_modules/react-dom/cjs/react-dom-client.production.js:5454 |

| Self time by package | ms |
|---|---:|
| react-dom | 1580 |
| sonner | 770 |
| (browser, GC, native) | 686 |
| @radix-ui/react-context | 201 |
| @radix-ui/react-slot | 197 |
| @radix-ui/react-tooltip | 191 |
| src/ (app code) | 182 |
| @radix-ui/react-presence | 133 |
| react | 124 |
| lucide-react | 121 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 76 | Tv src/components/LinkRow.tsx:41 |
| 40 | (anonymous) src/components/ui/button.tsx:47 |
| 28 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 23 | _7 src/lib/youtube.ts:14 |
| 21 | N8 src/components/TagChip.tsx:21 |
| 20 | ah src/components/Sidebar.tsx:83 |
| 16 | i src/lib/utils.ts:4 |
| 14 | EW src/lib/usePaintSelection.ts:18 |
| 13 | E0 src/components/ui/tooltip.tsx:32 |
| 13 | tag src/components/Sidebar.tsx:62 |
| 13 | (anonymous) src/components/Sidebar.tsx:213 |
| 11 | xN src/lib/tags.ts:8 |
| 10 | n5 src/components/ui/checkbox.tsx:8 |
| 9 | nj src/components/Inspector.tsx:107 |
| 7 | Om src/App.tsx:94 |
