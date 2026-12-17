import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DevWatcher } from "../src/utils/dev-watcher.js";

describe("DevWatcher (Node >= 22 glob support)", () => {
  let dir;
  let watcher;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mcphub-devwatch-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "index.js"), "export const x = 1;\n");
  });

  afterEach(async () => {
    if (watcher) {
      await watcher.stop();
      watcher = null;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("does not start watching when enabled is false", async () => {
    watcher = new DevWatcher("demo", { enabled: false, cwd: dir });
    await watcher.start();
    expect(watcher.getStatus()).toMatchObject({
      enabled: false,
      isWatching: false,
      watchingDir: dir,
    });
  });

  it("resolves glob patterns via node:fs/promises glob, starts idempotently, and stops cleanly", async () => {
    watcher = new DevWatcher("demo", {
      enabled: true,
      cwd: dir,
      watch: ["src/**/*.js"],
    });
    await watcher.start();
    expect(watcher.getStatus()).toMatchObject({
      enabled: true,
      isWatching: true,
      watchingDir: dir,
    });

    // Second start is a no-op
    const firstWatcher = watcher.watcher;
    await watcher.start();
    expect(watcher.watcher).toBe(firstWatcher);

    await watcher.stop();
    expect(watcher.getStatus().isWatching).toBe(false);
    expect(watcher.watcher).toBeNull();
  });
});
