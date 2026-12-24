import { afterAll, expect, test } from "bun:test";
import { fontArgs } from "../scripts/qa-fonts";

const answering = Bun.serve({ port: 0, fetch: () => new Response("") });
const silent = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
afterAll(() => Promise.all([answering.stop(true), silent.stop(true)]));

test("a QA browser keeps the real font while its host answers", async () => {
  expect(await fontArgs(answering.url.href, 1000)).toEqual([]);
});

test("a font host that never answers is taken out of the QA browser, and nothing else is", async () => {
  const args = await fontArgs(silent.url.href, 100);
  expect(args).toHaveLength(1);
  expect(args[0]!.match(/MAP (\S+) ~NOTFOUND/g)).toEqual(["MAP fonts.googleapis.com ~NOTFOUND", "MAP fonts.gstatic.com ~NOTFOUND"]);
});
