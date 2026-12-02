## mobile-filters.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 16353 | 10102 | 3126 |
| Scripting: function calls | 10574 | 9971 | 2605 |
| Scripting: event handlers | 10562 | 3295 | 2611 |
| Scripting: timers and frames | 10419 | 349 | 2611 |
| Rendering: style recalculation | 1581 | 312 | 398 |
| Rendering: layout | 4307 | 88 | 719 |
| Rendering: pre-paint and layerize | 1110 | 953 | 110 |
| Painting | 296 | 164 | 12 |
| Compositing commit | 277 | 229 | 10 |
| Garbage collection | 324 | 44 | 18 |

Long tasks (≥ 50 ms): 19, total blocking 13558 ms. Longest: 3126 ms at 16177 ms, 2570 ms at 6659 ms, 1958 ms at 1279 ms, 1956 ms at 10215 ms, 870 ms at 1 ms.

CPU profile: 1 profile(s), 16361 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 1311 | s3 node_modules/@radix-ui/react-presence/dist/index.mjs:168 |
| 1212 | Y src/components/FadeScroll.tsx:13 |
| 1021 | focus |
| 391 | (garbage collector) |
| 189 | setAttribute |
| 181 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 178 | wE node_modules/react-dom/cjs/react-dom-client.production.js:9962 |
| 170 | xU node_modules/react-dom/cjs/react-dom-client.production.js:4627 |
| 169 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 163 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 156 | YC node_modules/@radix-ui/react-slot/dist/index.mjs:81 |
| 155 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 140 | query |
| 133 | removeChild |
| 130 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |

| Self time by package | ms |
|---|---:|
| react-dom | 3088 |
| (browser, GC, native) | 2528 |
| src/ (app code) | 1507 |
| @radix-ui/react-presence | 1490 |
| @radix-ui/react-slot | 359 |
| @radix-ui/react-context | 359 |
| @radix-ui/react-tooltip | 280 |
| react | 210 |
| lucide-react | 166 |
| @radix-ui/react-checkbox | 117 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 1212 | Y src/components/FadeScroll.tsx:13 |
| 1172 | (anonymous) src/components/FadeScroll.tsx:10 |
| 110 | Tv src/components/LinkRow.tsx:41 |
| 72 | (anonymous) src/components/ui/button.tsx:47 |
| 48 | ah src/components/Sidebar.tsx:83 |
| 47 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 43 | i src/lib/utils.ts:4 |
| 38 | N8 src/components/TagChip.tsx:21 |
| 29 | (anonymous) src/components/Sidebar.tsx:213 |
| 27 | tag src/components/Sidebar.tsx:62 |
| 23 | _7 src/lib/youtube.ts:14 |
| 20 | EW src/lib/usePaintSelection.ts:18 |
| 20 | E0 src/components/ui/tooltip.tsx:32 |
| 16 | (anonymous) src/components/Sidebar.tsx:288 |
| 16 | (anonymous) src/components/Sidebar.tsx:62 |
