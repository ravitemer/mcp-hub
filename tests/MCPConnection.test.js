import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import logger from "../src/utils/logger.js";
import { MCPConnection } from "../src/MCPConnection.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  ConnectionError,
  ToolError,
  ResourceError,
  wrapError,
} from "../src/utils/errors.js";

// Mock MCP SDK
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: vi.fn(function () {
    return {
      connect: vi.fn(),
      close: vi.fn(),
      request: vi.fn(),
      setNotificationHandler: vi.fn(),
      getServerVersion: vi.fn(() => ({ name: "test-server", version: "1" })),
    };
  }),
}));

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  getDefaultEnvironment: vi.fn(() => ({})),
  StdioClientTransport: vi.fn(function () {
    return {
      close: vi.fn(),
      stderr: {
        on: vi.fn(),
      },
      onerror: null,
      onclose: null,
    };
  }),
}));

// Mock logger
vi.mock("../src/utils/logger.js", () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

describe("MCPConnection", () => {
  let connection;
  let client;
  let transport;
  let mockConfig;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();

    mockConfig = {
      command: "test-server",
      type: "stdio",
      args: ["--port", "3000"],
      env: { TEST_ENV: "value" },
    };

    // Setup client mock
    client = new Client();
    Client.mockImplementationOnce(function () {
      return client;
    });

    // Setup transport mock
    transport = new StdioClientTransport();
    StdioClientTransport.mockImplementationOnce(function () {
      return transport;
    });

    // Create connection instance
    connection = new MCPConnection("test-server", mockConfig);
  });

  afterEach(() => vi.useRealTimers());

  describe("Connection Lifecycle", () => {
    it("does not open a transport for disabled servers", async () => {
      const disabled = new MCPConnection("disabled", { ...mockConfig, disabled: true });
      await disabled.connect();
      expect(disabled.status).toBe("disabled");
      expect(disabled.transport).toBeNull();
      expect(client.connect).not.toHaveBeenCalled();
    });

    it("should initialize in disconnected state", () => {
      expect(connection.status).toBe("disconnected");
      expect(connection.error).toBeNull();
      expect(connection.tools).toEqual([]);
      expect(connection.resources).toEqual([]);
      expect(connection.resourceTemplates).toEqual([]);
    });

    it("should connect successfully", async () => {
      // Mock successful capability discovery
      client.request.mockImplementation(async ({ method }) => {
        switch (method) {
          case "tools/list":
            return { tools: [{ name: "test-tool" }] };
          case "resources/list":
            return { resources: [{ uri: "test://resource" }] };
          case "resources/templates/list":
            return { resourceTemplates: [{ uriTemplate: "test://{param}" }] };
        }
      });

      await connection.connect();

      expect(connection.status).toBe("connected");
      expect(connection.error).toBeNull();
      expect(connection.tools).toHaveLength(1);
      expect(connection.resources).toHaveLength(1);
      expect(connection.resourceTemplates).toHaveLength(1);
    });

    it("should handle connection errors", async () => {
      const error = new Error("Connection failed");
      client.connect.mockRejectedValueOnce(error);

      await expect(connection.connect()).rejects.toThrow(
        new ConnectionError('Failed to connect to "test-server" MCP server: Connection failed', {
          server: "test-server",
          error: error.message,
        })
      );
      expect(connection.status).toBe("disconnected");
      expect(connection.error).toBe(error.message);
    });

    it("should handle transport errors", async () => {
      await connection.connect();

      const error = new Error("Transport error");
      client.onerror(error);
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining(error.message));
      expect(connection.status).toBe("connected");
    });

    it("should handle transport close", async () => {
      const closed = vi.fn();
      connection.on("connectionClosed", closed);
      await connection.connect();
      client.onclose();
      expect(closed).toHaveBeenCalledWith({ server: "test-server", type: "stdio" });
      expect(connection.startTime).toBeNull();
    });

    it("should handle stderr output", async () => {
      let stderrCallback;
      transport.stderr.on.mockImplementation((event, cb) => {
        if (event === "data") stderrCallback = cb;
      });

      await connection.connect();

      stderrCallback(Buffer.from("Error output"));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("Error output"));
      expect(connection.error).toBeNull();
    });

    it("terminates a remote session before closing its transport", async () => {
      const terminateSession = vi.fn();
      connection.transport = { sessionId: "test", terminateSession, close: vi.fn() };
      const { close } = connection.transport;
      await connection.disconnect();
      expect(terminateSession).toHaveBeenCalledOnce();
      expect(terminateSession).toHaveBeenCalledBefore(close);
      expect(connection.transport).toBeNull();
    });

    it("closes the transport even when session termination fails", async () => {
      const terminateSession = vi.fn().mockRejectedValue(new Error("Offline"));
      const close = vi.fn();
      connection.transport = { sessionId: "test", terminateSession, close };
      await connection.disconnect();
      expect(terminateSession).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(connection.transport).toBeNull();
    });

    it("should disconnect cleanly", async () => {
      await connection.connect();
      await connection.disconnect();

      expect(transport.close).toHaveBeenCalled();
      expect(connection.status).toBe("disconnected");
      expect(connection.client).toBeNull();
      expect(connection.transport).toBeNull();
    });
  });

  describe("Capability Discovery", () => {
    it("should handle partial capabilities", async () => {
      // Only tools supported
      client.request.mockImplementation(async ({ method }) => {
        if (method === "tools/list") {
          return { tools: [{ name: "test-tool" }] };
        }
        throw new Error("Not supported");
      });

      await connection.connect();

      expect(connection.tools).toHaveLength(1);
      expect(connection.resources).toHaveLength(0);
      expect(connection.resourceTemplates).toHaveLength(0);
    });

    it("should handle capability update errors", async () => {
      await connection.connect();
      connection.tools = [{ name: "stale" }];
      client.request.mockRejectedValue(new Error("Update failed"));

      await connection.updateCapabilities();

      expect(connection.tools).toEqual([]);
      expect(connection.resources).toEqual([]);
      expect(connection.resourceTemplates).toEqual([]);
    });
  });

  describe("Tool Execution", () => {
    beforeEach(async () => {
      client.request.mockImplementation(async ({ method }) => {
        switch (method) {
          case "tools/list":
            return { tools: [{ name: "test-tool" }] };
          case "tools/call":
            return { output: "success" };
        }
      });

      await connection.connect();
    });

    it("should execute tool successfully", async () => {
      const result = await connection.callTool("test-tool", { param: "value" });

      expect(result).toEqual({ output: "success" });
      expect(client.request).toHaveBeenCalledWith(
        {
          method: "tools/call",
          params: {
            name: "test-tool",
            arguments: { param: "value" },
          },
        },
        expect.any(Object),
        undefined
      );
    });

    it("should throw error for non-existent tool", async () => {
      await expect(connection.callTool("invalid-tool", {})).rejects.toThrow(
        new ToolError("Tool not found", {
          server: "test-server",
          tool: "invalid-tool",
          availableTools: ["test-tool"],
        })
      );
    });

    it("should throw error when not connected", async () => {
      connection.client = null;

      await expect(connection.callTool("test-tool", {})).rejects.toThrow(
        new ToolError("Server not initialized", {
          server: "test-server",
          tool: "test-tool",
        })
      );
    });

    it("should handle tool execution errors", async () => {
      const error = new Error("Tool failed");
      client.request.mockRejectedValueOnce(error);

      await expect(connection.callTool("test-tool", {})).rejects.toThrow(
        wrapError(error, "TOOL_EXECUTION_ERROR", {
          server: "test-server",
          tool: "test-tool",
          args: {},
        })
      );
    });
  });

  describe("Resource Access", () => {
    beforeEach(async () => {
      client.request.mockImplementation(async ({ method }) => {
        switch (method) {
          case "resources/list":
            return { resources: [{ uri: "test://resource" }] };
          case "resources/templates/list":
            return {
              resourceTemplates: [{ uriTemplate: "template://{param}" }],
            };
          case "resources/read":
            return { content: "resource content" };
        }
      });

      await connection.connect();
    });

    it("should read resource successfully", async () => {
      const result = await connection.readResource("test://resource");

      expect(result).toEqual({ content: "resource content" });
      expect(client.request).toHaveBeenCalledWith(
        {
          method: "resources/read",
          params: { uri: "test://resource" },
        },
        expect.any(Object),
        undefined
      );
    });

    it("should handle template resources", async () => {
      const result = await connection.readResource("template://value");

      expect(result).toEqual({ content: "resource content" });
    });

    it("delegates unlisted URIs to the server and propagates rejection", async () => {
      client.request.mockRejectedValueOnce(new Error("Resource not found"));
      await expect(connection.readResource("invalid://resource")).rejects.toThrow(/Resource not found/);
      expect(client.request).toHaveBeenCalledWith(
        { method: "resources/read", params: { uri: "invalid://resource" } }, expect.any(Object), undefined
      );
    });

    it("should throw error when not connected", async () => {
      connection.client = null;

      await expect(connection.readResource("test://resource")).rejects.toThrow(
        new ResourceError("Server not initialized", {
          server: "test-server",
          uri: "test://resource",
        })
      );
    });

    it("should handle resource read errors", async () => {
      const error = new Error("Read failed");
      client.request.mockRejectedValueOnce(error);

      await expect(connection.readResource("test://resource")).rejects.toThrow(
        wrapError(error, "RESOURCE_READ_ERROR", {
          server: "test-server",
          uri: "test://resource",
        })
      );
    });
  });

  describe("Server Info", () => {
    beforeEach(async () => {
      await connection.connect();
    });

    it("should report server info correctly", async () => {
      // Mock successful capability discovery
      client.request.mockImplementation(async ({ method }) => {
        switch (method) {
          case "tools/list":
            return { tools: [{ name: "test-tool" }] };
          case "resources/list":
            return { resources: [{ uri: "test://resource" }] };
          case "resources/templates/list":
            return {
              resourceTemplates: [{ uriTemplate: "template://{param}" }],
            };
        }
      });

      await connection.updateCapabilities();
      const info = connection.getServerInfo();

      expect(info).toMatchObject({
        serverInfo: { name: "test-server", version: "1" },
        transportType: "stdio",
        name: "test-server",
        status: "connected",
        error: null,
        capabilities: {
          tools: [{ name: "test-tool" }],
          resources: [{ uri: "test://resource" }],
          resourceTemplates: [{ uriTemplate: "template://{param}" }],
        },
        uptime: 0,
        lastStarted: expect.any(String),
      });
    });

    it("should calculate uptime", () => {
      vi.advanceTimersByTime(5000);

      const info = connection.getServerInfo();
      expect(info.uptime).toBe(5);
    });

    it("should report zero uptime when disconnected", () => {
      vi.advanceTimersByTime(5000);
      connection.startTime = null;

      const info = connection.getServerInfo();
      expect(info.uptime).toBe(0);
    });
  });

  describe("Remote URL placeholder resolution (#134)", () => {
    it("resolves server-local env placeholders in remote url and passes resolved url to OAuth provider", async () => {
      vi.useRealTimers();
      const remoteConn = new MCPConnection(
        "remote-env",
        {
          type: "sse",
          env: { TARGET_URL: "https://resolved.example.test/mcp" },
          url: "${TARGET_URL}",
        },
        null,
        "http://127.0.0.1:37373"
      );

      const captured = {};
      const httpTransport = { close: vi.fn(), onerror: null, onclose: null };
      vi.spyOn(remoteConn, "_createOAuthProvider").mockImplementation((url) => {
        captured.oauthUrl = url;
        return { stub: true };
      });
      vi.spyOn(remoteConn, "_createStreambleHTTPTransport").mockImplementation(
        async (_auth, resolvedConfig) => {
          captured.transportUrl = resolvedConfig.url;
          return httpTransport;
        }
      );

      client.connect.mockResolvedValueOnce(undefined);
      client.request.mockResolvedValue({});
      Client.mockImplementationOnce(function () {
        return client;
      });

      await remoteConn.connect();

      expect(captured.oauthUrl).toBe("https://resolved.example.test/mcp");
      expect(captured.transportUrl).toBe("https://resolved.example.test/mcp");
      expect(remoteConn.status).toBe("connected");
    });

    it("resolves ${cmd: ...} placeholders in remote url", async () => {
      vi.useRealTimers();
      const remoteConn = new MCPConnection(
        "remote-cmd",
        {
          type: "sse",
          url: "${cmd: node -e \"process.stdout.write('https://cmd.example.test/mcp')\"}",
        },
        null,
        "http://127.0.0.1:37373"
      );

      let oauthUrl;
      let transportUrl;
      vi.spyOn(remoteConn, "_createOAuthProvider").mockImplementation((url) => {
        oauthUrl = url;
        return { stub: true };
      });
      vi.spyOn(remoteConn, "_createStreambleHTTPTransport").mockImplementation(
        async (_auth, resolvedConfig) => {
          transportUrl = resolvedConfig.url;
          return { close: vi.fn(), onerror: null, onclose: null };
        }
      );

      client.connect.mockResolvedValueOnce(undefined);
      client.request.mockResolvedValue({});
      Client.mockImplementationOnce(function () {
        return client;
      });

      await remoteConn.connect();

      expect(oauthUrl).toBe("https://cmd.example.test/mcp");
      expect(transportUrl).toBe("https://cmd.example.test/mcp");
    });

    it("fails cleanly when resolved remote url is invalid", async () => {
      vi.useRealTimers();
      const remoteConn = new MCPConnection(
        "remote-bad",
        {
          type: "sse",
          env: { BAD_URL: "not-a-valid-url" },
          url: "${BAD_URL}",
        },
        null,
        "http://127.0.0.1:37373"
      );

      await expect(remoteConn.connect()).rejects.toThrow(/Invalid resolved URL/);
    });
  });
});
