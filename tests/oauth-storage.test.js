import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, statSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("MCPHubOAuthProvider storage persistence & concurrency", () => {
  let dir;
  let storagePath;

  beforeEach(() => {
    vi.resetModules();
    dir = mkdtempSync(join(tmpdir(), "mcphub-oauth-store-"));
    vi.stubEnv("XDG_DATA_HOME", dir);
    vi.stubEnv("XDG_STATE_HOME", dir);
    storagePath = join(dir, "mcp-hub", "oauth-storage.json");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("merges concurrent token writes across providers without clobbering existing entries", async () => {
    mkdirSync(join(dir, "mcp-hub"), { recursive: true, mode: 0o700 });
    writeFileSync(
      storagePath,
      JSON.stringify({
        "https://preexisting.invalid/mcp": {
          clientInfo: { client_id: "existing-client" },
          tokens: { access_token: "existing-tok" },
          codeVerifier: "legacy-verifier-must-be-stripped",
        },
      }),
      { mode: 0o600 }
    );

    const { default: Provider } = await import("../src/utils/oauth-provider.js");
    const a = new Provider({ serverName: "srv-a", serverUrl: "https://a.invalid/mcp" });
    const b = new Provider({ serverName: "srv-b", serverUrl: "https://b.invalid/mcp" });

    await Promise.all([
      a.saveTokens({ access_token: "tok-a", token_type: "Bearer" }),
      b.saveTokens({ access_token: "tok-b", token_type: "Bearer" }),
      a.saveCodeVerifier("ephemeral-verifier-a"),
      b.saveClientInformation({ client_id: "client-b" }),
    ]);

    const onDisk = JSON.parse(readFileSync(storagePath, "utf8"));
    expect(onDisk["https://preexisting.invalid/mcp"].tokens.access_token).toBe("existing-tok");
    expect(onDisk["https://preexisting.invalid/mcp"].codeVerifier).toBeUndefined();
    expect(onDisk["https://a.invalid/mcp"].tokens.access_token).toBe("tok-a");
    expect(onDisk["https://a.invalid/mcp"].codeVerifier).toBeUndefined();
    expect(onDisk["https://b.invalid/mcp"].tokens.access_token).toBe("tok-b");
    expect(onDisk["https://b.invalid/mcp"].clientInfo.client_id).toBe("client-b");
    expect(await a.codeVerifier()).toBe("ephemeral-verifier-a");
    if (process.getuid) {
      expect(statSync(storagePath).mode & 0o777).toBe(0o600);
    }
  });

  it("clears a stale dead-PID lock file and refreshes external disk updates on read", async () => {
    mkdirSync(join(dir, "mcp-hub"), { recursive: true, mode: 0o700 });
    const lockPath = storagePath + ".lock";
    writeFileSync(lockPath, "999999", { mode: 0o600 });

    const { default: Provider } = await import("../src/utils/oauth-provider.js");
    const provider = new Provider({ serverName: "srv", serverUrl: "https://refresh.invalid/mcp" });
    await provider.saveTokens({ access_token: "first-tok" });
    expect(existsSync(lockPath)).toBe(false);

    // Simulate another hub process updating oauth-storage.json on disk
    writeFileSync(
      storagePath,
      JSON.stringify({
        "https://refresh.invalid/mcp": {
          clientInfo: null,
          tokens: { access_token: "updated-by-peer" },
        },
      }),
      { mode: 0o600 }
    );

    const latest = await provider.tokens();
    expect(latest.access_token).toBe("updated-by-peer");
  });
});
