import { describe, it, expect, vi, beforeEach } from "vitest";
import { MCPHub } from "../src/MCPHub.js";
import { ConfigManager } from "../src/utils/config.js";
import { MCPConnection } from "../src/MCPConnection.js";
import logger from "../src/utils/logger.js";
import { ServerError } from "../src/utils/errors.js";

// Mock ConfigManager
vi.mock("../src/utils/config.js", () => {
  const MockConfigManager = vi.fn(function () {
    return {
      loadConfig: vi.fn(),
      watchConfig: vi.fn(),
      getConfig: vi.fn(),
      updateConfig: vi.fn(),
      on: vi.fn(),
    };
  });
  return { ConfigManager: MockConfigManager };
});

// Mock MCPConnection
vi.mock("../src/MCPConnection.js", () => {
  const MockConnection = vi.fn(function () {
    return {
      on: vi.fn(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      getServerInfo: vi.fn(),
      callTool: vi.fn(),
      readResource: vi.fn(),
    };
  });
  return { MCPConnection: MockConnection };
});

// Mock logger
vi.mock("../src/utils/logger.js", () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
  },
}));

describe("MCPHub", () => {
  let mcpHub;
  let mockConfig;
  let configManager;
  let connection;

  beforeEach(() => {
    vi.resetAllMocks();

    // Reset instance mocks
    mockConfig = {
      mcpServers: {
        server1: { host: "localhost", port: 3000 },
        server2: { host: "localhost", port: 3001, disabled: true },
      },
    };

    // Setup ConfigManager mock
    configManager = new ConfigManager();
    ConfigManager.mockImplementation(function () {
      return configManager;
    });
    configManager.getConfig.mockReturnValue(mockConfig);

    // Setup MCPConnection mock
    connection = new MCPConnection();
    MCPConnection.mockImplementationOnce(function () {
      return connection;
    });
    connection.getServerInfo.mockReturnValue({
      name: "server1",
      status: "connected",
    });

    // Create new MCPHub instance
    mcpHub = new MCPHub("config.json", { port: 37373 });
  });

  describe("Initialization", () => {
    it("should load config on initialize", async () => {
      await mcpHub.initialize();
      expect(mcpHub.configManager.loadConfig).toHaveBeenCalled();
    });

    it("should watch config when enabled", async () => {
      mcpHub = new MCPHub("config.json", { watch: true });
      await mcpHub.initialize();

      expect(mcpHub.configManager.watchConfig).toHaveBeenCalled();
    });

    it("should not watch config with object config", async () => {
      mcpHub = new MCPHub({ some: "config" }, { watch: true });
      await mcpHub.initialize();

      expect(mcpHub.configManager.watchConfig).not.toHaveBeenCalled();
    });

    it("should handle config changes when watching", async () => {
      mcpHub = new MCPHub("config.json", { watch: true });
      await mcpHub.initialize();

      // Get the config change handler
      const [[event, handler]] = mcpHub.configManager.on.mock.calls;
      expect(event).toBe("configChanged");

      // Simulate config change
      const newConfig = {
        mcpServers: {
          server3: { host: "localhost", port: 3002 },
        },
      };
      const changes = { added: ["server3"], removed: ["server1"], modified: [] };
      const updated = vi.fn();
      mcpHub.on("importantConfigChangeHandled", updated);
      await handler({ config: newConfig, changes });
      expect(updated).toHaveBeenCalledWith(changes);
      expect(mcpHub.connections.has("server1")).toBe(false);
      expect(mcpHub.connections.has("server3")).toBe(true);
      expect(mcpHub.getConnection("server3").connect).toHaveBeenCalledWith(newConfig.mcpServers.server3);
      expect(configManager.updateConfig).not.toHaveBeenCalled();
    });
  });

  describe("Server Management", () => {
    it("should start enabled servers from config", async () => {
      await mcpHub.initialize();

      expect(MCPConnection).toHaveBeenCalledWith(
        "server1",
        mockConfig.mcpServers.server1,
        undefined,
        "http://localhost:37373"
      );
      expect(mcpHub.connections.has("server1")).toBe(true);
    });

    it("retains disabled servers for later activation", async () => {
      await mcpHub.initialize();
      expect(MCPConnection).toHaveBeenCalledWith(
        "server2", mockConfig.mcpServers.server2, undefined, "http://localhost:37373"
      );
      expect(mcpHub.getConnection("server2")).not.toBe(connection);
      expect(logger.debug).toHaveBeenCalledWith("Skipping disabled MCP server 'server2'", { server: "server2" });
    });

    it("should handle server connection errors", async () => {
      const error = new Error("Connection failed");
      connection.connect.mockRejectedValueOnce(error);

      await expect(
        mcpHub.connectServer("server1", mockConfig.mcpServers.server1)
      ).rejects.toBe(error);
    });

    it("should disconnect server", async () => {
      await mcpHub.connectServer("server1", mockConfig.mcpServers.server1);
      await mcpHub.disconnectServer("server1");

      expect(connection.disconnect).toHaveBeenCalled();
      expect(mcpHub.getConnection("server1")).toBe(connection);
    });

    it("should handle disconnect errors", async () => {
      const error = new Error("Disconnect failed");
      connection.disconnect.mockRejectedValueOnce(error);

      await mcpHub.connectServer("server1", mockConfig.mcpServers.server1);
      await mcpHub.disconnectServer("server1");

      expect(logger.error).toHaveBeenCalledWith(
        "SERVER_DISCONNECT_ERROR",
        "Error disconnecting server: Disconnect failed",
        {
          server: "server1",
          error: error.message,
        },
        false
      );
      expect(mcpHub.getConnection("server1")).toBe(connection);
    });

    it("should disconnect all servers", async () => {
      await mcpHub.connectServer("server1", mockConfig.mcpServers.server1);
      await mcpHub.connectServer("server3", { host: "localhost", port: 3002 });
      const other = mcpHub.getConnection("server3");

      await mcpHub.disconnectAll();

      expect(mcpHub.connections.size).toBe(0);
      expect(connection.disconnect).toHaveBeenCalledTimes(1);
      expect(other.disconnect).toHaveBeenCalledTimes(1);
    });
  });

  describe("Server Operations", () => {
    beforeEach(async () => {
      await mcpHub.connectServer("server1", mockConfig.mcpServers.server1);
    });

    it("should call tool on server", async () => {
      const args = { param: "value" };
      await mcpHub.callTool("server1", "test-tool", args, { timeout: 500 });

      expect(connection.callTool).toHaveBeenCalledWith("test-tool", args, { timeout: 500 });
    });

    it("should throw error when calling tool on non-existent server", async () => {
      await expect(mcpHub.callTool("invalid", "test-tool", {})).rejects.toThrow(
        new ServerError("Server not found", {
          server: "invalid",
          operation: "tool_call",
          tool: "test-tool",
        })
      );
    });

    it("should read resource from server", async () => {
      await mcpHub.readResource("server1", "resource://test", { timeout: 600 });

      expect(connection.readResource).toHaveBeenCalledWith("resource://test", { timeout: 600 });
    });

    it("should throw error when reading resource from non-existent server", async () => {
      await expect(
        mcpHub.readResource("invalid", "resource://test")
      ).rejects.toThrow(
        new ServerError("Server not found", {
          server: "invalid",
          operation: "resource_read",
          uri: "resource://test",
        })
      );
    });
  });

  describe("Status Reporting", () => {
    beforeEach(async () => {
      await mcpHub.connectServer("server1", mockConfig.mcpServers.server1);
    });

    it("should get single server status", () => {
      const status = mcpHub.getServerStatus("server1");

      expect(status).toEqual({
        name: "server1",
        status: "connected",
      });
    });

    it("should throw error for non-existent server status", () => {
      expect(() => mcpHub.getServerStatus("invalid")).toThrow(
        new ServerError("Server not found", {
          server: "invalid",
        })
      );
    });

    it("should get all server statuses", () => {
      const statuses = mcpHub.getAllServerStatuses();

      expect(statuses).toEqual([
        {
          name: "server1",
          status: "connected",
        },
      ]);
    });
  });
});
