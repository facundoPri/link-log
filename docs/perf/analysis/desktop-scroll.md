## desktop-scroll.json.gz

| Main-thread activity | Time (ms) | Events | Longest (ms) |
|---|---:|---:|---:|
| Main-thread tasks (RunTask) | 10121 | 17327 | 224 |
| Scripting: function calls | 82 | 8371 | 1 |
| Scripting: event handlers | 87 | 4104 | 0 |
| Scripting: timers and frames | 84 | 2560 | 0 |
| Rendering: style recalculation | 2 | 37 | 0 |
| Rendering: layout | 1279 | 970 | 3 |
| Rendering: pre-paint and layerize | 3566 | 5614 | 6 |
| Painting | 5931 | 2094 | 5 |
| Compositing commit | 781 | 1488 | 5 |

Long tasks (≥ 50 ms): 1, total blocking 174 ms. Longest: 224 ms at 3 ms.

CPU profile: 1 profile(s), 10406 ms sampled outside idle.

| Self (ms) | Function (src file:line) |
|---:|---|
| 3 | requestAnimationFrame |
| 2 | tick |
| 1 | Od node_modules/react-dom/cjs/react-dom-client.production.js:7658 |
| 1 | oT node_modules/react-dom/cjs/react-dom-client.production.js:7768 |
| 1 | GZ node_modules/react-dom/cjs/react-dom-client.production.js:3223 |
| 1 | FD node_modules/react-dom/cjs/react-dom-client.production.js:6425 |
| 1 | yY node_modules/react-dom/cjs/react-dom-client.production.js:1686 |
| 1 | (anonymous) node_modules/@radix-ui/react-slot/dist/index.mjs:9 |
| 1 | yT node_modules/react-dom/cjs/react-dom-client.production.js:5454 |
| 1 | setAttribute |
| 1 | (anonymous) node_modules/@radix-ui/react-primitive/dist/index.mjs:30 |
| 1 | (anonymous) node_modules/@radix-ui/react-context/dist/index.mjs:37 |
| 0 | BE node_modules/react-dom/cjs/react-dom-client.production.js:11411 |
| 0 | ad node_modules/react-dom/cjs/react-dom-client.production.js:15035 |
| 0 | addEventListener |

| Self time by package | ms |
|---|---:|
| react-dom | 7 |
| (browser, GC, native) | 6 |
| src/ (app code) | 1 |
| @radix-ui/react-context | 1 |
| @radix-ui/react-tooltip | 1 |
| @radix-ui/react-slot | 1 |
| react | 1 |
| @radix-ui/react-primitive | 1 |
| lucide-react | 0 |
| @radix-ui/primitive | 0 |

| Total in app code (ms, own + callees) | Function (src file:line) |
|---:|---|
| 1 | Tv src/components/LinkRow.tsx:41 |
| 0 | _7 src/lib/youtube.ts:14 |
| 0 | xN src/lib/tags.ts:8 |
| 0 | N8 src/components/TagChip.tsx:21 |
| 0 | (anonymous) src/components/ui/button.tsx:47 |
| 0 | Ev src/components/LinkRow.tsx:311 |
| 0 | (anonymous) src/browser/useBrowser.ts:98 |
