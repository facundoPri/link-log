## mobile-refetch.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 3426 | 298 | 892 |
| Scripting: function calls | 2443 | 19 | 831 |
| Scripting: event handlers | 1 | 2 | 0 |
| Scripting: timers and frames | 3281 | 29 | 834 |
| Garbage collection | 100 | 17 | 7 |

Long tasks (≥ 50 ms): 4, total blocking 3140 ms. Longest: 892 ms at 1 ms, 836 ms at 1198 ms, 808 ms at 2193 ms, 803 ms at 3174 ms.

CPU profile: 1 profile(s), 3422 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 146 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 122 | rH node_modules/react-dom/cjs/react-dom-client.production.js:9218 |
| 108 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 105 | (garbage collector) |
| 99 | oT node_modules/react-dom/cjs/react-dom-client.production.js:7768 |
| 90 | FD node_modules/react-dom/cjs/react-dom-client.production.js:6425 |
| 88 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:75 |
| 73 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 67 | (anonymous) node_modules/@radix-ui/react-tooltip/dist/index.mjs:170 |
| 67 | wE node_modules/react-dom/cjs/react-dom-client.production.js:9962 |
| 54 | N1 node_modules/react-dom/cjs/react-dom-client.production.js:14406 |
| 48 | uf.cloneElement node_modules/react/cjs/react.production.js:413 |
| 47 | oP node_modules/lucide-react/dist/esm/shared/src/build/buildLucideIconNode.mjs:14 |
| 46 | WY node_modules/react-dom/cjs/react-dom-client.production.js:11830 |
| 42 | b1 node_modules/@radix-ui/react-use-controllable-state/dist/index.mjs:9 |

| Self time by package | ms |
|---|---:|
| react-dom | 1118 |
| (browser, GC, native) | 177 |
| @radix-ui/react-tooltip | 162 |
| @radix-ui/react-slot | 157 |
| @radix-ui/react-context | 154 |
| src/ (app code) | 123 |
| lucide-react | 122 |
| react | 84 |
| @radix-ui/react-presence | 67 |
| @radix-ui/react-popper | 52 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 64 | Tv src/components/LinkRow.tsx:41 |
| 26 | (anonymous) src/components/ui/button.tsx:47 |
| 23 | (anonymous) src/lib/usePaintSelection.ts:59 |
| 14 | N8 src/components/TagChip.tsx:21 |
| 14 | _7 src/lib/youtube.ts:14 |
| 12 | EW src/lib/usePaintSelection.ts:18 |
| 10 | Ev src/components/LinkRow.tsx:311 |
| 10 | n5 src/components/ui/checkbox.tsx:8 |
| 8 | h4 src/components/TagChip.tsx:11 |
| 6 | xN src/lib/tags.ts:8 |
| 5 | O0 src/components/ui/tooltip.tsx:20 |
| 5 | (anonymous) src/lib/usePaintSelection.ts:62 |
| 5 | p1 src/components/ui/dropdown-menu.tsx:33 |
| 4 | (anonymous) src/components/LinkRow.tsx:172 |
| 4 | zF src/lib/usePaintSelection.ts:20 |
