// FAC-321 (slice 321b): the privacy policy describes the Slack app before Slack messages can reach Linklog.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const html = readFileSync("src/privacy.html", "utf8");
const text = (fragment: string) => fragment.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

test("it carries the Slack paragraph the owner approved on 2026-11-25 (FAC-307), word for word", () => {
  const approved =
    "Slack. If you add the Linklog app to a Slack workspace, Slack sends Linklog the messages posted in the channels the app has been invited to, including messages by members who have not connected Linklog. Linklog only saves links from messages you wrote in the channels you chose. Every other message is discarded as soon as it is received and is never stored. Linklog keeps the workspace's app token, encrypted, to list your channels and, if you ask for it, import your past messages. Disconnecting the last Linklog account in a workspace removes the app from it.";
  const paragraphs = [...html.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) => text(m[1]!));
  expect(paragraphs).toContain(approved);
});

test("Slack is in the list of where data goes", () => {
  const rows = [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => text(m[1]!));
  expect(rows.some((r) => r.startsWith("Slack"))).toBe(true);
});
