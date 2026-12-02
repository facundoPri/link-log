// write-patches (FAC-600 slice 1): a write answers with the rows it touched, not the library, and the sidebar's numbers
// come from GET /api/counts. Tagging, dismissing and deleting from the UI update the rows and the counts without a
// reload, the replies stay small, no GET /api/library follows, and the counts match the library's real totals.
// Launch with `V up --fast-retries` so the 404 link settles in seconds.
import type { Journey } from "../scripts/journey";

type Counts = { all: number; untagged: number; attention: number; tags: Record<string, number> };
type Reply = { url: string; method: string; status: number; bytes: number; body: Record<string, unknown> };

export default (async ({ page, api, fixture, step, check, shot, note }) => {
  const good = fixture("article", "patches-ok");
  const gone = fixture("gone", "patches-404");
  const tag = `qa-patch-${Date.now() % 100000}`;

  await step("Set up: a ready link and a link whose page is gone (Needs attention)");
  await api.send("POST", "/links", { url: good });
  await api.send("POST", "/links", { url: gone });
  const ok = await check("API: the first link is ready", async () => {
    const l = await api.link(good);
    return l && !l.processing && l.status === "ready" && l;
  }, { timeout: 60_000 });
  const flagged = await check("API: the second link needs attention", async () => {
    const l = await api.link(gone);
    return l && !l.processing && l.attention_kind && l;
  }, { timeout: 60_000 });
  await page.reload();
  await check("Row is listed", () => page.getByText(ok.title, { exact: true }).first().isVisible());

  const nav = page.getByRole("navigation", { name: "Library" });
  const shown = async (label: string) => {
    const button = nav.getByRole("button", { name: new RegExp(`^${label}`) });
    return (await button.count()) ? Number((await button.first().innerText()).replace(/\D+/g, "") || 0) : 0;
  };
  /** What the whole library really holds, counted from GET /library by the rule each count states. */
  const real = async () => {
    const lib = await api.library();
    return {
      all: lib.links.length,
      untagged: lib.links.filter((l: { tags: unknown[] }) => !l.tags.length).length,
      attention: lib.links.filter((l: { attention_kind: string | null }) => l.attention_kind !== null).length,
    };
  };

  await step("The sidebar shows the library's real totals, which GET /api/counts also reports");
  const counts = (await api.get("/counts")) as Counts;
  await note("counts", counts);
  await check("API: /counts equals the totals counted from the library", async () => JSON.stringify({ all: counts.all, untagged: counts.untagged, attention: counts.attention }) === JSON.stringify(await real()));
  await check("Sidebar: All links", async () => (await shown("All links")) === counts.all);
  await check("Sidebar: Untagged", async () => (await shown("Untagged")) === counts.untagged);
  await check("Sidebar: Needs attention", async () => (await shown("Needs attention")) === counts.attention);
  await shot("01-counts");

  // Every write reply and every library or counts read from here on.
  const replies: Reply[] = [];
  const reads: string[] = [];
  page.on("response", async (r) => {
    const path = new URL(r.url()).pathname;
    if (path === "/api/library" || path === "/api/counts") reads.push(`${r.request().method()} ${path}`);
    else if (path.startsWith("/api/") && r.request().method() !== "GET") {
      const text = await r.text().catch(() => "");
      replies.push({ url: path, method: r.request().method(), status: r.status(), bytes: new TextEncoder().encode(text).length, body: JSON.parse(text || "{}") });
    }
  });

  await step("Dismiss the flagged link from its row");
  const before = await real();
  const row = page.locator("[data-pick-id]", { hasText: flagged.title }).first();
  await row.getByRole("button", { name: "Dismiss", exact: true }).click();
  await check("API: the flag is gone", async () => (await api.link(gone)).attention_kind === null);
  await check("Sidebar: Needs attention follows without a reload", async () => (await shown("Needs attention")) === before.attention - 1);
  const dismiss = replies.find((r) => r.url === `/api/links/${flagged.id}/dismiss`)!;
  await note("dismiss-reply", { bytes: dismiss.bytes, keys: Object.keys(dismiss.body) });
  await check("The reply names the one link and nothing else", () => (dismiss.body.links as { id: string }[]).map((l) => l.id).join() === flagged.id && !("capabilities" in dismiss.body) && !("lenses" in dismiss.body) && !("batches" in dismiss.body));
  await check("The reply is under 5 KB", () => dismiss.bytes < 5000);

  await step("Tag the ready link from the Inspector");
  await page.getByText(ok.title, { exact: true }).first().click();
  await page.getByRole("button", { name: "Add tag" }).first().click();
  await page.getByPlaceholder("Add or create tag…").fill(tag);
  await page.getByText(`Create “${tag}”`).first().click();
  await check("API: the link has the tag", async () => (await api.link(good)).tags.some((t: { name: string }) => t.name === tag));
  await check("Sidebar lists the new tag with its count", async () => (await page.getByRole("button", { name: `Tag options for ${tag}` }).isVisible()));
  const tagged = (await api.get("/counts")) as Counts;
  const tagId = (await api.library()).tags.find((t: { name: string }) => t.name === tag).id as string;
  await check("API: the tag counts one link", () => tagged.tags[tagId] === 1);
  await check("Sidebar: Untagged fell by one without a reload", async () => (await shown("Untagged")) === before.untagged - 1);
  const patch = replies.find((r) => r.url === `/api/links/${ok.id}` && r.method === "PATCH")!;
  await note("tag-reply", { bytes: patch.bytes, keys: Object.keys(patch.body) });
  await check("The reply has that link and the tag list", () => (patch.body.links as { id: string }[]).map((l) => l.id).join() === ok.id && (patch.body.tags as { name: string }[]).some((t) => t.name === tag));
  await check("The reply is under 5 KB", () => patch.bytes < 5000);
  await shot("02-tagged");

  await step("Delete the ready link from the Inspector");
  const inspector = page.getByRole("button", { name: "Close inspector" }).locator("xpath=ancestor::*[.//button[@aria-label='Link actions']][1]");
  await inspector.getByRole("button", { name: "Link actions" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  await page.getByRole("alertdialog", { name: "Delete this link?" }).getByRole("button", { name: "Delete" }).click();
  await check("Row disappears", async () => (await page.getByText(ok.title, { exact: true }).count()) === 0, { timeout: 5_000 });
  await check("Sidebar: All links fell by one", async () => (await shown("All links")) === before.all - 1);
  const del = replies.find((r) => r.url === `/api/links/${ok.id}` && r.method === "DELETE")!;
  await check("The reply says which link is gone", () => (del.body.removed as string[]).join() === ok.id && (del.body.links as unknown[]).length === 0);
  await check("The reply is under 5 KB", () => del.bytes < 5000);

  await step("Nothing re-downloaded the library, and the numbers still equal the real totals");
  await page.waitForTimeout(1500);
  await note("reads", reads);
  await check("No GET /api/library after the writes", () => !reads.includes("GET /api/library"));
  await check("The counts were read again after the writes", () => reads.filter((r) => r === "GET /api/counts").length >= 3);
  const final = (await api.get("/counts")) as Counts;
  await check("Sidebar equals the real totals", async () => {
    const r = await real();
    return (await shown("All links")) === r.all && (await shown("Untagged")) === r.untagged && final.all === r.all && final.untagged === r.untagged && final.attention === r.attention;
  });
  await shot("03-after-delete");
}) satisfies Journey;
