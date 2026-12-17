import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import EventEmitter from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SSEManager, EventTypes, ConnectionState } from "../src/utils/sse-manager.js";
import { Logger } from "../src/utils/logger.js";

function makeClient() {
  const req = new EventEmitter();
  const headers = {};
  const chunks = [];
  const res = {
    writableEnded: false,
    setHeader(k, v) { headers[k] = v; },
    write(chunk) { chunks.push(chunk); return true; },
    end() { this.writableEnded = true; },
  };
  return { req, res, headers, chunks };
}

describe("SSEManager", () => {
  let manager;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    if (manager) {
      await manager.shutdown();
      manager = null;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sets SSE headers including X-Accel-Buffering: no, broadcasts events, and sends to specific clients", async () => {
    manager = new SSEManager({ autoShutdown: false });
    const c1 = makeClient();
    const c2 = makeClient();

    const conn1 = await manager.addConnection(c1.req, c1.res);
    const conn2 = await manager.addConnection(c2.req, c2.res);

    expect(c1.headers["Content-Type"]).toBe("text/event-stream");
    expect(c1.headers["Cache-Control"]).toBe("no-cache, no-store");
    expect(c1.headers["X-Accel-Buffering"]).toBe("no");
    expect(manager.getStats().totalConnections).toBe(2);

    const sent = manager.broadcast(EventTypes.HUB_STATE, { state: "ready" });
    expect(sent).toBe(2);
    expect(c1.chunks.join("")).toContain("event: hub_state");
    expect(c2.chunks.join("")).toContain('"state":"ready"');

    expect(manager.sendToClient(conn1.id, EventTypes.LOG, { message: "direct" })).toBe(true);
    expect(manager.sendToClient("missing-id", EventTypes.LOG, {})).toBe(false);
    expect(c1.chunks.join("")).toContain('"message":"direct"');
    expect(c2.chunks.join("")).not.toContain('"message":"direct"');

    // Ended stream is skipped on broadcast
    c2.res.writableEnded = true;
    expect(manager.broadcast(EventTypes.HEARTBEAT, {})).toBe(1);
    expect(conn2.state).toBe(ConnectionState.CONNECTED);
  });

  it("starts auto-shutdown timer on last disconnect and cancels it when a new client connects", async () => {
    const workspaceCache = {
      updateActiveConnections: vi.fn().mockResolvedValue(undefined),
      setShutdownTimer: vi.fn().mockResolvedValue(undefined),
      cancelShutdownTimer: vi.fn().mockResolvedValue(undefined),
    };
    const emitSpy = vi.spyOn(process, "emit").mockImplementation(() => true);

    manager = new SSEManager({
      autoShutdown: true,
      shutdownDelay: 5000,
      workspaceCache,
      port: 37373,
    });

    const c1 = makeClient();
    await manager.addConnection(c1.req, c1.res);
    expect(workspaceCache.updateActiveConnections).toHaveBeenCalledWith(37373, 1);

    // Last client disconnects -> arms shutdown timer
    c1.req.emit("close");
    await Promise.resolve();
    await Promise.resolve();
    expect(workspaceCache.setShutdownTimer).toHaveBeenCalledWith(37373, 5000);
    expect(manager.shutdownTimer).not.toBeNull();

    // New client connects before timer fires -> cancels shutdown
    const c2 = makeClient();
    await manager.addConnection(c2.req, c2.res);
    expect(workspaceCache.cancelShutdownTimer).toHaveBeenCalledWith(37373);
    expect(manager.shutdownTimer).toBeNull();
    vi.advanceTimersByTime(6000);
    expect(emitSpy).not.toHaveBeenCalledWith("SIGTERM");

    // Second client disconnects and timer elapses -> emits SIGTERM
    c2.req.emit("close");
    await Promise.resolve();
    await Promise.resolve();
    vi.advanceTimersByTime(5000);
    expect(emitSpy).toHaveBeenCalledWith("SIGTERM");
  });

  it("closes all connections and clears timers on shutdown", async () => {
    manager = new SSEManager({ autoShutdown: false });
    const c1 = makeClient();
    await manager.addConnection(c1.req, c1.res);

    await manager.shutdown();
    expect(c1.res.writableEnded).toBe(true);
    expect(manager.getStats().totalConnections).toBe(0);
    expect(manager.heartbeatTimer).toBeNull();
  });

  it("preserves explicit entry timestamps and supports log_history replay events", async () => {
    manager = new SSEManager({ autoShutdown: false });
    const c1 = makeClient();
    const conn = await manager.addConnection(c1.req, c1.res);

    const originalTs = "2026-12-16T10:00:00.000Z";
    conn.send(EventTypes.LOG, { type: "info", message: "boot", timestamp: originalTs });
    conn.send(EventTypes.LOG_HISTORY, {
      entries: [{ type: "info", message: "early", timestamp: originalTs }],
    });

    const raw = c1.chunks.join("");
    expect(raw).toContain(`"timestamp":"${originalTs}"`);
    expect(raw).toContain("event: log_history");
    expect(raw).toContain('"message":"early"');
  });

  it("removes broken SSE connection on write error without recursing or emitting SIGTERM", async () => {
    const emitSpy = vi.spyOn(process, "emit").mockImplementation(() => true);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    manager = new SSEManager({ autoShutdown: false });
    const c1 = makeClient();
    c1.res.write = () => { throw new Error("socket closed"); };
    const conn = await manager.addConnection(c1.req, c1.res);

    expect(conn.send(EventTypes.LOG, { message: "ping" })).toBe(false);
    expect(conn.state).toBe(ConnectionState.ERROR);
    expect(manager.connections.has(conn.id)).toBe(false);
    expect(emitSpy).not.toHaveBeenCalledWith("SIGTERM");
    errSpy.mockRestore();
  });

  it("cancels auto-shutdown if a client reconnects while setShutdownTimer is awaiting", async () => {
    let resolveSetShutdown;
    const workspaceCache = {
      updateActiveConnections: vi.fn().mockResolvedValue(undefined),
      setShutdownTimer: vi.fn(() => new Promise((r) => { resolveSetShutdown = r; })),
      cancelShutdownTimer: vi.fn().mockResolvedValue(undefined),
    };
    const emitSpy = vi.spyOn(process, "emit").mockImplementation(() => true);

    manager = new SSEManager({
      autoShutdown: true,
      shutdownDelay: 1000,
      workspaceCache,
      port: 37373,
    });

    const c1 = makeClient();
    await manager.addConnection(c1.req, c1.res);
    c1.req.emit("close");
    await Promise.resolve();
    await Promise.resolve();

    // New client connects before setShutdownTimer finishes
    const c2 = makeClient();
    await manager.addConnection(c2.req, c2.res);
    resolveSetShutdown();
    await Promise.resolve();
    await Promise.resolve();

    expect(manager.shutdownTimer).toBeNull();
    vi.advanceTimersByTime(5000);
    expect(emitSpy).not.toHaveBeenCalledWith("SIGTERM");
  });
});

describe("Logger ring buffer and formatted file output", () => {
  it("caps history at maxHistory, redacts secrets, and writes timestamped level tags to disk", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcphub-logger-"));
    const logFile = path.join(tmpDir, "mcp-hub.log");
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const testLogger = new Logger({
        logFile,
        logLevel: "debug",
        enableFileLogging: true,
        maxHistory: 3,
      });

      testLogger.info("first boot line");
      testLogger.warn("auth check Bearer topsecret123", { token: "raw-secret" });
      testLogger.info("third line");
      testLogger.error("SERVER_ERR", "fourth error line", { detail: "boom" }, false);

      const history = testLogger.getHistory();
      expect(history).toHaveLength(3);
      expect(history[0].message).toBe("auth check Bearer [REDACTED]");
      expect(history[0].data.token).toBe("[REDACTED]");
      expect(history[1].message).toBe("third line");
      expect(history[2].code).toBe("SERVER_ERR");
      expect(history[2].message).toBe("fourth error line");

      // Returned array is a copy
      history.pop();
      expect(testLogger.getHistory()).toHaveLength(3);

      // File lines carry ISO timestamp, level, optional code, and redacted text
      const content = fs.readFileSync(logFile, "utf8");
      expect(content).toMatch(/^\[\d{4}-\d{2}-\d{2}T.*Z\] \[INFO\] first boot line/m);
      expect(content).toContain("[WARN] auth check Bearer [REDACTED]");
      expect(content).toContain("[ERROR] [SERVER_ERR] fourth error line");
      expect(content).not.toContain("topsecret123");

      testLogger.clearHistory();
      expect(testLogger.getHistory()).toEqual([]);

      // Redacts Basic auth, URL userinfo, *_token/*_secret keys, and Error objects cleanly
      testLogger.error("NON_FATAL", "Basic dXNlcjpwYXNz https://alice:s3cr3t@example.com/api", {
        github_token: "ghp_123",
        db_password: "pw",
        err: new Error("failed for Bearer tok999"),
      });
      const last = testLogger.getHistory().at(-1);
      expect(last.message).toBe("Basic [REDACTED] https://[REDACTED]:[REDACTED]@example.com/api");
      expect(last.data.github_token).toBe("[REDACTED]");
      expect(last.data.db_password).toBe("[REDACTED]");
      expect(last.data.err).toEqual({ name: "Error", message: "failed for Bearer [REDACTED]" });
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
