import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { isToolAllowed, filterTools, matchesToolPattern } from "../src/utils/tool-filter.js";
import { ConfigManager } from "../src/utils/config.js";
import { MCPConnection } from "../src/MCPConnection.js";
import { MCPHub } from "../src/MCPHub.js";
import { MCPServerEndpoint } from "../src/mcp/server.js";

vi.mock("../src/utils/logger.js", () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe("tool-filter matching", () => {
  it("matches exact names, * globs, ? single-char wildcards, and regex special chars safely", () => {
    expect(matchesToolPattern("get_issue", "get_issue")).toBe(true);
    expect(matchesToolPattern("get_issue", "get_*")).toBe(true);
    expect(matchesToolPattern("list_issues", "get_*")).toBe(false);
    expect(matchesToolPattern("delete_repo", "*_repo")).toBe(true);
    expect(matchesToolPattern("v1_read", "v?_read")).toBe(true);
    expect(matchesToolPattern("v10_read", "v?_read")).toBe(false);
    expect(matchesToolPattern("tool.a+b(1)", "tool.a+b(1)")).toBe(true);
    expect(matchesToolPattern("toolXa+b(1)", "tool.a+b(1)")).toBe(false);
    // Repeated wildcards must not stall
    expect(matchesToolPattern("a_very_long_tool_name_here", "a*****b")).toBe(false);
  });

  it("applies enabled_tools allowlist and lets disabled_tools override it", () => {
    const cfg = {
      enabled_tools: ["issue_*", "pr_list"],
      disabled_tools: ["issue_delete", "issue_close*"],
    };
    expect(isToolAllowed("issue_list", cfg)).toBe(true);
    expect(isToolAllowed("issue_create", cfg)).toBe(true);
    expect(isToolAllowed("pr_list", cfg)).toBe(true);
    expect(isToolAllowed("repo_delete", cfg)).toBe(false);
    expect(isToolAllowed("issue_delete", cfg)).toBe(false);
    expect(isToolAllowed("issue_close_all", cfg)).toBe(false);

    // Explicit empty allowlist disables all tools
    expect(isToolAllowed("anything", { enabled_tools: [] })).toBe(false);
    // No filter config allows all tools
    expect(isToolAllowed("anything", {})).toBe(true);
  });

  it("filters tool lists consistently", () => {
    const tools = [{ name: "a" }, { name: "b_read" }, { name: "b_delete" }];
    expect(
      filterTools(tools, { enabled_tools: ["b_*"], disabled_tools: ["*_delete"] }).map((t) => t.name)
    ).toEqual(["b_read"]);
  });
});

describe("ConfigManager tool filter validation", () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "mcphub-filter-cfg-"));
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("accepts valid disabled_tools/enabled_tools arrays and rejects invalid types", async () => {
    const cfgPath = join(tmpDir, "servers.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          gh: {
            command: "node",
            args: ["server.js"],
            enabled_tools: ["issue_*"],
            disabled_tools: ["issue_delete"],
          },
        },
      })
    );
    const mgr = new ConfigManager(cfgPath);
    await mgr.loadConfig();
    expect(mgr.getConfig().mcpServers.gh.enabled_tools).toEqual(["issue_*"]);
    expect(mgr.getConfig().mcpServers.gh.disabled_tools).toEqual(["issue_delete"]);

    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          gh: { command: "node", enabled_tools: "issue_*" },
        },
      })
    );
    await expect(new ConfigManager(cfgPath).loadConfig()).rejects.toThrow(/enabled_tools must be an array of strings/);

    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          gh: { command: "node", disabled_tools: [123] },
        },
      })
    );
    await expect(new ConfigManager(cfgPath).loadConfig()).rejects.toThrow(/disabled_tools must be an array of strings/);
  });
});

describe("MCPConnection filtering & nextCursor pagination", () => {
  it("blocks callTool for filtered-out tools and respects includeDisabled in getServerInfo", async () => {
    const conn = new MCPConnection(
      "github",
      {
        command: "node",
        type: "stdio",
        enabled_tools: ["issue_*"],
        disabled_tools: ["issue_delete"],
      },
      null,
      "http://localhost:37373"
    );
    conn.status = "connected";
    conn.tools = [
      { name: "issue_list", description: "List issues" },
      { name: "issue_delete", description: "Delete issue" },
      { name: "repo_delete", description: "Delete repo" },
    ];
    conn.client = {
      request: vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] }),
    };

    // Allowed tool executes normally
    const res = await conn.callTool("issue_list", {});
    expect(res.content[0].text).toBe("ok");
    expect(conn.client.request).toHaveBeenCalledTimes(1);

    // Explicitly disabled tool is blocked before hitting upstream
    await expect(conn.callTool("issue_delete", {})).rejects.toThrow(/disabled by server configuration/);
    // Tool outside enabled_tools allowlist is blocked before hitting upstream
    await expect(conn.callTool("repo_delete", {})).rejects.toThrow(/disabled by server configuration/);
    expect(conn.client.request).toHaveBeenCalledTimes(1);

    // getServerInfo returns all tools by default (for Neovim TUI toggling) and filtered when includeDisabled=false
    expect(conn.getServerInfo().capabilities.tools.map((t) => t.name)).toEqual([
      "issue_list",
      "issue_delete",
      "repo_delete",
    ]);
    expect(conn.getServerInfo({ includeDisabled: false }).capabilities.tools.map((t) => t.name)).toEqual([
      "issue_list",
    ]);
  });

  it("walks multi-page nextCursor responses across all capabilities and stops on repeated cursors", async () => {
    const conn = new MCPConnection("big", { command: "node", type: "stdio" }, null, "http://localhost:37373");
    conn.client = {
      request: vi.fn(async ({ method, params }) => {
        if (method === "tools/list") {
          if (!params?.cursor) {
            return { tools: [{ name: "t1" }, { name: "t2" }], nextCursor: "page2" };
          }
          if (params.cursor === "page2") {
            return { tools: [{ name: "t3" }], nextCursor: "page3" };
          }
          return { tools: [{ name: "t4" }] };
        }
        if (method === "resources/list") {
          // Looping cursor must terminate cleanly instead of hanging
          if (!params?.cursor) {
            return { resources: [{ uri: "file:///a" }], nextCursor: "loop" };
          }
          return { resources: [{ uri: "file:///b" }], nextCursor: "loop" };
        }
        if (method === "resources/templates/list") {
          return { resourceTemplates: [{ uriTemplate: "item://{id}" }] };
        }
        if (method === "prompts/list") {
          if (!params?.cursor) {
            return { prompts: [{ name: "p1" }], nextCursor: "p2" };
          }
          return { prompts: [{ name: "p2" }] };
        }
        return {};
      }),
    };

    await conn.updateCapabilities();

    expect(conn.tools.map((t) => t.name)).toEqual(["t1", "t2", "t3", "t4"]);
    expect(conn.resources.map((r) => r.uri)).toEqual(["file:///a", "file:///b"]);
    expect(conn.resourceTemplates.map((r) => r.uriTemplate)).toEqual(["item://{id}"]);
    expect(conn.prompts.map((p) => p.name)).toEqual(["p1", "p2"]);
  });
});

describe("MCPServerEndpoint server-side tool filtering & live updates", () => {
  it("hides filtered tools from tools/list, rejects tools/call for them, and updates in-place on filter config changes", async () => {
    const hub = new MCPHub({ mcpServers: {} }, { port: 37373 });
    const conn = new MCPConnection(
      "gh",
      {
        command: "node",
        type: "stdio",
        enabled_tools: ["issue_*"],
        disabled_tools: ["issue_delete"],
      },
      null,
      "http://localhost:37373"
    );
    conn.status = "connected";
    conn.tools = [
      { name: "issue_list", inputSchema: { type: "object" } },
      { name: "issue_delete", inputSchema: { type: "object" } },
      { name: "repo_delete", inputSchema: { type: "object" } },
    ];
    const disconnectSpy = vi.spyOn(hub, "disconnectServer");
    hub.connections.set("gh", conn);

    const endpoint = new MCPServerEndpoint(hub);
    const server = endpoint.createServer();

    const listHandler = server._requestHandlers.get(ListToolsRequestSchema.shape.method.value);
    const callHandler = server._requestHandlers.get(CallToolRequestSchema.shape.method.value);

    const listed = await listHandler({ method: "tools/list", params: {} });
    expect(listed.tools.map((t) => t.name)).toEqual(["gh__issue_list"]);

    await expect(
      callHandler({ method: "tools/call", params: { name: "gh__issue_delete", arguments: {} } })
    ).rejects.toThrow(/not found/);

    // Filter-only config update must NOT restart the connection, and must update /mcp live
    await hub.handleConfigUpdated(
      {
        mcpServers: {
          gh: {
            command: "node",
            type: "stdio",
            enabled_tools: ["issue_*", "repo_*"],
            disabled_tools: [],
          },
        },
      },
      {
        added: [],
        removed: [],
        modified: ["gh"],
        unchanged: [],
        details: { gh: { modifiedFields: ["enabled_tools", "disabled_tools"] } },
      }
    );

    expect(disconnectSpy).not.toHaveBeenCalled();
    const updatedList = await listHandler({ method: "tools/list", params: {} });
    expect(updatedList.tools.map((t) => t.name)).toEqual([
      "gh__issue_list",
      "gh__issue_delete",
      "gh__repo_delete",
    ]);

    await endpoint.close();
  });
});
