// A real MCP client (the official SDK, Streamable HTTP) whose requests go to the Worker's fetch handler.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { TEST_ORIGIN, type client } from "./env";

type Call = ReturnType<typeof client>;
export type ToolAnswer = { ok: boolean; text: string; data: any };

/** Connects with an API key's secret. `mode` picks the protocol: `legacy` is the 2025 handshake most assistants still use. */
export async function mcpClient(call: Call, secret: string, mode: "legacy" | "auto" = "legacy") {
  const statuses: number[] = [];
  const mcp = new Client({ name: "linklog-tests", version: "1.0.0" }, { versionNegotiation: { mode } });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${TEST_ORIGIN}/api/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${secret}` } },
    fetch: async (input, init) => {
      const request = new Request(input as string, init);
      const res = await call(new URL(request.url).pathname, {
        method: request.method,
        rawBody: request.method === "POST" ? await request.text() : undefined,
        origin: null,
        headers: Object.fromEntries(request.headers),
      });
      statuses.push(res.status);
      return res;
    },
  }));
  return {
    mcp,
    statuses,
    tools: async () => (await mcp.listTools()).tools.map((t) => t.name).sort(),
    tool: async (name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> => {
      const r = await mcp.callTool({ name, arguments: args });
      const text = (r.content as { text?: string }[]).map((c) => c.text ?? "").join("\n");
      return { ok: !r.isError, text, data: r.structuredContent };
    },
  };
}
