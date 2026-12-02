## desktop-mutation.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 903 | 800 | 218 |
| Scripting: function calls | 448 | 155 | 213 |
| Scripting: event handlers | 9 | 57 | 7 |
| Scripting: timers and frames | 437 | 64 | 213 |
| Rendering: style recalculation | 2 | 13 | 0 |
| Rendering: layout | 11 | 9 | 2 |
| Rendering: pre-paint and layerize | 36 | 68 | 4 |
| Painting | 34 | 12 | 5 |
| Compositing commit | 15 | 21 | 4 |
| Garbage collection | 49 | 13 | 4 |

Long tasks (≥ 50 ms): 3, total blocking 493 ms. Longest: 218 ms at 3 ms, 213 ms at 1149 ms, 211 ms at 1378 ms.

CPU profile: 1 profile(s), 900 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 51 | (garbage collector) |
| 36 | (anonymous) |
| 26 | _cached |
| 22 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 22 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 22 | oT node_modules/react-dom/cjs/react-dom-client.production.js:7768 |
| 17 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 16 | FD node_modules/react-dom/cjs/react-dom-client.production.js:6425 |
| 15 | D node_modules/react-dom/cjs/react-dom-client.production.js:4078 |
| 14 | query |
| 13 | wE node_modules/react-dom/cjs/react-dom-client.production.js:9962 |
| 13 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 11 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:170 |
| 10 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |
| 9 | uf.cloneElement node_modules/react/cjs/react.production.js:413 |

| Self time by package | ms |
|---|---:|
| react-dom | 197 |
| (browser, GC, native) | 168 |
| @radix-ui/react-context | 26 |
| @radix-ui/react-slot | 22 |
| src/ (app code) | 21 |
| @radix-ui/react-tooltip | 21 |
| lucide-react | 19 |
| react | 15 |
| @radix-ui/react-presence | 14 |
| @radix-ui/react-popper | 9 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 8 | Tv src/components/LinkRow.tsx:41 |
| 8 | (anonymous) src/App.tsx:323 |
| 8 | y00 src/library.ts:44 |
| 8 | (anonymous) src/library.ts:51 |
| 5 | (anonymous) src/components/ui/button.tsx:47 |
| 4 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 3 | ah src/components/Sidebar.tsx:83 |
| 3 | _7 src/lib/youtube.ts:14 |
| 2 | EW src/lib/usePaintSelection.ts:18 |
| 2 | tag src/components/Sidebar.tsx:62 |
| 2 | (anonymous) src/components/Sidebar.tsx:213 |
| 2 | xN src/lib/tags.ts:8 |
| 2 | Om src/App.tsx:94 |
| 1 | Ev src/components/LinkRow.tsx:311 |
| 1 | N8 src/components/TagChip.tsx:21 |
