import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import Provider from "../src/utils/oauth-provider.js";
import {
  callbackParams,
  finishAuthorization,
  startCustomCallbackListener,
} from "../src/utils/oauth-callback.js";
import { EnvResolver } from "../src/utils/env-resolver.js";
import { ConfigManager } from "../src/utils/config.js";
import { redactValue } from "../src/utils/logger.js";
import { MCPConnection } from "../src/MCPConnection.js";

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

describe("Static OAuth client credentials & MCP 2025-11-25 OAuth features", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "mcphub-oauth-static-"));
    vi.stubEnv("XDG_DATA_HOME", tmpDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns static clientId/clientSecret, scopes, redirectUri, and clientMetadataUrl without writing secrets to disk", async () => {
    const provider = new Provider({
      serverName: "slack",
      serverUrl: "https://mcp.slack.com/mcp",
      hubServerUrl: "http://localhost:37373",
      oauthConfig: {
        clientId: "static-client-id",
        clientSecret: "top-secret-value",
        scopes: ["channels:read", "chat:write"],
        redirectUri: "http://127.0.0.1:3118/callback",
        clientMetadataUrl: "https://app.example.com/oauth/client.json",
      },
    });

    expect(provider.hasStaticClient).toBe(true);
    expect(provider.redirectUrl).toBe("http://127.0.0.1:3118/callback");
    expect(provider.clientMetadataUrl).toBe("https://app.example.com/oauth/client.json");
    expect(provider.needsCustomCallbackListener()).toBe(true);

    expect(provider.clientMetadata).toMatchObject({
      redirect_uris: ["http://127.0.0.1:3118/callback"],
      token_endpoint_auth_method: "client_secret_post",
      scope: "channels:read chat:write",
    });

    expect(await provider.clientInformation()).toEqual({
      client_id: "static-client-id",
      client_secret: "top-secret-value",
    });

    // saveClientInformation must be a no-op for static credentials
    await provider.saveClientInformation({ client_id: "overwritten" });
    expect(await provider.clientInformation()).toEqual({
      client_id: "static-client-id",
      client_secret: "top-secret-value",
    });

    // invalidateCredentials('all') clears tokens/verifier but preserves static client config
    await provider.saveTokens({ access_token: "tok-1" });
    await provider.saveCodeVerifier("ver-1");
    expect(await provider.tokens()).toEqual({ access_token: "tok-1" });

    await provider.invalidateCredentials("all");
    expect(await provider.tokens()).toBeNull();
    expect(await provider.codeVerifier()).toBeUndefined();
    expect(await provider.clientInformation()).toEqual({
      client_id: "static-client-id",
      client_secret: "top-secret-value",
    });
  });

  it("invalidates dynamic clientInfo and tokens cleanly on invalidateCredentials", async () => {
    const provider = new Provider({
      serverName: "dynamic-srv",
      serverUrl: "https://dynamic.example.com/mcp",
      hubServerUrl: "http://localhost:37373",
    });

    await provider.saveClientInformation({ client_id: "dyn-1" });
    await provider.saveTokens({ access_token: "tok-dyn" });
    await provider.saveCodeVerifier("ver-dyn");

    await provider.invalidateCredentials("tokens");
    expect(await provider.tokens()).toBeNull();
    expect(await provider.clientInformation()).toEqual({ client_id: "dyn-1" });

    await provider.invalidateCredentials("all");
    expect(await provider.clientInformation()).toBeNull();
    expect(await provider.codeVerifier()).toBeUndefined();
  });

  it("does not request a custom listener when redirectUri shares the hub port or is non-loopback", () => {
    const samePort = new Provider({
      serverName: "same",
      serverUrl: "https://example.com/mcp",
      hubServerUrl: "http://localhost:37373",
      oauthConfig: { redirectUri: "http://localhost:37373/api/oauth/callback" },
    });
    expect(samePort.needsCustomCallbackListener()).toBe(false);

    const httpsRemote = new Provider({
      serverName: "remote",
      serverUrl: "https://example.com/mcp",
      hubServerUrl: "http://localhost:37373",
      oauthConfig: { redirectUri: "https://callback.example.com/oauth" },
    });
    expect(httpsRemote.needsCustomCallbackListener()).toBe(false);
  });

  it("serves custom loopback callback without server_name query param and enforces Host/method/path", async () => {
    const port = await getFreePort();
    const redirectUri = `http://127.0.0.1:${port}/oauth/slack`;
    const provider = new Provider({
      serverName: "slack",
      serverUrl: "https://mcp.slack.com/mcp",
      hubServerUrl: "http://localhost:37373",
      oauthConfig: { clientId: "cid", redirectUri },
    });

    const handleAuthCallback = vi.fn().mockResolvedValue(undefined);
    const reconnect = vi.fn().mockResolvedValue(undefined);
    const conn = { name: "slack", authProvider: provider, handleAuthCallback, reconnect };
    const hub = {
      connections: new Map([["slack", conn]]),
      getConnection: (name) => (name === "slack" ? conn : undefined),
    };

    const state = provider.state();
    const listener = await startCustomCallbackListener({
      redirectUrl: redirectUri,
      serverName: "slack",
      onCallback: (url) => finishAuthorization(hub, callbackParams(url)),
    });

    try {
      // Wrong path -> 404
      const wrongPath = await fetch(`http://127.0.0.1:${port}/other`);
      expect(wrongPath.status).toBe(404);
      expect(wrongPath.headers.get("content-security-policy")).toContain("default-src 'none'");

      // Wrong method -> 405
      const wrongMethod = await fetch(redirectUri, { method: "POST" });
      expect(wrongMethod.status).toBe(405);

      // Cross-origin header -> 403
      const badOrigin = await fetch(`${redirectUri}?code=abc&state=${state}`, {
        headers: { Origin: "https://evil.example" },
      });
      expect(badOrigin.status).toBe(403);

      // Valid callback with no server_name query param -> 200 & exchanges code
      const okRes = await fetch(`${redirectUri}?code=auth-code-123&state=${state}`);
      expect(okRes.status).toBe(200);
      expect(await okRes.text()).toContain("Authorization successful.");
      expect(handleAuthCallback).toHaveBeenCalledWith("auth-code-123");
    } finally {
      await listener.close();
    }
  });

  it("completes manual callback for fixed redirectUri without server_name via constant-time state lookup", async () => {
    const provider = new Provider({
      serverName: "slack",
      serverUrl: "https://mcp.slack.com/mcp",
      hubServerUrl: "http://localhost:37373",
      oauthConfig: { clientId: "cid", redirectUri: "http://127.0.0.1:3118/callback" },
    });
    const handleAuthCallback = vi.fn().mockResolvedValue(undefined);
    const conn = { name: "slack", authProvider: provider, handleAuthCallback, reconnect: vi.fn() };
    const hub = {
      connections: new Map([["slack", conn]]),
      getConnection: (name) => (name === "slack" ? conn : undefined),
    };

    const state = provider.state();
    const url = new URL(`http://127.0.0.1:3118/callback?code=manual-code&state=${state}`);
    expect(await finishAuthorization(hub, callbackParams(url), url)).toBe("ok");
    expect(handleAuthCallback).toHaveBeenCalledWith("manual-code");
  });

  it("resolves ${ENV} placeholders inside oauth config fields", async () => {
    vi.stubEnv("SLACK_CID", "cid-from-env");
    vi.stubEnv("SLACK_CSEC", "sec-from-env");
    vi.stubEnv("SLACK_SCOPE", "channels:read");
    const resolver = new EnvResolver();
    const resolved = await resolver.resolveConfig({
      url: "https://mcp.slack.com/mcp",
      oauth: {
        clientId: "${SLACK_CID}",
        clientSecret: "${SLACK_CSEC}",
        scopes: ["${SLACK_SCOPE}", "users:read"],
        redirectUri: "http://127.0.0.1:3118/callback",
      },
    });
    expect(resolved.oauth).toEqual({
      clientId: "cid-from-env",
      clientSecret: "sec-from-env",
      scopes: ["channels:read", "users:read"],
      redirectUri: "http://127.0.0.1:3118/callback",
    });
  });

  it("validates oauth config schema and detects oauth config diffs", async () => {
    const cfgPath = join(tmpDir, "servers.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          slack: {
            url: "https://mcp.slack.com/mcp",
            oauth: {
              clientId: "cid-1",
              scopes: ["channels:read"],
              redirectUri: "http://127.0.0.1:3118/callback",
              clientMetadataUrl: "https://app.example.com/client.json",
              tokenEndpointAuthMethod: "client_secret_post",
            },
          },
        },
      })
    );
    const mgr = new ConfigManager(cfgPath);
    await mgr.loadConfig();
    expect(mgr.getConfig().mcpServers.slack.oauth.clientId).toBe("cid-1");

    // Reject non-HTTPS clientMetadataUrl
    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          bad: {
            url: "https://mcp.example.com/mcp",
            oauth: { clientMetadataUrl: "http://example.com/client.json" },
          },
        },
      })
    );
    await expect(new ConfigManager(cfgPath).loadConfig()).rejects.toThrow(/HTTPS URL/);

    // Reject invalid redirectUri protocol
    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          bad: {
            url: "https://mcp.example.com/mcp",
            oauth: { redirectUri: "javascript:alert(1)" },
          },
        },
      })
    );
    await expect(new ConfigManager(cfgPath).loadConfig()).rejects.toThrow(/http: or https:/);
  });

  it("redacts camelCase OAuth secrets in logger while preserving public clientId", () => {
    const redacted = redactValue({
      oauth: {
        clientId: "public-id",
        clientSecret: "super-secret",
        accessToken: "tok-abc",
        refreshToken: "ref-xyz",
        codeVerifier: "pkce-123",
      },
    });
    expect(redacted.oauth.clientId).toBe("public-id");
    expect(redacted.oauth.clientSecret).toBe("[REDACTED]");
    expect(redacted.oauth.accessToken).toBe("[REDACTED]");
    expect(redacted.oauth.refreshToken).toBe("[REDACTED]");
    expect(redacted.oauth.codeVerifier).toBe("[REDACTED]");
  });

  it("classifies OAuth/DCR/403 errors to skip SSE fallback and formats HTML & DCR hints", () => {
    const conn = new MCPConnection(
      "figma",
      { url: "https://mcp.figma.com/mcp", type: "sse" },
      null,
      "http://localhost:37373"
    );

    const dcr403 = Object.assign(new Error("Dynamic client registration failed: HTTP 403"), { code: 403 });
    expect(conn._isOAuthOrRegistrationError(dcr403)).toBe(true);
    expect(conn._formatConnectionError(dcr403).message).toContain('"oauth"');
    expect(conn._formatConnectionError(dcr403).message).toContain("clientId");

    const noDcr = new Error("Incompatible auth server: does not support dynamic client registration");
    expect(conn._isOAuthOrRegistrationError(noDcr)).toBe(true);
    expect(conn._formatConnectionError(noDcr).message).toContain("pre-registered OAuth app");

    const htmlErr = new Error('Unexpected token \'<\', "<!DOCTYPE "... is not valid JSON');
    expect(conn._formatConnectionError(htmlErr).message).toContain("HTML page instead of JSON/MCP data");

    // Normal 404/405 transport error should NOT skip SSE fallback
    const methodNotAllowed = Object.assign(new Error("Streamable HTTP error: 405"), { code: 405 });
    expect(conn._isOAuthOrRegistrationError(methodNotAllowed)).toBe(false);
  });
});
