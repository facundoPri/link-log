import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cancelSlackImport, disconnectSlack, saveSlackChannels, startSlackImport } from "../src/api";
import { ChannelPickerView, SettingsPage, SlackSection, slackChannelsKey, slackConnectionsKey, slackImportsKey } from "../src/components/SettingsPage";
import { usageSummaryKey } from "../src/entities";
import { importsPollInterval, nextSelection, runDisconnect, showSlackOutcome } from "../src/lib/slack-settings";
import type { SlackChannel, SlackConnection, SlackImport, Usage } from "../src/types";

const acme: SlackConnection = { teamId: "T1", teamName: "Acme", slackUserId: "U1", channels: [], installedAt: 1 };
const globex: SlackConnection = { teamId: "T2", teamName: "Globex", slackUserId: "U9", channels: ["C2"], installedAt: 2 };
const channel = (id: string, name: string, isPrivate = false): SlackChannel => ({ id, name, isPrivate });

function render(seed: (client: QueryClient) => void) {
  const client = new QueryClient();
  seed(client);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <SlackSection />
    </QueryClientProvider>,
  );
}

describe("Settings › Slack section", () => {
  test("is in the page with an Add to Slack link that navigates to /api/slack/install", () => {
    const html = render((c) => c.setQueryData(slackConnectionsKey, { connections: [] }));
    expect(html).toContain('aria-label="Slack"');
    expect(html).toMatch(/<a [^>]*href="\/api\/slack\/install"[^>]*>[\s\S]*Add to Slack/);
    expect(html).toContain("<svg");
  });

  test("with no connections it renders the button only", () => {
    const html = render((c) => c.setQueryData(slackConnectionsKey, { connections: [] }));
    expect(html).not.toContain("<ul");
    expect(html).not.toContain("invite @Linklog");
  });

  test("two connections render both workspace names", () => {
    const html = render((c) => c.setQueryData(slackConnectionsKey, { connections: [acme, globex] }));
    expect(html).toContain("Acme");
    expect(html).toContain("Globex");
  });

  test("shows the channels a connection already picked as checked, from the channels read", () => {
    const html = render((c) => {
      c.setQueryData(slackConnectionsKey, { connections: [acme] });
      c.setQueryData(slackChannelsKey(acme), { channels: [channel("C1", "links"), channel("C2", "random")], selected: ["C2"] });
    });
    expect(html).toContain("links");
    expect(html).toMatch(/aria-checked="true"[^>]*>[\s\S]*?random|random[\s\S]*?aria-checked="true"/);
    expect(html).toContain("Missing a channel? ");
    expect(html).toContain("/invite @Linklog");
  });

  test("renders nothing while Slack isn't configured on the server (the connections read answered 404)", () => {
    // Static rendering starts a fetch for an errored query unless retryOnMount is off.
    const client = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
    client.getQueryCache().build(client, { queryKey: slackConnectionsKey }).setState({
      status: "error",
      error: Object.assign(new Error("Not found."), { status: 404 }),
      data: undefined,
    } as never);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <SlackSection />
      </QueryClientProvider>,
    );
    expect(html).toBe("");
  });
});

describe("channel picker", () => {
  const view = (props: Partial<Parameters<typeof ChannelPickerView>[0]> = {}) =>
    renderToStaticMarkup(
      <ChannelPickerView
        connection={acme}
        channels={[channel("C1", "links"), channel("G1", "secret", true)]}
        selected={["G1"]}
        error={null}
        saving={false}
        onToggle={() => {}}
        onRetry={() => {}}
        {...props}
      />,
    );

  test("one checkbox per channel, named by the channel, checked for the selected ones", () => {
    const html = view();
    expect(html.match(/role="checkbox"/g)).toHaveLength(2);
    expect(html).toContain("links");
    expect(html).toContain("secret");
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
  });

  test("each label is linked to its checkbox even when the workspace name has a space", () => {
    const html = view({ connection: { ...acme, teamName: "Acme Corp" } });
    const boxes = [...html.matchAll(/<button[^>]*role="checkbox"[^>]*>/g)].map((m) => /\sid="([^"]*)"/.exec(m[0])?.[1]);
    const labels = [...html.matchAll(/<label[^>]*\sfor="([^"]*)"/g)].map((m) => m[1]);
    expect(boxes).toHaveLength(2);
    expect(new Set(boxes).size).toBe(2);
    expect(labels).toEqual(boxes);
    for (const id of boxes) expect(id).not.toMatch(/\s/);
    expect(boxes[0]).toContain("T1");
  });

  test("a 409 slack-reconnect shows Connect again, which points to /api/slack/install", () => {
    const html = view({ channels: null, error: { message: "Linklog can no longer read this Slack connection.", reconnect: true } });
    expect(html).toMatch(/<a [^>]*href="\/api\/slack\/install"[^>]*>Connect again</);
    expect(html).not.toContain('role="checkbox"');
  });

  test("another error shows its message and a Retry button", () => {
    const html = view({ channels: null, error: { message: "Slack didn't send the channel list. Try again.", reconnect: false } });
    expect(html).toContain("Slack didn&#x27;t send the channel list. Try again.");
    expect(html).toContain("Retry");
    expect(html).not.toContain("Connect again");
  });

  test("while loading it says so, and the invite hint is always there", () => {
    const html = view({ channels: null });
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("/invite @Linklog");
  });

  test("with no channels it points at the invite", () => {
    expect(view({ channels: [], selected: [] })).toContain("No channels yet");
  });
});

describe("picking channels", () => {
  test("ticking adds the channel and unticking removes it", () => {
    expect(nextSelection(["C1"], ["C1", "C2"], "C2", true)).toEqual(["C1", "C2"]);
    expect(nextSelection(["C1", "C2"], ["C1", "C2"], "C1", false)).toEqual(["C2"]);
  });

  test("channels that left the list are dropped, because the server refuses ids outside it", () => {
    expect(nextSelection(["CGONE", "C1"], ["C1", "C2"], "C2", true)).toEqual(["C1", "C2"]);
  });

  test("saveSlackChannels PUTs the ids to the connection's channels route", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = mock(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Response.json({ channels: ["C1"] });
    }) as never;
    try {
      expect(await saveSlackChannels({ teamId: "T/1", slackUserId: "U1" }, ["C1"])).toEqual({ channels: ["C1"] });
    } finally {
      globalThis.fetch = real;
    }
    expect(calls[0]!.url).toBe("/api/slack/connections/T%2F1/U1/channels");
    expect(calls[0]!.init.method).toBe("PUT");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ channels: ["C1"] });
  });
});

describe("?slack= outcomes", () => {
  const run = (search: string) => {
    const toasts: [string, string][] = [];
    const replaced: string[] = [];
    const location = { pathname: "/settings", search, hash: "#x" };
    showSlackOutcome(location, { replaceState: (_s, _t, url) => void replaced.push(String(url)) }, {
      success: (m) => void toasts.push(["success", m]),
      error: (m) => void toasts.push(["error", m]),
      message: (m) => void toasts.push(["message", m]),
    });
    return { toasts, replaced };
  };

  const cases: [string, string][] = [
    ["connected", "success"],
    ["invalid", "error"],
    ["taken", "error"],
    ["failed", "error"],
    ["denied", "message"],
  ];
  for (const [outcome, kind] of cases)
    test(`${outcome} shows one ${kind} toast and the query param is gone afterwards`, () => {
      const { toasts, replaced } = run(`?slack=${outcome}`);
      expect(toasts).toHaveLength(1);
      expect(toasts[0]![0]).toBe(kind);
      expect(toasts[0]![1].length).toBeGreaterThan(0);
      expect(replaced).toEqual(["/settings#x"]);
    });

  test("denied says Linklog wasn't added to Slack", () => {
    expect(run("?slack=denied").toasts[0]![1]).toBe("Linklog wasn't added to Slack.");
  });

  test("other params stay, and an unknown value or no param does nothing", () => {
    expect(run("?slack=connected&x=1").replaced).toEqual(["/settings?x=1#x"]);
    expect(run("?slack=nonsense")).toEqual({ toasts: [], replaced: [] });
    expect(run("")).toEqual({ toasts: [], replaced: [] });
  });
});

describe("Settings page", () => {
  test("mounts the toaster itself: the library's is not on this page, so ?slack= toasts need one here", () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsPage account={{ email: "a@b.test" }} onSignOut={() => {}} onBack={() => {}} onAdmin={() => {}} onFeedback={() => {}} />
      </QueryClientProvider>,
    );
    expect(html).toContain('aria-label="Notifications');
    expect(html).toContain('aria-label="Slack"');
  });
});

describe("Disconnect", () => {
  test("every workspace has its own Disconnect button, named after the workspace", () => {
    const html = render((c) => c.setQueryData(slackConnectionsKey, { connections: [acme, globex] }));
    expect(html).toContain('aria-label="Disconnect Acme"');
    expect(html).toContain('aria-label="Disconnect Globex"');
    expect(render((c) => c.setQueryData(slackConnectionsKey, { connections: [] }))).not.toContain("Disconnect");
  });

  test("disconnectSlack sends the installedAt the list showed to DELETE the connection", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = mock(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Response.json({ status: "disconnected" });
    }) as never;
    try {
      expect(await disconnectSlack({ teamId: "T/1", slackUserId: "U1", installedAt: 1764000000000 })).toEqual({ status: "disconnected" });
    } finally {
      globalThis.fetch = real;
    }
    expect(calls[0]!.url).toBe("/api/slack/connections/T%2F1/U1");
    expect(calls[0]!.init.method).toBe("DELETE");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ installedAt: 1764000000000 });
  });

  const run = async (send: () => Promise<{ status: string }>) => {
    const seen: string[] = [];
    const sent: SlackConnection[] = [];
    await runDisconnect(acme, {
      send: async (connection) => (sent.push(connection), send()),
      refresh: () => void seen.push("refresh"),
      reconnect: () => void seen.push("reconnect"),
      toaster: {
        success: (m) => void seen.push(`success: ${m}`),
        message: (m) => void seen.push(`message: ${m}`),
        error: (m, action) => {
          seen.push(`error: ${m}`);
          action?.onClick();
        },
      },
    });
    return { seen, sent };
  };

  test("disconnected: sends the listed connection, says so and refreshes the list", async () => {
    const { seen, sent } = await run(async () => ({ status: "disconnected" }));
    expect(sent).toEqual([acme]);
    expect(seen).toEqual(["success: Disconnected Acme.", "refresh"]);
  });

  test("already disconnected (another tab, a re-install, or not yours): refreshes the list instead of failing", async () => {
    const { seen } = await run(async () => ({ status: "already-disconnected" }));
    expect(seen).toEqual(["message: Acme was already disconnected.", "refresh"]);
  });

  test("409 slack-reconnect: shows the server's message with a Connect again action", async () => {
    const { seen } = await run(async () => {
      throw Object.assign(new Error("Linklog can no longer read this Slack connection."), { status: 409, data: { code: "slack-reconnect" } });
    });
    expect(seen).toEqual(["error: Linklog can no longer read this Slack connection.", "reconnect"]);
  });

  test("any other failure shows its message, keeps the list and offers no Connect again", async () => {
    const { seen } = await run(async () => {
      throw Object.assign(new Error("Slack didn't confirm removing Linklog from the workspace. Try again."), { status: 502, data: { code: "slack-unavailable" } });
    });
    expect(seen).toEqual(["error: Slack didn't confirm removing Linklog from the workspace. Try again."]);
  });
});

describe("Usage › Slack rows", () => {
  const usage = (slack: Usage["month"]["slack"]): Usage => ({
    quotas: { links: { used: 0, max: 500, windowSeconds: 3600, resetsAt: new Date(Date.now() + 600_000).toISOString() } },
    month: { start: "2026-12-01T00:00:00.000Z", links: 7, web: 1, apiKeys: [], slack, features: [] },
  } as unknown as Usage);
  const html = (slack: Usage["month"]["slack"]) =>
    renderToStaticMarkup(
      <QueryClientProvider client={(() => { const c = new QueryClient(); c.setQueryData(usageSummaryKey, usage(slack)); return c; })()}>
        <SettingsPage account={{ email: "a@b.test" }} onSignOut={() => {}} onBack={() => {}} onAdmin={() => {}} onFeedback={() => {}} />
      </QueryClientProvider>,
    );

  test("one row per workspace with its count", () => {
    const out = html([{ teamId: "T1", name: "Acme", links: 4 }, { teamId: "T2", name: "Globex", links: 2 }]);
    expect(out).toMatch(/Slack: Acme<\/span><span[^>]*>4</);
    expect(out).toMatch(/Slack: Globex<\/span><span[^>]*>2</);
  });

  test("no row without Slack links", () => {
    expect(html([])).not.toContain("Slack: ");
  });
});

describe("Import earlier links", () => {
  const imp = (status: SlackImport["status"], extra: Partial<SlackImport> = {}): SlackImport => ({ channelId: "G1", status, reason: null, messagesRead: 0, linksFound: 0, ...extra });
  const view = (props: Partial<Parameters<typeof ChannelPickerView>[0]> = {}) =>
    renderToStaticMarkup(
      <ChannelPickerView
        connection={acme}
        channels={[channel("C1", "links"), channel("G1", "secret", true)]}
        selected={["G1"]}
        error={null}
        saving={false}
        onToggle={() => {}}
        onRetry={() => {}}
        imports={[]}
        importing={null}
        onImport={() => {}}
        onCancelImport={() => {}}
        {...props}
      />,
    );
  /** The button named `name`, as its start tag, or undefined. */
  const button = (html: string, name: string) => html.match(new RegExp(`<button[^>]*aria-label="${name}"[^>]*>`))?.[0];
  const enabledButton = (html: string, name: string) => !!button(html, name) && !button(html, name)!.includes(' disabled=""');
  const disabledButton = (html: string, name: string) => !!button(html, name)?.includes(' disabled=""');

  test("an allowed channel offers it; a channel that isn't allowed doesn't", () => {
    const html = view();
    expect(enabledButton(html, "Import earlier links from secret")).toBe(true);
    expect(html).toContain("Import earlier links</button>");
    expect(html).not.toContain("Import earlier links from links");
  });

  test("while it runs: messages read and Links found, the can-take-a-while note, Cancel, and the action disabled", () => {
    const html = view({ imports: [imp("running", { messagesRead: 30, linksFound: 1 })] });
    expect(html).toContain("Importing… 30 messages read · 1 Link found");
    expect(html).toContain("about 900 messages an hour");
    expect(html).toContain("You can leave this page");
    expect(enabledButton(html, "Cancel the import of secret")).toBe(true);
    expect(disabledButton(html, "Import earlier links from secret")).toBe(true);
    expect(html).toMatch(/role="status"/);
  });

  test("cancelled: says how many Links it imported and offers the action again, which resumes", () => {
    const html = view({ imports: [imp("cancelled", { linksFound: 12 })] });
    expect(html).toContain("Import cancelled · 12 Links");
    expect(enabledButton(html, "Import earlier links from secret")).toBe(true);
    expect(html).not.toContain("Cancel the import");
  });

  test("finished: Imported N Links from the channel, and the action is no longer offered", () => {
    const html = view({ imports: [imp("done", { linksFound: 22 })] });
    expect(html).toContain("Imported 22 Links from secret");
    expect(html).not.toContain("Import earlier links from secret");
  });

  test("failed: Slack's refusal in plain words, the Links kept, and the action offered again", () => {
    const html = view({ imports: [imp("failed", { reason: "Linklog's bot is no longer in this channel.", linksFound: 3 })] });
    expect(html).toContain("Linklog&#x27;s bot is no longer in this channel.");
    expect(html).toContain("3 Links already imported stay in your library.");
    expect(enabledButton(html, "Import earlier links from secret")).toBe(true);
  });

  test("failed before importing any Link: no line about Links kept", () => {
    const html = view({ imports: [imp("failed", { reason: "Slack can't find this channel anymore." })] });
    expect(html).toContain("Slack can&#x27;t find this channel anymore.");
    expect(html).not.toContain("already imported");
  });

  test("while its start or Cancel is being sent, that channel's buttons are disabled", () => {
    expect(disabledButton(view({ importing: "G1" }), "Import earlier links from secret")).toBe(true);
    expect(disabledButton(view({ importing: "G1", imports: [imp("running")] }), "Cancel the import of secret")).toBe(true);
  });

  test("a channel no longer allowed shows nothing of its import", () => {
    const html = view({ selected: [], imports: [imp("cancelled", { linksFound: 4 })] });
    expect(html).not.toContain("Import cancelled");
    expect(html).not.toContain("Import earlier links");
  });

  test("a long channel name wraps inside the row", () => {
    const long = "a".repeat(80);
    const html = view({ channels: [channel("G1", long, true)], imports: [imp("done", { linksFound: 2 })] });
    expect(html).toMatch(new RegExp(`\\[overflow-wrap:anywhere\\][^>]*>Imported 2 Links from ${long}`));
  });

  test("polls every 3 s while one runs, and not otherwise", () => {
    expect(importsPollInterval({ imports: [imp("done"), imp("running")] })).toBe(3000);
    expect(importsPollInterval({ imports: [imp("done"), imp("failed")] })).toBe(false);
    expect(importsPollInterval(undefined)).toBe(false);
  });

  test("the section reads the imports of each connection and shows them in its channels", () => {
    const html = render((c) => {
      c.setQueryData(slackConnectionsKey, { connections: [acme] });
      c.setQueryData(slackChannelsKey(acme), { channels: [channel("G1", "secret", true)], selected: ["G1"] });
      c.setQueryData(slackImportsKey(acme), { imports: [imp("done", { linksFound: 5 })] });
    });
    expect(html).toContain("Imported 5 Links from secret");
  });

  test("startSlackImport and cancelSlackImport POST to the channel's import routes", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = mock(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Response.json({ import: imp("running") });
    }) as never;
    try {
      expect((await startSlackImport({ teamId: "T/1", slackUserId: "U1" }, "G1")).import.status).toBe("running");
      await cancelSlackImport({ teamId: "T/1", slackUserId: "U1" }, "G1");
    } finally {
      globalThis.fetch = real;
    }
    expect(calls.map((c) => [c.init.method, c.url])).toEqual([
      ["POST", "/api/slack/connections/T%2F1/U1/channels/G1/import"],
      ["POST", "/api/slack/connections/T%2F1/U1/channels/G1/import/cancel"],
    ]);
  });
});
