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

test("it says what Continue with Google sends, what is kept and for how long (FAC-628)", () => {
  const rows = [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => text(m[1]!));
  const account = text(html).split("Your account.")[1]!.split("Sign-in sessions.")[0]!;
  for (const claim of ["Continue with Google", "email address", "identifier", "nothing else in your Google account"]) expect(account).toContain(claim);
  expect(rows.find((r) => r.startsWith("Google (Google LLC"))).toMatch(/sign-in page.*never.*library/i);
  expect(rows.find((r) => r.startsWith("Your Google account's identifier"))).toMatch(/disconnect Google/);
});

test("a tab you evaluated is kept for 7 days, then Activity shows 'Deleted tab' (FAC-359)", () => {
  const rows = [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => [...m[1]!.matchAll(/<t[dh]>([\s\S]*?)<\/t[dh]>/g)].map((c) => text(c[1]!)));
  const row = rows.find(([what]) => what?.startsWith("URL, title, description, site name"));
  expect(row?.[1]).toBe("7 days. After that, Activity shows \"Deleted tab\", and our usage records keep the provider, model and token counts.");
  expect(html).not.toContain("Until your account is deleted</td></tr>\n<tr><td>Sessions");
});

test("it says you can delete your account in the app, what goes at once, and what stays for a while (FAC-629)", () => {
  const body = text(html);
  expect(body).not.toContain("not in the app yet");
  for (const claim of ["Settings, Account, Delete account", "can't be undone", "up to 30 days", "start with an empty account"]) expect(body).toContain(claim);
  const rows = [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => text(m[1]!));
  expect(rows.some((r) => r.startsWith("Your account, once you delete it"))).toBe(true);
});

test("it says what feedback keeps, who reads it and what can become public (FAC-639)", () => {
  const paragraph = [...html.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) => text(m[1]!)).find((p) => p.startsWith("Feedback."))!;
  for (const claim of ["only if you say they can email you", "after you review the exact text", "never published", "sensitive"]) expect(paragraph).toContain(claim);
  const rows = [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => text(m[1]!));
  expect(rows.some((r) => r.startsWith("GitHub"))).toBe(true);
  expect(rows.some((r) => r.startsWith("Feedback you send"))).toBe(true);
});

test("it says where TypeSafe processes data, and that the EU and Asia Pacific come later (FAC-641)", () => {
  const row = [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => text(m[1]!)).find((r) => r.startsWith("TypeSafe"))!;
  for (const region of ["United States", "European Union", "Asia Pacific"]) expect(row).toContain(region);
  const transfers = text(html.split("<h2>International transfers</h2>")[1]!.split("<h2>")[0]!);
  for (const claim of ["in the United States", "European Union and Asia Pacific", "not before January 16, 2027", "Until TypeSafe makes that change"]) expect(transfers).toContain(claim);
  // The consent on the sign-up form covers the same places as the policy it links to.
  const consent = readFileSync("src/components/AuthScreen.tsx", "utf8").replace(/\s+/g, " ");
  expect(consent).toContain("outside Argentina, mainly in the United States.");
  expect(consent).not.toContain("our providers in the United States");
});

test("it says that a key can open the library to an assistant, and how to stop it", () => {
  const paragraph = [...html.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) => text(m[1]!)).find((p) => p.startsWith("API keys."))!;
  for (const claim of ["what it may do", "AI assistant you connect", "list and search your whole library", "questions and possible answers", "whether a link was already in your library", "goes to that provider", "Revoking or deleting the key stops it"]) expect(paragraph).toContain(claim);
  const rows = [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => text(m[1]!));
  expect(rows.find((r) => r.startsWith("An assistant you connect"))).toContain("Only if you create an API key and give it to the assistant");
  expect(text(html)).not.toContain("It goes only to these providers");
});
