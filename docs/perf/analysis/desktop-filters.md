## desktop-filters.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 3187 | 14749 | 688 |
| Scripting: function calls | 1695 | 6291 | 485 |
| Scripting: event handlers | 1696 | 3059 | 487 |
| Scripting: timers and frames | 1647 | 211 | 486 |
| Rendering: style recalculation | 14 | 94 | 0 |
| Rendering: layout | 666 | 23 | 179 |
| Rendering: pre-paint and layerize | 165 | 400 | 25 |
| Painting | 139 | 127 | 5 |
| Compositing commit | 51 | 94 | 7 |
| Garbage collection | 178 | 41 | 11 |

Long tasks (≥ 50 ms): 7, total blocking 2248 ms. Longest: 688 ms at 3673 ms, 551 ms at 1343 ms, 466 ms at 6013 ms, 458 ms at 4896 ms, 204 ms at 2 ms.

CPU profile: 1 profile(s), 3190 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 236 | (garbage collector) |
| 77 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 57 | oT node_modules/react-dom/cjs/react-dom-client.production.js:7768 |
| 50 | FD node_modules/react-dom/cjs/react-dom-client.production.js:6425 |
| 49 | setAttribute |
| 48 | appendChild |
| 44 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 43 | (anonymous) |
| 42 | elementsFromPoint |
| 39 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 38 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |
| 35 | wE node_modules/react-dom/cjs/react-dom-client.production.js:9962 |
| 34 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:170 |
| 34 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 27 | N1 node_modules/react-dom/cjs/react-dom-client.production.js:14406 |

| Self time by package | ms |
|---|---:|
| react-dom | 693 |
| (browser, GC, native) | 543 |
| @radix-ui/react-tooltip | 78 |
| @radix-ui/react-slot | 77 |
| @radix-ui/react-context | 64 |
| src/ (app code) | 58 |
| react | 44 |
| lucide-react | 44 |
| @radix-ui/react-presence | 41 |
| @radix-ui/react-popper | 28 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 20 | Tv src/components/LinkRow.tsx:41 |
| 17 | (anonymous) src/components/ui/button.tsx:47 |
| 11 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 9 | ah src/components/Sidebar.tsx:83 |
| 8 | N8 src/components/TagChip.tsx:21 |
| 7 | _7 src/lib/youtube.ts:14 |
| 5 | tag src/components/Sidebar.tsx:62 |
| 5 | (anonymous) src/components/Sidebar.tsx:213 |
| 5 | EW src/lib/usePaintSelection.ts:18 |
| 4 | i src/lib/utils.ts:4 |
| 4 | Om src/App.tsx:94 |
| 4 | n5 src/components/ui/checkbox.tsx:8 |
| 3 | E0 src/components/ui/tooltip.tsx:32 |
| 3 | lens src/components/Sidebar.tsx:63 |
| 3 | (anonymous) src/components/Sidebar.tsx:288 |
