#!/usr/bin/env node

import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import { readFileSync } from 'fs';
import { fileURLToPath } from "url";
import { join } from "path";

// VERSION is injected from package.json during esbuild bundling (process.env.VERSION)


// Read version from package.json while in dev mode to get the latest version
// We can't do this production, due to issues when installed as global package on "bun"
// Ignore the esbuild build warning id: 'assign-to-define',
if (process.env.NODE_ENV != "production") {
  // Get the directory path of the current module
  const __dirname = fileURLToPath(new URL('.', import.meta.url));
  // Navigate up two directories to find package.json
  const pkgPath = join(__dirname, '..', '..', 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const version = pkg.version;
  process.env.VERSION = version;
}

// Custom failure handler for yargs
function handleParseError(logger, msg, err) {
  // Ensure CLI parsing errors exit immediately with proper code
  logger.error(
    "CLI_ARGS_ERROR",
    "Failed to parse command line arguments",
    {
      message: msg || "Missing required arguments",
      help: "Use --help to see usage information",
      error: err?.message,
    },
    true,
    1
  ); // Add exit:true and exitCode:1
}


async function run() {
  // An older executable must never silently ignore a required client safeguard.
  if (process.argv.includes("--check-local-access") && process.argv.includes("--version")) {
    console.log("local-auth-v1 " + process.env.VERSION);
    return;
  }
  const args = hideBin(process.argv);
  if (args.includes("--stdio")) {
    const opts = yargs(args).strict().exitProcess(false).version(false)
      .usage("mcp-hub --stdio [--port 37373 | --server-url https://hub.example --auth-file PATH]")
      .boolean("stdio").number("port").string("server-url").string("auth-file")
      .help().fail(() => { throw new Error("Invalid stdio client options"); });
    try {
      const parsed = opts.parseSync();
      if (parsed.help) return;
      const { runBridge } = await import("./stdio-bridge.js");
      await runBridge(parsed);
    } catch {
      process.stderr.write("MCPHub client unavailable. Start the hub and verify --port, or supply --server-url and --auth-file.\n");
      process.exitCode = 1;
    }
    return;
  }
  let parseFailure = null;
  const argv = yargs(args)
    .usage("Usage: mcp-hub [options]")
    .version(process.env.VERSION || "v0.0.0")
    .options({
      port: {
        alias: "p",
        describe: "Port to run the server on",
        type: "number",
        demandOption: true,
      },
      config: {
        alias: "c",
        describe: "Path to config file(s). Can be specified multiple times. Merged in order.",
        type: "array",
        demandOption: true,
      },
      watch: {
        alias: "w",
        describe: "Watch for config file changes",
        type: "boolean",
        default: false,
      },
      "auto-shutdown": {
        describe: "Whether to automatically shutdown when no clients are connected",
        type: "boolean",
        default: false
      },
      "shutdown-delay": {
        describe:
          "Delay in milliseconds before shutting down when auto-shutdown is enabled and no clients are connected",
        type: "number",
        default: 0,
      },
    })
    .check((parsed) => {
      if (!Number.isInteger(parsed.port) || parsed.port < 1 || parsed.port > 65535) {
        throw new Error(`Invalid port: ${parsed.port} (expected integer between 1 and 65535)`);
      }
      if (!Number.isFinite(parsed["shutdown-delay"]) || parsed["shutdown-delay"] < 0) {
        throw new Error(`Invalid shutdown-delay: ${parsed["shutdown-delay"]} (expected non-negative number)`);
      }
      return true;
    })
    .example("mcp-hub --stdio --port 37373", "Connect a stdio client to a running hub")
    .example("mcp-hub --port 3000 --config ./global.json --config ./project.json")
    .help("h")
    .alias("h", "help")
    .fail((msg, err) => {
      parseFailure = { msg, err };
    })
    .parseSync();

  if (parseFailure) {
    const { default: logger } = await import("./logger.js");
    handleParseError(logger, parseFailure.msg, parseFailure.err);
    return;
  }

  const { startServer } = await import("../server.js");

  try {
    await startServer({
      port: argv.port,
      config: argv.config, // This will now be an array of paths
      watch: argv.watch,
      autoShutdown: argv["auto-shutdown"],
      shutdownDelay: argv["shutdown-delay"],
    });
  } catch (error) {
    process.stderr.write(`MCP Hub failed to start: ${error?.message || String(error)}\n`);
    process.exit(1);
  }
}

await run();
