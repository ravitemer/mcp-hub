import { realpathSync } from "node:fs";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { clientHeaderPath, readBearer } from "./local-access.js";

export function bridgeSettings({ port, serverUrl, authFile }) {
  if (serverUrl !== undefined || authFile !== undefined) {
    if (port !== undefined || typeof serverUrl !== "string" || !authFile ||
        !/^https:\/\/[^/?#@\\\s]+\/?$/.test(serverUrl)) {
      throw new Error("Expected an HTTPS origin and separate client header file");
    }
    const url = new URL(serverUrl);
    if (url.username || url.password || url.protocol !== "https:") throw new Error("Invalid origin");
    if (/\/mcp-hub\/auth\/\d+(?:\.mcp)?\.header$/i.test(realpathSync(authFile).replaceAll("\\", "/"))) {
      throw new Error("Use a separate gateway credential");
    }
    return { origin: url.origin, file: authFile };
  }
  const number = port ?? 37373;
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw new Error("Invalid port");
  return { origin: "http://127.0.0.1:" + number, file: clientHeaderPath(number) };
}

// Forward protocol messages without creating another hub, loading any server
// definitions or replaying in-flight requests after a disconnect.
export async function runBridge(options) {
  const { origin, file } = bridgeSettings(options);
  const authorization = readBearer(file);
  const remote = new SSEClientTransport(new URL("/mcp", origin), {
    fetch(url, init) {
      const target = new URL(url);
      const path = (init.method || "GET") === "GET" ? "/mcp" : "/messages";
      if (target.origin !== origin || target.pathname !== path) throw new Error("Unexpected MCP endpoint");
      const headers = new Headers(init.headers);
      headers.set("Authorization", authorization);
      return fetch(target, { ...init, headers, redirect: "error" });
    },
  });
  const local = new StdioServerTransport();
  let closed = false;
  const timer = setTimeout(() => stop(true), 10000);
  function stop(failed = false) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    if (failed) {
      process.stderr.write("MCPHub connection lost. Check the running hub and client access, then reconnect.\n");
      process.exitCode = 1;
    }
    void remote.close();
    void local.close();
    process.stdin.pause();
  }
  process.stdin.once("end", () => stop());
  process.stdout.once("error", () => stop());
  process.once("SIGTERM", () => stop());
  process.once("SIGINT", () => stop());
  let sendChain = Promise.resolve();
  local.onerror = remote.onerror = () => stop(true);
  local.onmessage = message => {
    sendChain = sendChain.then(() => remote.send(message)).catch(() => stop(true));
  };
  remote.onmessage = message => { void local.send(message).catch(() => stop(true)); };
  try {
    await remote.start();
    clearTimeout(timer);
    if (!closed) await local.start();
  } catch {
    stop(true);
  }
}
