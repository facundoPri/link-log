# Counts check, 24 December 2026

The `write-counts-reload` journey on `d1b4ca3`: each write is done through the interface of a disposable local instance with fixture data, and then the numbers on screen are compared with the totals computed from the whole library, with `GET /api/counts`, and with the screen after a reload. The list is compared the same way. Result: **29 of 29 writes pass, 7 of 7 checks**.

| # | Write | Links listed | Screen = real totals = after reload | Settled after |
|---:|---|---:|---|---:|
| 1 | Add a link (new) | 21 | yes | 3.9 s |
| 2 | Add a link (duplicate of the one just added) | 21 | yes | 1.7 s |
| 3 | Add a link with a new tag | 22 | yes | 3.8 s |
| 4 | Import 2 links with tags | 24 | yes | 7.1 s |
| 5 | Edit tags: add an existing tag | 24 | yes | 1.5 s |
| 6 | Edit tags: add a new tag | 24 | yes | 1.8 s |
| 7 | Edit tags: remove a tag | 24 | yes | 1.7 s |
| 8 | Dismiss a flagged link | 24 | yes | 1.9 s |
| 9 | Retry a flagged link | 24 | yes | 4.3 s |
| 10 | Use preview on a content-failed link | 24 | yes | 1.9 s |
| 11 | Hide a related link | 24 | yes | 1.5 s |
| 12 | Delete one link | 23 | yes | 1.6 s |
| 13 | Delete several links | 21 | yes | 2.1 s |
| 14 | Cancel one job in a batch | 27 | yes | 87.4 s |
| 15 | Cancel a whole batch | 33 | yes | 61.5 s |
| 16 | Create a tag | 33 | yes | 1.6 s |
| 17 | Rename a tag | 33 | yes | 1.8 s |
| 18 | Delete a tag that has links | 33 | yes | 2.2 s |
| 19 | Create a yes/no lens (runs on 6 links) | 6 | yes | 2.0 s |
| 20 | Create a pick-one lens (runs on 6 links) | 6 | yes | 1.7 s |
| 21 | Create a pick-many lens (runs on 6 links) | 6 | yes | 1.5 s |
| 22 | Edit the yes/no lens (threshold to 99%) | 6 | yes | 1.6 s |
| 23 | Edit the pick-many lens (threshold to 99%) | 6 | yes | 1.6 s |
| 24 | Delete the pick-one lens while its view is open | 33 | yes | 1.6 s |
| 25 | [rail] Add a link | 34 | yes | 2.4 s |
| 26 | [rail] Dismiss a flagged link | 34 | yes | 1.7 s |
| 27 | [rail] Edit tags: add a tag | 34 | yes | 1.8 s |
| 28 | [rail] Delete one link | 33 | yes | 1.9 s |
| 29 | Save two tabs from Browser | 35 | yes | 3.2 s |

"Settled after" is how long the journey waited for the server to finish its work and the page to go quiet. It is not a performance figure. Writes 14 and 15 first fill the queue with slow fixture pages, and the wait includes the ones that were not cancelled.

## What was changed to run it

The journey's comparisons are untouched. Only its waiting was changed, in a scratch copy, for this run:

- It counted open requests with a number that never returned to 0, so each wait ran to its limit (90 s) and an earlier attempt that day was stopped after 12 writes. Now each request is followed on its own. One that a page load drops, or that stays open for over 6 s, is listed and no longer holds the wait.
- It saves its table after every write, so a run that is cut short still leaves a result.

In this run 2 requests were dropped by a page load and none stayed open for over 6 s.

To repeat it: take a slot (`docs/agents/heavy-runs.md`), apply the patch below with `git apply`, then `verify.ts up --fast-retries` and `verify.ts run .agents/skills/verify-linklog/journeys/write-counts-reload.ts`.

```diff
diff --git a/.agents/skills/verify-linklog/journeys/write-counts-reload.ts b/.agents/skills/verify-linklog/journeys/write-counts-reload.ts
index 253e714..51ff814 100644
--- a/.agents/skills/verify-linklog/journeys/write-counts-reload.ts
+++ b/.agents/skills/verify-linklog/journeys/write-counts-reload.ts
@@ -76,10 +76,28 @@ export default (async (ctx) => {
   const art = (p: string) => fixture("article", p);
 
   // In-flight API requests the page itself made, so "settled" means the page stopped talking to the server.
-  let inflight = 0;
-  page.on("request", (r) => /\/api\//.test(r.url()) && inflight++);
-  page.on("requestfinished", (r) => /\/api\//.test(r.url()) && inflight--);
-  page.on("requestfailed", (r) => /\/api\//.test(r.url()) && inflight--);
+  // Tracked by request, not by a counter: a reload can drop a request without Playwright reporting how it ended, and a counter
+  // then never returns to 0, so every wait below runs to its cap. A request still open after STUCK_MS no longer holds a wait; it is listed.
+  const STUCK_MS = 6_000;
+  const openRequests = new Map<object, { since: number; what: string; listed: boolean }>();
+  const stuck: string[] = [];
+  page.on("request", (r) => {
+    if (r.isNavigationRequest() && r.frame() === page.mainFrame()) {
+      for (const o of openRequests.values()) stuck.push(`dropped by a page load: ${o.what}`);
+      openRequests.clear();
+    }
+    if (/\/api\//.test(r.url())) openRequests.set(r, { since: Date.now(), what: `${r.method()} ${new URL(r.url()).pathname.replace(/[0-9a-f-]{36}/g, ":id")}`, listed: false });
+  });
+  page.on("requestfinished", (r) => openRequests.delete(r));
+  page.on("requestfailed", (r) => openRequests.delete(r));
+  const talking = () => {
+    let any = false;
+    for (const o of openRequests.values()) {
+      if (Date.now() - o.since < STUCK_MS) any = true;
+      else if (!o.listed) { o.listed = true; stuck.push(`open for over ${STUCK_MS} ms: ${o.what}`); }
+    }
+    return any;
+  };
   const pageErrors: string[] = [];
   page.on("pageerror", (e) => { pageErrors.push(e.message); console.log(`  ! page error: ${e.message.split("\n")[0]}`); });
   const writes: { method: string; path: string; status: number; bytes: number; whole: boolean }[] = [];
@@ -213,7 +231,7 @@ export default (async (ctx) => {
     while (Date.now() - t0 < 90_000) {
       const lib = await api.library();
       const idle = !lib.links.some((l: any) => l.processing) && lib.batches.every((b: any) => b.active === 0);
-      if (inflight > 0 || !idle) quiet = Date.now();
+      if (talking() || !idle) quiet = Date.now();
       if (idle && Date.now() - quiet > 1500) return Date.now() - t0;
       await Bun.sleep(250);
     }
@@ -226,7 +244,7 @@ export default (async (ctx) => {
       await Bun.sleep(300);
       const s = await read(lensName).catch(() => null);
       const key = JSON.stringify(s);
-      if (s && Object.values(s.counts).some((v) => v !== null) && key === last && inflight === 0) return s;
+      if (s && Object.values(s.counts).some((v) => v !== null) && key === last && !talking()) return s;
       last = key;
     }
     return read(lensName);
@@ -309,6 +327,7 @@ export default (async (ctx) => {
       await page.waitForSelector("[data-label], nav[aria-label=Library]").catch(() => {});
     }
     rows.push(row);
+    await note("matrix-so-far", { rows, stuck });
     console.log(`  ${row.result === "pass" ? "✓" : row.result === "FAIL" ? "✗" : "?"} ${name}  [${row.before}]${row.diffs.length ? "\n      " + row.diffs.join("\n      ") : ""}`);
     if (view !== "all") await open(view).catch(() => {});
     else await open("all").catch(() => {});
@@ -607,7 +626,6 @@ export default (async (ctx) => {
     await open("all");
   });
 
-  await note("matrix-so-far", rows);
   await note("matrix", rows);
   const bad = rows.filter((r) => r.result !== "pass");
   await check(`Every write left the list and the counts right without a reload, and answered with a patch (${rows.length - bad.length}/${rows.length})`, () => bad.length === 0 && true);
```
