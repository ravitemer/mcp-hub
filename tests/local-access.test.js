import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync, statSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { bridgeSettings } from "../src/utils/stdio-bridge.js";
import { localAccess, clientHeaderPath, readBearer } from "../src/utils/local-access.js";
import { callbackParams, finishAuthorization } from "../src/utils/oauth-callback.js";
import Provider from "../src/utils/oauth-provider.js";
import { ConfigManager } from "../src/utils/config.js";
import { redactString, redactValue } from "../src/utils/logger.js";

let dir, access, file, credential;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mcphub-access-"));
  vi.stubEnv("XDG_STATE_HOME", dir);
  access = localAccess(32123);
  access.publish();
  file = join(dir, "mcp-hub/auth/32123.header");
  credential = readFileSync(file, "utf8").trim().slice("Authorization: ".length);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function status(headers, path = "/api/health", method = "GET") {
  const req = { method, path, headers: { host: "127.0.0.1:32123", ...headers } };
  const res = { set() { return this; }, sendStatus(code) { return code; } };
  return access.check(req, res, () => 200);
}

describe("local access", () => {
  it("limits the client credential to the MCP transport routes", () => {
    const path = clientHeaderPath(32123);
    const authorization = readBearer(path);
    if (process.getuid) expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(authorization).not.toBe(credential);
    for (const [route, method] of [["/mcp", "GET"], ["/mcp", "POST"], ["/mcp", "DELETE"], ["/messages", "POST"]]) {
      expect(status({ authorization }, route, method)).toBe(200);
      expect(status({ authorization: credential }, route, method)).toBe(401);
    }
    expect(status({ authorization }, "/mcp", "PUT")).toBe(401);
    expect(status({ authorization })).toBe(401);
    expect(status({ authorization }, "/api/hard-restart", "POST")).toBe(401);
    expect(status({ authorization: credential }, "/mcp/")).toBe(401);
    access.revoke();
    expect(existsSync(path)).toBe(false);
    expect(status({ authorization }, "/mcp")).toBe(401);
    expect(status({ authorization }, "/mcp", "POST")).toBe(401);
    expect(status({ authorization }, "/mcp", "DELETE")).toBe(401);
  });

  it("keeps gateway settings separate from local client and editor headers", () => {
    const serverUrl = "https://hub.example";
    const authFile = join(dir, "remote header");
    writeFileSync(authFile, "Authorization: Bearer demo\n", { mode: 0o600 });
    expect(bridgeSettings({})).toEqual({ origin: "http://127.0.0.1:37373", file: clientHeaderPath(37373) });
    expect(bridgeSettings({ serverUrl, authFile })).toEqual({ origin: serverUrl, file: authFile });
    expect(readBearer(authFile)).toBe("Bearer demo");
    for (const name of [file, clientHeaderPath(32123)]) {
      expect(() => bridgeSettings({ serverUrl, authFile: name })).toThrow();
    }
    for (const url of ["http://hub.example", "https://u@hub.example", serverUrl + "/path", serverUrl + "?q=1"]) {
      expect(() => bridgeSettings({ serverUrl: url, authFile })).toThrow();
    }
    expect(() => bridgeSettings({ port: 32123, serverUrl, authFile })).toThrow();
    expect(() => bridgeSettings({ port: 65536 })).toThrow();
    writeFileSync(authFile, "Authorization: Bearer demo\nExtra: header\n");
    expect(() => readBearer(authFile)).toThrow();
    if (process.getuid) {
      writeFileSync(authFile, "Authorization: Bearer demo");
      chmodSync(authFile, 0o644);
      expect(() => readBearer(authFile)).toThrow();
    }
  });

  it("uses a private credential, rotated at restart and revoked at exit", () => {
    expect(credential).toMatch(/^Bearer [a-f0-9]{64}$/);
    if (process.getuid) expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(status({ authorization: credential })).toBe(200);
    access.revoke();
    expect(existsSync(file)).toBe(false);
    expect(status({ authorization: credential })).toBe(401);
    access = localAccess(32123);
    access.publish();
    expect(status({ authorization: credential })).toBe(401);
  });
  it.each(["/api/health", "/api/events", "/api/servers", "/mcp", "/messages", "/api/hard-restart"])(
    "requires authentication on %s", path => {
      expect(status({}, path)).toBe(401);
      expect(status({ authorization: "Bearer invalid" }, path, "POST")).toBe(401);
    });
  it.each([{ host: "other.invalid:32123" }, { host: "localhost:32124" }, { origin: "null" },
    { origin: "https://other.invalid" }, { origin: "" }])("rejects an unexpected authority or origin %o", headers => {
    expect(status({ authorization: credential, ...headers })).toBe(403);
  });
  it("allows only GET for the exact callback route without a bearer token", () => {
    expect(status({}, "/api/oauth/callback")).toBe(200);
    expect(status({}, "/api/oauth/callback", "POST")).toBe(401);
    expect(status({}, "/api/oauth/callback/")).toBe(401);
    expect(status({}, "/api/oauth/manual_callback", "POST")).toBe(401);
  });

  it("allows localhost and matching same-origin headers, rejects spoofed hosts/origins and sets security headers", () => {
    const sentHeaders = {};
    const checkWithCapture = (headers, path = "/api/health", method = "GET") => {
      const req = { method, path, headers };
      const res = {
        set(k, v) {
          if (typeof k === "object") Object.assign(sentHeaders, k);
          else sentHeaders[k] = v;
          return this;
        },
        sendStatus(code) { return code; },
      };
      return access.check(req, res, () => 200);
    };

    // Valid Host variants & matching same-origin
    expect(checkWithCapture({ host: "localhost:32123", authorization: credential })).toBe(200);
    expect(checkWithCapture({ host: "127.0.0.1:32123", origin: "http://127.0.0.1:32123", authorization: credential })).toBe(200);
    expect(checkWithCapture({ host: "localhost:32123", origin: "http://localhost:32123", authorization: credential })).toBe(200);
    expect(sentHeaders["Cache-Control"]).toBe("no-store");
    expect(sentHeaders["X-Content-Type-Options"]).toBe("nosniff");
    expect(sentHeaders["Referrer-Policy"]).toBe("no-referrer");
    expect(sentHeaders["Content-Security-Policy"]).toContain("default-src 'none'");

    // Spoofed Host / Origin / scheme / missing Host
    for (const bad of [
      { authorization: credential },
      { host: "localhost.evil.test:32123", authorization: credential },
      { host: "[::1]:32123", authorization: credential },
      { host: "127.0.0.1:32123", origin: "https://127.0.0.1:32123", authorization: credential },
      { host: "127.0.0.1:32123", origin: "http://localhost:32123", authorization: credential },
    ]) {
      expect(checkWithCapture(bad)).toBe(403);
    }

    // Unknown route outside /api/ and /mcp|/messages is denied even with valid editor token
    expect(checkWithCapture({ host: "127.0.0.1:32123", authorization: credential }, "/unknown")).toBe(401);
  });

  it("validates localAccess port bounds and readBearer file invariants", () => {
    for (const badPort of [0, -1, 65536, 1.5, "37373", null]) {
      expect(() => localAccess(badPort)).toThrow();
    }
    expect(() => readBearer("relative.header")).toThrow();

    // CRLF header file is tolerated
    const crlfFile = join(dir, "crlf.header");
    writeFileSync(crlfFile, "Authorization: Bearer abc123_XYZ\r\n", { mode: 0o600 });
    expect(readBearer(crlfFile)).toBe("Bearer abc123_XYZ");

    // Oversized file (>4096 bytes) rejected
    const hugeFile = join(dir, "huge.header");
    writeFileSync(hugeFile, "Authorization: Bearer " + "a".repeat(5000), { mode: 0o600 });
    expect(() => readBearer(hugeFile)).toThrow();

    // Symlink rejected (on POSIX or when symlinks are permitted)
    const linkPath = join(dir, "link.header");
    let linked = false;
    try {
      symlinkSync(crlfFile, linkPath);
      linked = true;
    } catch { /* Windows without symlink privilege */ }
    if (linked) {
      expect(() => readBearer(linkPath)).toThrow();
    }
  });
});

describe("OAuth callback", () => {
  it("binds state to the provider, expires it and consumes it once before exchange", async () => {
    vi.useFakeTimers();
    const provider = new Provider({ serverName: "demo", serverUrl: "https://demo.invalid" });
    const other = new Provider({ serverName: "other", serverUrl: "https://other.invalid" });
    const handleAuthCallback = vi.fn();
    const reconnect = vi.fn();
    const hub = { getConnection: name => ({ authProvider: name === "demo" ? provider : other, handleAuthCallback, reconnect }) };
    const params = { server_name: "demo", code: "test", state: provider.state() };
    expect(await finishAuthorization(hub, { ...params, state: undefined })).toBe("invalid");
    expect(await finishAuthorization(hub, { ...params, server_name: "other" })).toBe("invalid");
    expect(await finishAuthorization(hub, { ...params, code: ["test"] })).toBe("invalid");
    expect(await finishAuthorization(hub, params)).toBe("ok");
    expect(await finishAuthorization(hub, params)).toBe("invalid");
    params.state = provider.state();
    vi.advanceTimersByTime(600001);
    expect(await finishAuthorization(hub, params)).toBe("expired");
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(await finishAuthorization(hub, params)).toBe("invalid");
    expect(handleAuthCallback).toHaveBeenCalledTimes(1);
  });

  it("handles cancellation once and prepares a fresh request without exchanging a code", async () => {
    const provider = new Provider({ serverName: "demo" });
    const conn = { authProvider: provider, handleAuthCallback: vi.fn(), reconnect: vi.fn() };
    const hub = { getConnection: () => conn };
    const denied = { server_name: "demo", error: "access_denied", state: provider.state() };
    expect(await finishAuthorization(hub, { ...denied, code: "test" })).toBe("invalid");
    expect(await finishAuthorization(hub, denied)).toBe("cancelled");
    expect(await finishAuthorization(hub, denied)).toBe("invalid");
    expect(conn.handleAuthCallback).not.toHaveBeenCalled();
    expect(conn.reconnect).toHaveBeenCalledTimes(1);
  });

  it("requires an unambiguous response from the registered manual redirect", async () => {
    const provider = new Provider({ serverName: "demo", hubServerUrl: "http://localhost:32123" });
    const conn = { authProvider: provider, handleAuthCallback: vi.fn(), reconnect: vi.fn() };
    const hub = { getConnection: () => conn };
    const url = new URL(provider.redirectUrl + "&code=test&state=" + provider.state());
    expect(callbackParams(new URL(url + "&code=duplicate"))).toBeNull();
    const other = new URL(url);
    other.port = "4567";
    expect(await finishAuthorization(hub, callbackParams(other), other)).toBe("invalid");
    expect(await finishAuthorization(hub, callbackParams(url), url)).toBe("ok");
    expect(conn.handleAuthCallback).toHaveBeenCalledTimes(1);
  });

  it("renews a consumed request after an unsuccessful exchange", async () => {
    const provider = new Provider({ serverName: "demo" });
    const conn = { authProvider: provider, handleAuthCallback: vi.fn().mockRejectedValue(new Error()), reconnect: vi.fn() };
    const params = { server_name: "demo", code: "test", state: provider.state() };
    expect(await finishAuthorization({ getConnection: () => conn }, params)).toBe("failed");
    expect(conn.reconnect).toHaveBeenCalledTimes(1);
  });

  it("keeps concurrent PKCE verifiers separate even for the same server URL", async () => {
    const first = new Provider({ serverName: "one", serverUrl: "https://demo.invalid" });
    const second = new Provider({ serverName: "two", serverUrl: "https://demo.invalid" });
    await first.saveCodeVerifier("first");
    await second.saveCodeVerifier("second");
    expect(await first.codeVerifier()).toBe("first");
    expect(await second.codeVerifier()).toBe("second");
  });

  it("enforces constant-time state validation across wrong types, lengths and single-use consumption", () => {
    const provider = new Provider({ serverName: "demo", serverUrl: "https://demo.invalid" });
    expect(provider.consumeState("anything")).toBe("invalid");
    const validState = provider.state();
    expect(provider.consumeState(null)).toBe("invalid");
    expect(provider.consumeState(12345)).toBe("invalid");
    expect(provider.consumeState("")).toBe("invalid");
    expect(provider.consumeState(validState.slice(0, -1))).toBe("invalid");
    expect(provider.consumeState("0".repeat(validState.length))).toBe("invalid");
    // Pending state is still intact after failed guesses, then consumed exactly once on exact match
    expect(provider.consumeState(validState)).toBe("valid");
    expect(provider.consumeState(validState)).toBe("invalid");
  });
});

it("accepts the reviewed config and refuses changed bytes during a reload", async () => {
  const global = join(dir, "global.json");
  const project = join(dir, "project.json");
  const data = JSON.stringify({ mcpServers: { reviewed: { command: "demo" } } });
  writeFileSync(global, '{"mcpServers":{}}');
  writeFileSync(project, data);
  vi.stubEnv("MCP_HUB_WORKSPACE_SHA256", createHash("sha256").update(data).digest("hex"));
  const mgr = new ConfigManager([global, project]);
  await mgr.loadConfig();
  expect(mgr.getConfig().mcpServers.reviewed.command).toBe("demo");
  writeFileSync(project, '{"mcpServers":{}}');
  await expect(mgr.loadConfig()).rejects.toThrow(/changed/);
  expect(mgr.getConfig().mcpServers.reviewed.command).toBe("demo");
  await expect(new ConfigManager([global, project]).loadConfig()).rejects.toThrow(/changed/);
});

it("redacts bearer tokens, auth headers, OAuth query params and sensitive object keys", () => {
  const msg = redactString("Failed GET https://auth.invalid/cb?server_name=demo&code=abc123&state=xyz789 with Authorization: Bearer secret_tok");
  expect(msg).not.toContain("abc123");
  expect(msg).not.toContain("xyz789");
  expect(msg).not.toContain("secret_tok");
  expect(msg).toContain("server_name=demo");

  const data = redactValue({
    server: "demo",
    authorization: "Bearer topsecret",
    headers: { Authorization: "Bearer nested" },
    access_token: "tok123",
    refresh_token: "ref456",
    client_secret: "cs789",
    nested: [{ id_token: "idt000", note: "https://x.test/cb?refresh_token=leak1&token=leak2" }],
    detail: "Bearer inline_secret",
  });
  expect(data.server).toBe("demo");
  expect(data.authorization).toBe("[REDACTED]");
  expect(data.headers).toBe("[REDACTED]");
  expect(data.access_token).toBe("[REDACTED]");
  expect(data.refresh_token).toBe("[REDACTED]");
  expect(data.client_secret).toBe("[REDACTED]");
  expect(data.nested[0].id_token).toBe("[REDACTED]");
  expect(data.nested[0].note).not.toContain("leak1");
  expect(data.nested[0].note).not.toContain("leak2");
  expect(data.detail).toBe("Bearer [REDACTED]");
});
