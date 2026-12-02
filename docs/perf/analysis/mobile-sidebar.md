## mobile-sidebar.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 5140 | 390 | 2005 |
| Scripting: function calls | 2868 | 345 | 1829 |
| Scripting: event handlers | 2869 | 73 | 1833 |
| Scripting: timers and frames | 1903 | 185 | 1832 |
| Rendering: style recalculation | 905 | 24 | 439 |
| Rendering: layout | 839 | 11 | 411 |
| Rendering: pre-paint and layerize | 303 | 205 | 76 |
| Painting | 53 | 26 | 9 |
| Compositing commit | 57 | 110 | 10 |
| Garbage collection | 94 | 12 | 19 |

Long tasks (≥ 50 ms): 4, total blocking 4587 ms. Longest: 2005 ms at 1336 ms, 1396 ms at 4744 ms, 875 ms at 1 ms, 511 ms at 6204 ms.

CPU profile: 1 profile(s), 5170 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 454 | Y src/components/FadeScroll.tsx:13 |
| 446 | focus |
| 105 | (garbage collector) |
| 77 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 74 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 60 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 59 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:170 |
| 56 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |
| 49 | wE node_modules/react-dom/cjs/react-dom-client.production.js:9962 |
| 46 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 46 | xU node_modules/react-dom/cjs/react-dom-client.production.js:4627 |
| 45 | YC node_modules/@radix-ui/react-slot/dist/index.mjs:81 |
| 40 | EC node_modules/@radix-ui/react-presence/dist/index.mjs:28 |
| 38 | oT node_modules/react-dom/cjs/react-dom-client.production.js:7768 |
| 38 | yT node_modules/react-dom/cjs/react-dom-client.production.js:5454 |

| Self time by package | ms |
|---|---:|
| react-dom | 850 |
| (browser, GC, native) | 700 |
| src/ (app code) | 557 |
| @radix-ui/react-tooltip | 125 |
| @radix-ui/react-slot | 116 |
| @radix-ui/react-context | 110 |
| @radix-ui/react-presence | 77 |
| lucide-react | 72 |
| react | 63 |
| @radix-ui/react-popper | 36 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 454 | Y src/components/FadeScroll.tsx:13 |
| 446 | (anonymous) src/components/FadeScroll.tsx:10 |
| 36 | Tv src/components/LinkRow.tsx:41 |
| 22 | (anonymous) src/components/ui/button.tsx:47 |
| 17 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 13 | N8 src/components/TagChip.tsx:21 |
| 12 | ah src/components/Sidebar.tsx:83 |
| 11 | xN src/lib/tags.ts:8 |
| 11 | _7 src/lib/youtube.ts:14 |
| 10 | n5 src/components/ui/checkbox.tsx:8 |
| 9 | i src/lib/utils.ts:4 |
| 9 | EW src/lib/usePaintSelection.ts:18 |
| 8 | (anonymous) src/components/Sidebar.tsx:213 |
| 7 | tag src/components/Sidebar.tsx:62 |
| 6 | E0 src/components/ui/tooltip.tsx:32 |
