import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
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
