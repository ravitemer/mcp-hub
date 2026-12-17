// Example Node.js (>= 22) client for MCP Hub 5.1.0+
// Demonstrates both:
//   1. Management API (/api/health, /api/servers) using <port>.header
//   2. Unified MCP Streamable HTTP endpoint (/mcp) using <port>.mcp.header

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

function readAuthHeader(port, suffix) {
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const file = join(stateHome, "mcp-hub", "auth", `${port}${suffix}`);
  const line = readFileSync(file, "utf8").trim();
  const match = /^Authorization:\s*(Bearer\s+\S+)$/.exec(line);
  if (!match) throw new Error(`Invalid auth header in ${file}`);
  return match[1];
}

async function main() {
  const port = Number(process.argv[2] || 37373);
  const baseUrl = `http://127.0.0.1:${port}`;

  // 1. Management API (uses <port>.header)
  const editorAuth = readAuthHeader(port, ".header");
  const healthRes = await fetch(`${baseUrl}/api/health`, {
    headers: { Authorization: editorAuth },
  });
  if (!healthRes.ok) {
    throw new Error(`Health check failed: HTTP ${healthRes.status}`);
  }
  const health = await healthRes.json();
  console.log("Hub state:", health.state, "version:", health.version);

  const serversRes = await fetch(`${baseUrl}/api/servers?includeDisabled=false`, {
    headers: { Authorization: editorAuth },
  });
  const { servers } = await serversRes.json();
  console.log("Managed servers:", servers.map((s) => `${s.name} (${s.status})`).join(", ") || "(none)");

  // 2. Unified MCP Streamable HTTP client (uses <port>.mcp.header)
  const mcpAuth = readAuthHeader(port, ".mcp.header");
  const client = new Client({ name: "mcp-hub-example-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: {
      headers: { Authorization: mcpAuth },
    },
  });

  await client.connect(transport);
  const { tools } = await client.listTools();
  console.log("Exposed MCP tools:", tools.map((t) => t.name).join(", ") || "(none)");

  await transport.terminateSession();
  await client.close();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
