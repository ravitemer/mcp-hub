import { EventEmitter } from "node:events";
import express from "express";
import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MCPServerEndpoint } from "../src/mcp/server.js";

vi.mock("../src/utils/logger.js", () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

async function openSession() {
  const hub = Object.assign(new EventEmitter(), { connections: new Map() });
  const endpoint = new MCPServerEndpoint(hub);
  const response = Object.assign(new EventEmitter(), {
    writeHead: vi.fn(), write: vi.fn(), end: vi.fn(),
  });
  await endpoint.handleSSEConnection({}, response);
  const [{ server }] = endpoint.clients.values();
  // Exercise the SDK's real close callbacks once. Bound any recursive calls
  // so a regression fails the assertion without exhausting the stack.
  const close = server.close.bind(server);
  const spy = vi.spyOn(server, "close").mockResolvedValue(undefined).mockImplementationOnce(close);
  return { endpoint, response, spy };
}

describe("MCP endpoint cleanup", () => {
  it("releases the session if transport startup fails", async () => {
    const hub = Object.assign(new EventEmitter(), { connections: new Map() });
    const endpoint = new MCPServerEndpoint(hub);
    const response = new EventEmitter();
    response.writeHead = () => { throw new Error("Client disconnected"); };
    await expect(endpoint.handleSSEConnection({}, response)).rejects.toThrow("Client disconnected");
    expect(endpoint.getStats().activeClients).toBe(0);
  });

  it("closes the session once when the HTTP response disconnects", async () => {
    const { endpoint, response, spy } = await openSession();
    response.emit("close");
    await endpoint.close();
    expect(spy).toHaveBeenCalledOnce();
    expect(response.end).toHaveBeenCalledOnce();
    expect(endpoint.getStats().activeClients).toBe(0);
  });

  it("closes the session once when endpoint shutdown comes first", async () => {
    const { endpoint, response, spy } = await openSession();
    await endpoint.close();
    response.emit("close");
    expect(spy).toHaveBeenCalledOnce();
    expect(response.end).toHaveBeenCalledOnce();
    expect(endpoint.getStats().activeClients).toBe(0);
  });
});

describe("MCP Streamable HTTP server transport", () => {
  async function startTestApp(connections = new Map(), rawRequest = vi.fn()) {
    const hub = Object.assign(new EventEmitter(), { connections, rawRequest });
    const endpoint = new MCPServerEndpoint(hub);
    const app = express();
    app.use(express.json());
    app.get("/mcp", (req, res) =>
      req.headers["mcp-session-id"]
        ? endpoint.handleStreamableHTTP(req, res)
        : endpoint.handleSSEConnection(req, res)
    );
    app.post("/mcp", (req, res) => endpoint.handleStreamableHTTP(req, res));
    app.delete("/mcp", (req, res) => endpoint.handleStreamableHTTP(req, res));
    app.post("/messages", (req, res) => endpoint.handleMCPMessage(req, res));

    const httpServer = await new Promise((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const { port } = httpServer.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    const stop = async () => {
      await endpoint.close();
      await new Promise((resolve) => httpServer.close(resolve));
    };
    return { hub, endpoint, baseUrl, stop };
  }

  it("serves initialize, tools/list, tools/call, and DELETE session termination over Streamable HTTP", async () => {
    const rawRequest = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "pong" }],
    });
    const connections = new Map([
      ["demo", {
        name: "demo",
        status: "connected",
        disabled: false,
        tools: [{ name: "ping", description: "Ping", inputSchema: { type: "object", properties: {} } }],
        resources: [],
        resourceTemplates: [],
        prompts: [],
      }],
    ]);
    const { endpoint, baseUrl, stop } = await startTestApp(connections, rawRequest);
    try {
      const client = new Client({ name: "test-streamable-client", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
      await client.connect(transport);

      expect(transport.sessionId).toBeTruthy();
      expect(endpoint.getStats().activeClients).toBe(1);

      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(["demo__ping"]);

      const result = await client.callTool({ name: "demo__ping", arguments: {} });
      expect(result.content).toEqual([{ type: "text", text: "pong" }]);
      expect(rawRequest).toHaveBeenCalledWith(
        "demo",
        { method: "tools/call", params: { name: "ping", arguments: {} } },
        expect.anything(),
        expect.objectContaining({ timeout: expect.any(Number) })
      );

      // Streamable HTTP session ID must NOT be accepted on legacy POST /messages
      const crossRes = await fetch(`${baseUrl}/messages?sessionId=${transport.sessionId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" }),
      });
      expect(crossRes.status).toBe(404);

      await transport.terminateSession();
      await client.close();
      expect(endpoint.getStats().activeClients).toBe(0);
    } finally {
      await stop();
    }
  });

  it("rejects non-initialize POST/DELETE without session ID (400) and unknown session IDs (404)", async () => {
    const { baseUrl, stop } = await startTestApp();
    try {
      const noSessionPost = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(noSessionPost.status).toBe(400);

      const noSessionDelete = await fetch(`${baseUrl}/mcp`, { method: "DELETE" });
      expect(noSessionDelete.status).toBe(400);

      const unknownSession = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Session-Id": "non-existent-session",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      expect(unknownSession.status).toBe(404);
    } finally {
      await stop();
    }
  });
});
