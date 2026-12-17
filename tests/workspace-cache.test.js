import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceCacheManager } from "../src/utils/workspace-cache.js";

describe("WorkspaceCacheManager", () => {
  let dir;
  let manager;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mcphub-wscache-"));
    vi.stubEnv("XDG_STATE_HOME", dir);
    manager = new WorkspaceCacheManager({ port: 41234 });
  });

  afterEach(async () => {
    if (manager) {
      await manager.stopWatching();
    }
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("initializes with private permissions and registers/deregisters the current PID", async () => {
    await manager.initialize();
    expect(existsSync(manager.cacheFilePath)).toBe(true);
    if (process.getuid) {
      expect(statSync(manager.cacheFilePath).mode & 0o777).toBe(0o600);
    }

    await manager.register(41234, ["/cfg/global.json"]);
    const active = await manager.getActiveWorkspaces();
    expect(active["41234"]).toMatchObject({
      port: 41234,
      pid: process.pid,
      cwd: process.cwd(),
      config_files: ["/cfg/global.json"],
      state: "active",
      activeConnections: 0,
    });

    await manager.deregister();
    const after = await manager.getActiveWorkspaces();
    expect(after["41234"]).toBeUndefined();
  });

  it("refuses to deregister a port owned by a different PID", async () => {
    await manager.initialize();
    const otherPid = process.pid + 100000;
    writeFileSync(
      manager.cacheFilePath,
      JSON.stringify({
        "41234": { port: 41234, pid: otherPid, cwd: "/other", state: "active" },
      }),
      { mode: 0o600 }
    );

    await manager.deregister();
    const active = await manager.getActiveWorkspaces();
    expect(active["41234"]).toBeDefined();
    expect(active["41234"].pid).toBe(otherPid);
  });

  it("cleans up dead and invalid PID entries while preserving live entries", async () => {
    await manager.initialize();
    writeFileSync(
      manager.cacheFilePath,
      JSON.stringify({
        "41001": { port: 41001, pid: process.pid, cwd: "/live", state: "active" },
        "41002": { port: 41002, pid: 999999, cwd: "/dead", state: "active" },
        "41003": { port: 41003, pid: -1, cwd: "/invalid", state: "active" },
        "41004": { port: 41004, pid: 0, cwd: "/zero", state: "active" },
      }),
      { mode: 0o600 }
    );

    await manager.cleanupStaleEntries();
    const remaining = JSON.parse(readFileSync(manager.cacheFilePath, "utf8"));
    expect(Object.keys(remaining)).toEqual(["41001"]);
    expect(remaining["41001"].pid).toBe(process.pid);
    if (process.getuid) {
      expect(statSync(manager.cacheFilePath).mode & 0o777).toBe(0o600);
    }
  });

  it("tracks shutdown timer transitions and active connection counts", async () => {
    await manager.initialize();
    await manager.register(41234, ["/cfg/global.json"]);

    await manager.updateActiveConnections(41234, 3);
    let active = await manager.getActiveWorkspaces();
    expect(active["41234"].activeConnections).toBe(3);

    await manager.setShutdownTimer(41234, 300000);
    active = await manager.getActiveWorkspaces();
    expect(active["41234"].state).toBe("shutting_down");
    expect(active["41234"].shutdownDelay).toBe(300000);
    expect(active["41234"].shutdownStartedAt).toBeTruthy();

    await manager.cancelShutdownTimer(41234);
    active = await manager.getActiveWorkspaces();
    expect(active["41234"].state).toBe("active");
    expect(active["41234"].shutdownDelay).toBeNull();
    expect(active["41234"].shutdownStartedAt).toBeNull();
  });

  it("throws when register is called without a port", async () => {
    const noPort = new WorkspaceCacheManager();
    await noPort.initialize();
    await expect(noPort.register(null, [])).rejects.toThrow(/no port/i);
  });
});
