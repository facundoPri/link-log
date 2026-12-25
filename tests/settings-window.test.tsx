// FAC-648: Settings is a window with an address per section and a search that finds single options. What it does with
// a click, the keyboard and focus is in the verify-linklog journey settings-window.ts.
import { describe, expect, test } from "bun:test";
import { settingsPath, settingsRoute } from "../src/lib/settings-route";
import { searchSettings, settingsOptions } from "../src/components/settings/options";
import type { ApiKey, SlackConnection } from "../src/types";

const at = (address: string) => {
  const { pathname, search } = new URL(address, "https://linklog.test");
  return settingsRoute({ pathname, search });
};

describe("addresses", () => {
  test("each section has its own, and Settings alone opens on none", () => {
    expect(at("/settings")).toEqual({ section: null, from: null });
    for (const section of ["account", "usage", "browser", "api-keys", "slack", "feedback"] as const) expect(at(settingsPath(section))).toEqual({ section, from: null });
    expect(settingsPath("usage")).toBe("/settings/usage");
  });
  test("a section that does not exist opens Settings, and other addresses are not Settings", () => {
    expect(at("/settings/billing")).toEqual({ section: null, from: null });
    for (const other of ["/", "/settingsx", "/admin", "/admin/feedback"]) expect(at(other)).toBeNull();
  });
  test("feedback knows the screen it was asked from, at its address from before too", () => {
    expect(at(settingsPath("feedback", "browser"))).toEqual({ section: "feedback", from: "browser" });
    expect(at("/feedback?from=library")).toEqual({ section: "feedback", from: "library" });
  });
  test("a Slack return from before the sections had addresses opens Slack", () => {
    expect(at("/settings/slack?slack=connected")).toEqual({ section: "slack", from: null });
  });
});

describe("search", () => {
  const key = (id: string, name: string, status: ApiKey["status"] = "active"): ApiKey => ({ id, name, prefix: "ll_ab12", createdAt: "2026-12-01T00:00:00.000Z", lastUsedAt: null, status });
  const acme = { teamId: "T1", teamName: "Acme", slackUserId: "U1" } as SlackConnection;
  const all = { admin: true, feedback: true, google: false, slack: [acme], keys: [key("k1", "Shortcuts"), key("k2", "Old script", "revoked")] };
  const find = (query: string, over: Partial<typeof all> | { slack: null } = {}) => searchSettings(settingsOptions({ ...all, ...over }), query).map((o) => o.title);

  test("finds the option itself, by its name, by another word for it, or by its section", () => {
    expect(find("tabs loaded")[0]).toBe("Tabs loaded at once");
    expect(find("log out")).toEqual(["Sign out"]);
    expect(find("delete account")[0]).toBe("Delete account");
    expect(find("erase everything")).toEqual(["Delete account"]);
    expect(find("quota")).toContain("Links left this hour");
    expect(find("slack import")[0]).toBe("Import earlier links");
  });
  test("finds a key and a workspace by their own names", () => {
    expect(find("shortc")[0]).toBe("Shortcuts");
    expect(find("acme")).toEqual(["Acme"]);
  });
  test("a name that starts with what was typed comes first", () => {
    expect(find("usage")[0]).toBe("Usage");
    expect(find("revoke")[0]).toBe("Revoke or delete a key");
  });
  test("nothing matches nothing", () => {
    expect(find("zzz")).toEqual([]);
    expect(find("   ")).toEqual([]);
  });
  test("offers only what this account and server have", () => {
    expect(find("admin")).toContain("Open admin");
    expect(find("open admin", { admin: false })).toEqual([]);
    expect(find("feedback", { feedback: false })).toEqual([]);
    expect(find("slack workspace", { slack: null })).toEqual([]);
    expect(find("disconnect", { slack: [] })).toEqual([]);
    expect(find("add a workspace", { slack: [] })).toEqual(["Add a workspace"]);
    expect(find("revoke", { keys: [] })).toEqual([]);
  });
});
