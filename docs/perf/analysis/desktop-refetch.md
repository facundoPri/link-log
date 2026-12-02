## desktop-refetch.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 1212 | 360 | 311 |
| Scripting: function calls | 894 | 17 | 310 |
| Scripting: event handlers | 0 | 2 | 0 |
| Scripting: timers and frames | 1188 | 25 | 311 |
| Garbage collection | 77 | 17 | 5 |

Long tasks (≥ 50 ms): 4, total blocking 985 ms. Longest: 311 ms at 940 ms, 302 ms at 595 ms, 290 ms at 1 ms, 282 ms at 1271 ms.

CPU profile: 1 profile(s), 1211 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 78 | (garbage collector) |
| 55 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 43 | oT node_modules/react-dom/cjs/react-dom-client.production.js:7768 |
| 43 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 34 | FD node_modules/react-dom/cjs/react-dom-client.production.js:6425 |
| 33 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 25 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 24 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |
| 24 | wE node_modules/react-dom/cjs/react-dom-client.production.js:9962 |
| 24 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:170 |
| 22 | yT node_modules/react-dom/cjs/react-dom-client.production.js:5454 |
| 20 | oP node_modules/lucide-react/dist/esm/shared/src/build/buildLucideIconNode.mjs:14 |
| 18 | N1 node_modules/react-dom/cjs/react-dom-client.production.js:14406 |
| 17 | EC node_modules/@radix-ui/react-presence/dist/index.mjs:28 |
| 16 | uf.cloneElement node_modules/react/cjs/react.production.js:413 |

| Self time by package | ms |
|---|---:|
| react-dom | 387 |
| (browser, GC, native) | 101 |
| @radix-ui/react-slot | 55 |
| @radix-ui/react-tooltip | 51 |
| @radix-ui/react-context | 51 |
| src/ (app code) | 48 |
| lucide-react | 40 |
| react | 28 |
| @radix-ui/react-presence | 27 |
| @radix-ui/react-popper | 20 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 22 | Tv src/components/LinkRow.tsx:41 |
| 12 | (anonymous) src/components/ui/button.tsx:47 |
| 7 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 6 | _7 src/lib/youtube.ts:14 |
| 5 | ah src/components/Sidebar.tsx:83 |
| 4 | N8 src/components/TagChip.tsx:21 |
| 3 | E0 src/components/ui/tooltip.tsx:32 |
| 3 | EW src/lib/usePaintSelection.ts:18 |
| 3 | tag src/components/Sidebar.tsx:62 |
| 3 | (anonymous) src/components/Sidebar.tsx:213 |
| 3 | Ev src/components/LinkRow.tsx:311 |
| 3 | n5 src/components/ui/checkbox.tsx:8 |
| 2 | xN src/lib/tags.ts:8 |
| 2 | O0 src/components/ui/tooltip.tsx:20 |
| 2 | T0 src/components/ui/tooltip.tsx:26 |
