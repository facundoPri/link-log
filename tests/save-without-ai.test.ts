// Saving through MCP starts no AI, not even inside the extraction: a post's images are read by a model (OCR), so a link
// saved with `ocr: false` keeps them unread. The owner can still ask for them by refetching the link in the app.
import { afterEach, expect, spyOn, test } from "bun:test";
import { fakes, resetClock, setup } from "./worker-harness";
import * as ocr from "../worker/ocr";
import { addLinks } from "../worker/links";

const mocks: { mockRestore(): void }[] = [];
afterEach(() => { mocks.splice(0).forEach((m) => m.mockRestore()); resetClock(); });

const post = () => ({
  title: "A post", text: "What the post says", source: "x-post",
  media: [{ media_key: "m1", position: 0, kind: "image", url: "https://pbs.twimg.com/media/a.jpg", preview_url: null }],
  details: { type: "x-post", completeness: "complete", issues: [] },
});

async function savedPost(options: { ocr?: boolean }) {
  const s = await setup();
  fakes.discover = post;
  const read = spyOn(ocr, "transcribeImage").mockImplementation(async () => ({ state: "done", text: "Words in the image" }));
  mocks.push(read);
  const { id: userId } = s.db.query("SELECT id FROM user").get() as { id: string };
  const [added] = await addLinks(s.env, userId, ["https://example.com/post"], options);
  const id = (added as { id: string }).id;
  await s.runQueued();
  return { s, id, read, content: async () => (await s.api(`/links/${id}/content`)).data.markdown as string, media: () => s.db.query("SELECT ocr_state,ocr_text FROM media_items").all() };
}

test("without AI, the post's text is saved and its image stays unread, and says why", async () => {
  const { read, content, media } = await savedPost({ ocr: false });
  expect(read).not.toHaveBeenCalled();
  expect(media()).toEqual([{ ocr_state: "skipped", ocr_text: null }]);
  expect(await content()).toContain("What the post says");
  expect(await content()).toContain("saved without AI");
});

test("the owner refetching it in the app reads the image then", async () => {
  const { s, id, read, content, media } = await savedPost({ ocr: false });
  await s.api("/batches", "POST", { kind: "extract", ids: [id] });
  await s.runQueued();
  expect(read).toHaveBeenCalledTimes(1);
  expect(media()).toEqual([{ ocr_state: "done", ocr_text: "Words in the image" }]);
  expect(await content()).toContain("Words in the image");
});

test("every other way in reads images as before", async () => {
  const { read } = await savedPost({});
  expect(read).toHaveBeenCalledTimes(1);
});
