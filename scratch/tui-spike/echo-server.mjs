import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
const s = new McpServer({ name: "echo", version: "0.0.1" });
s.tool("echo", "Echo text back", { text: z.string(), times: z.number().optional() }, async ({ text, times }) => ({ content: [{ type: "text", text: text.repeat(times ?? 1) }] }));
console.error("echo server ready");
await s.connect(new StdioServerTransport());
