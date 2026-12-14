import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as server from "../src/server.js";

// Mock process.argv
const originalArgv = process.argv;
const setArgv = (args) => {
  process.argv = ["node", "mcp-hub", ...args];
};

// Mock startServer
vi.mock("../src/server.js", () => ({
  startServer: vi.fn(),
}));

// Mock logger
vi.mock("../src/utils/logger.js", () => ({
  default: {
    error: vi.fn((code, message, data, exit, exitCode) => {
      if (exit) {
        process.exit(exitCode);
      }
    }),
  },
}));

const mockExit = vi.fn();


describe("CLI", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mockExit.mockReset();

    // Mock process.exit
    vi.spyOn(process, "exit").mockImplementation(mockExit);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.argv = originalArgv;
  });

  it("should start server with valid arguments", async () => {
    setArgv(["--port", "3000", "--config", "./config.json"]);
    await import("../src/utils/cli.js");

    expect(server.startServer).toHaveBeenCalledWith({
      port: 3000,
      config: ["./config.json"],
      autoShutdown: false,
      shutdownDelay: 0,
      watch: false,
    });
  });

  it("should start server with watch flag", async () => {
    setArgv(["--port", "3000", "--config", "./config.json", "--watch"]);
    await import("../src/utils/cli.js");

    expect(server.startServer).toHaveBeenCalledWith({
      port: 3000,
      config: ["./config.json"],
      autoShutdown: false,
      shutdownDelay: 0,
      watch: true,
    });
  });

  it("should handle port flag alias", async () => {
    setArgv(["-p", "3000", "--config", "./config.json"]);
    await import("../src/utils/cli.js");

    expect(server.startServer).toHaveBeenCalledWith({
      port: 3000,
      config: ["./config.json"],
      autoShutdown: false,
      shutdownDelay: 0,
      watch: false,
    });
  });

  it("should handle config flag alias", async () => {
    setArgv(["--port", "3000", "-c", "./config.json"]);
    await import("../src/utils/cli.js");

    expect(server.startServer).toHaveBeenCalledWith({
      port: 3000,
      config: ["./config.json"],
      autoShutdown: false,
      shutdownDelay: 0,
      watch: false,
    });
  });

  it("should handle watch flag alias", async () => {
    setArgv(["--port", "3000", "--config", "./config.json", "-w"]);
    await import("../src/utils/cli.js");

    expect(server.startServer).toHaveBeenCalledWith({
      port: 3000,
      config: ["./config.json"],
      autoShutdown: false,
      shutdownDelay: 0,
      watch: true,
    });
  });

  it("should fail when port is missing", async () => {
    setArgv(["--config", "./config.json"]);
    await import("../src/utils/cli.js");
    expect(mockExit).toHaveBeenCalledWith(1);
  });

  it("should fail when config is missing", async () => {
    setArgv(["--port", "3000"]);
    await import("../src/utils/cli.js");
    expect(mockExit).toHaveBeenCalledWith(1);
  });

  it("should handle server start errors", async () => {
    const error = new Error("Server start error");
    server.startServer.mockRejectedValueOnce(error);

    setArgv(["--port", "3000", "--config", "./config.json"]);
    await import("../src/utils/cli.js");

    expect(mockExit).toHaveBeenCalledWith(1);
  });

  it("preserves config precedence and explicit shutdown settings", async () => {
    setArgv(["-p", "3000", "-c", "global.json", "-c", "project.json", "--auto-shutdown", "--shutdown-delay", "500"]);
    await import("../src/utils/cli.js");
    expect(server.startServer).toHaveBeenCalledWith({
      port: 3000,
      config: ["global.json", "project.json"],
      watch: false,
      autoShutdown: true,
      shutdownDelay: 500,
    });
  });

  it("exits on immediate startup exceptions", async () => {
    server.startServer.mockImplementationOnce(() => { throw new Error("Fatal error"); });
    setArgv(["-p", "3000", "-c", "config.json"]);
    await import("../src/utils/cli.js");
    expect(mockExit).toHaveBeenCalledWith(1);
  });
});
