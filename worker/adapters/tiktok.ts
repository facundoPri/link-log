import { ADAPTER_MESSAGES } from "../failures";
import { readPublicPage } from "../metadata";
import { tiktokTarget } from "../../src/post-url";
import type { ContentAdapter } from "./types";

export const tiktokAdapter: ContentAdapter = {
  name: "tiktok",
  matches: url => !!tiktokTarget(new URL(url)),
  async discover(_env, input) {
    if (!tiktokTarget(new URL(input))) throw new Error(ADAPTER_MESSAGES.tiktokUnavailable);
    const { post } = await readPublicPage(input);
    if (!post) throw new Error(ADAPTER_MESSAGES.tiktokUnavailable);
    return post;
  },
};
