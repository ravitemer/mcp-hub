import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import EventEmitter from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallToolRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { MCPConnection } from "../src/MCPConnection.js";
import { MCPServerEndpoint } from "../src/mcp/server.js";
import { DevWatcher } from "../src/utils/dev-watcher.js";
import { EnvResolver } from "../src/utils/env-resolver.js";
import { ConfigManager } from "../src/utils/config.js";

vi.mock("open", () => ({ default: vi.fn().mockResolvedValue(undefined) }));

describe("Deep audit security & stability regressions", () => {
  describe("MCPConnection OAuth URL scheme & marketplace displayName", () => {
    it("refuses non-HTTPS authorization URLs (file://, vscode://, remote http://)", async () => {
      const conn = new MCPConnection("oauth-srv", { type: "sse", url: "https://example.com/mcp" });
      for (const badUrl of [
        "file:///etc/passwd",
        "vscode://malicious/open",
        "http://evil.example/auth",
      ]) {
        conn.authorizationUrl = badUrl;
        await expect(conn.authorize()).rejects.toThrow(/Refusing to open non-HTTPS/);
      }

      conn.authorizationUrl = "https://auth.example.com/authorize?client_id=1";
      const res = await conn.authorize();
      expect(res.authorizationUrl).toBe(conn.authorizationUrl);

      conn.authorizationUrl = "http://localhost:8080/authorize";
      const localRes = await conn.authorize();
      expect(localRes.authorizationUrl).toBe(conn.authorizationUrl);
    });

    it("preserves configured server name and resolves fallback description from marketplace.cache.registry.servers", () => {
      const mockMarketplace = {
        cache: {
          registry: {
            servers: [
              { id: "context7", name: "Context7 Docs", description: "Fresh docs" },
            ],
          },
        },
      };
      const conn = new MCPConnection("context7", { type: "stdio", command: "node" }, mockMarketplace);
      expect(conn.displayName).toBe("context7");
      expect(conn.description).toBe("Fresh docs");

      const namedConn = new MCPConnection(
        "context7",
        { type: "stdio", command: "node", name: "My Context7" },
        mockMarketplace
      );
      expect(namedConn.displayName).toBe("My Context7");
    });
  });

  describe("MCPServerEndpoint error handling, capability sync, and async notification safety", () => {
    it("throws InvalidParams (not ReferenceError) for unknown tool and empty resource URI", async () => {
      const hub = Object.assign(new EventEmitter(), {
        connections: new Map(),
        rawRequest: vi.fn(),
      });
      const endpoint = new MCPServerEndpoint(hub);
      const server = endpoint.createServer();

      const callHandler = server._requestHandlers.get("tools/call");
      await expect(
        callHandler({ method: "tools/call", params: { name: "missing__tool", arguments: {} } }, {})
      ).rejects.toMatchObject({ message: expect.stringContaining("missing__tool") });

      const readHandler = server._requestHandlers.get("resources/read");
      await expect(
        readHandler({ method: "resources/read", params: { uri: "unknown__res" } }, {})
      ).rejects.toMatchObject({ message: expect.stringContaining("unknown__res") });

      // Ensure schemas stay imported cleanly
      expect(CallToolRequestSchema).toBeDefined();
      expect(ReadResourceRequestSchema).toBeDefined();
      await endpoint.close();
    });

    it("swallows async rejection in notifyCapabilityChanges and syncs on serversChanged", async () => {
      const conn = {
        name: "demo",
        status: "connected",
        disabled: false,
        tools: [{ name: "ping" }],
        resources: [],
        resourceTemplates: [],
        prompts: [],
      };
      const hub = Object.assign(new EventEmitter(), {
        connections: new Map([["demo", conn]]),
      });
      const endpoint = new MCPServerEndpoint(hub);
      const sendToolListChanged = vi.fn().mockRejectedValue(new Error("client gone"));
      endpoint.clients.set("s1", { server: { sendToolListChanged }, cleanup: vi.fn() });

      // Mutate connection tools and emit serversChanged
      conn.tools = [{ name: "ping" }, { name: "pong" }];
      hub.emit("serversChanged", { server: "demo" });
      await new Promise((r) => setTimeout(r, 10));

      expect(sendToolListChanged).toHaveBeenCalledOnce();
      expect(endpoint.registeredCapabilities.tools.has("demo__pong")).toBe(true);

      await endpoint.close();
      expect(hub.listenerCount("serversChanged")).toBe(0);
    });
  });

  describe("DevWatcher normalization and ignore list", () => {
    let dir;
    let watcher;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "mcphub-devwatch-reg-"));
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
      writeFileSync(join(dir, "src", "app.js"), "export const a = 1;\n");
      writeFileSync(join(dir, "node_modules", "pkg", "dep.js"), "export const b = 2;\n");
    });

    afterEach(async () => {
      if (watcher) {
        await watcher.stop();
        watcher = null;
      }
      rmSync(dir, { recursive: true, force: true });
    });

    it("normalizes config passed to start() and excludes node_modules", async () => {
      watcher = new DevWatcher("srv", { cwd: dir });
      await watcher.start({ cwd: dir });

      expect(watcher.getStatus().enabled).toBe(true);
      expect(watcher.getStatus().isWatching).toBe(true);
      const watched = watcher.watcher.getWatched();
      const allWatchedPaths = Object.keys(watched).join("\n");
      expect(allWatchedPaths).not.toContain("node_modules");
    });
  });

  describe("EnvResolver braces inside ${cmd:}, null-prototype lookup, and intra-env refs", () => {
    it("handles nested curly braces inside ${cmd: ...} and intra-env variable references", async () => {
      const resolver = new EnvResolver({ strict: true });
      const resolved = await resolver.resolveConfig(
        {
          env: {
            BASE_HOST: "api.example.test",
            FULL_URL: "https://${BASE_HOST}/v1",
          },
          args: ["${cmd: node -e \"const o = {a: 42}; process.stdout.write(String(o.a))\"}"],
        },
        ["env", "args"]
      );

      expect(resolved.env.FULL_URL).toBe("https://api.example.test/v1");
      expect(resolved.args[0]).toBe("42");
    });

    it("does not resolve Object.prototype properties such as ${toString}", async () => {
      const resolver = new EnvResolver({ strict: true });
      await expect(
        resolver.resolveConfig({ url: "https://${toString}.example" }, ["url"])
      ).rejects.toThrow("Variable 'toString' not found");
    });

    it("does not execute ${cmd:} placeholders when a server is disabled on startup or config reload", async () => {
      const markerDir = mkdtempSync(join(tmpdir(), "mcphub-disabled-cmd-"));
      const markerFile = join(markerDir, "ran");
      const cmdPlaceholder = `\${cmd: node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, '1')"}`;
      try {
        const disabledCfg = {
          type: "sse",
          disabled: true,
          url: "https://example.com/mcp",
          headers: { Authorization: `Bearer ${cmdPlaceholder}` },
        };
        const conn = new MCPConnection("disabled-srv", disabledCfg);
        await conn.connect();
        expect(conn.status).toBe("disabled");

        // Also test transitioning to disabled via connect(newConfig)
        const conn2 = new MCPConnection("reloaded-srv", {
          type: "sse",
          disabled: false,
          url: "https://example.com/mcp",
        });
        await conn2.connect(disabledCfg);
        expect(conn2.disabled).toBe(true);
        expect(conn2.status).toBe("disabled");

        const { existsSync } = await import("node:fs");
        expect(existsSync(markerFile)).toBe(false);
      } finally {
        rmSync(markerDir, { recursive: true, force: true });
      }
    });
  });

  describe("ConfigManager prototype-pollution, non-object & legacy empty-array guards", () => {
    it("normalizes legacy empty [] env/headers/mcpServers while rejecting non-empty arrays and prototype keys", async () => {
      const dir = mkdtempSync(join(tmpdir(), "mcphub-cfg-reg-"));
      try {
        const legacyCfg = join(dir, "legacy.json");
        writeFileSync(
          legacyCfg,
          JSON.stringify({
            mcpServers: {
              stdioSrv: { command: "echo", env: [] },
              sseSrv: { url: "https://example.com/mcp", env: [], headers: [] },
            },
          })
        );
        const loaded = await new ConfigManager(legacyCfg).loadConfig();
        expect(loaded.config.mcpServers.stdioSrv.env).toEqual({});
        expect(loaded.config.mcpServers.sseSrv.env).toEqual({});
        expect(loaded.config.mcpServers.sseSrv.headers).toEqual({});

        const emptyServersCfg = join(dir, "empty-servers.json");
        writeFileSync(emptyServersCfg, '{"mcpServers": []}');
        const emptyLoaded = await new ConfigManager(emptyServersCfg).loadConfig();
        expect(emptyLoaded.config.mcpServers).toEqual({});

        const nonEmptyArrayCfg = join(dir, "array.json");
        writeFileSync(nonEmptyArrayCfg, '{"mcpServers": ["bad"]}');
        await expect(new ConfigManager(nonEmptyArrayCfg).loadConfig()).rejects.toThrow(/must be an object/);

        const nonEmptyEnvCfg = join(dir, "bad-env.json");
        writeFileSync(nonEmptyEnvCfg, '{"mcpServers": {"s": {"command": "echo", "env": ["A=1"]}}}');
        await expect(new ConfigManager(nonEmptyEnvCfg).loadConfig()).rejects.toThrow(/invalid environment config/);

        const protoCfg = join(dir, "proto.json");
        writeFileSync(protoCfg, '{"mcpServers": {"__proto__": {"command": "echo"}}}');
        await expect(new ConfigManager(protoCfg).loadConfig()).rejects.toThrow(/Invalid server name/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("ConfigManager session-scoped disable overrides across global reloads", () => {
    it("preserves session-disabled and session-enabled project servers when global config changes", async () => {
      const dir = mkdtempSync(join(tmpdir(), "mcphub-session-override-"));
      try {
        const globalCfg = join(dir, "global.json");
        const projectCfg = join(dir, "project.json");
        writeFileSync(
          globalCfg,
          JSON.stringify({
            mcpServers: {
              globalOne: { command: "echo", args: ["g1"], disabled: false },
            },
          })
        );
        writeFileSync(
          projectCfg,
          JSON.stringify({
            mcpServers: {
              projOne: { command: "echo", args: ["p1"] },
              projTwo: { command: "echo", args: ["p2"], disabled: true },
              projThree: { command: "echo", args: ["p3"] },
            },
          })
        );

        const mgr = new ConfigManager([globalCfg, projectCfg]);
        await mgr.loadConfig();

        // Session-disable projOne (disk=false) and session-enable projTwo (disk=true)
        mgr.setSessionDisabled("projOne", true);
        mgr.setSessionDisabled("projTwo", false);
        expect(mgr.getConfig().mcpServers.projOne.disabled).toBe(true);
        expect(mgr.getConfig().mcpServers.projTwo.disabled).toBe(false);

        // User toggles globalOne on disk -> triggers reload of [globalCfg, projectCfg]
        writeFileSync(
          globalCfg,
          JSON.stringify({
            mcpServers: {
              globalOne: { command: "echo", args: ["g1"], disabled: true },
            },
          })
        );
        const reload1 = await mgr.loadConfig();
        expect(reload1.changes.modified).toEqual(["globalOne"]);
        expect(reload1.config.mcpServers.projOne.disabled).toBe(true);
        expect(reload1.config.mcpServers.projTwo.disabled).toBe(false);
        expect(Boolean(reload1.config.mcpServers.projThree.disabled)).toBe(false);

        // Re-enabling projOne back to match disk (false vs undefined) must not create a false diff on next reload
        mgr.setSessionDisabled("projOne", false);
        writeFileSync(
          globalCfg,
          JSON.stringify({
            mcpServers: {
              globalOne: { command: "echo", args: ["g1"], disabled: false },
            },
          })
        );
        const reload2 = await mgr.loadConfig();
        expect(reload2.changes.modified).toEqual(["globalOne"]);
        expect(Boolean(reload2.config.mcpServers.projOne.disabled)).toBe(false);
        expect(reload2.config.mcpServers.projTwo.disabled).toBe(false);

        // Clearing overrides on explicit hub restart restores clean on-disk state
        mgr.clearSessionDisabledOverrides();
        const reload3 = await mgr.loadConfig();
        expect(reload3.changes.modified).toEqual(["projTwo"]);
        expect(reload3.config.mcpServers.projTwo.disabled).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
