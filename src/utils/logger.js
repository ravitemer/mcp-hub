import fs from "fs";
import path from "path";
import { getLogDirectory } from "./xdg-paths.js";

/**
 * Logger class that handles both file and console logging with structured JSON output
 */

const SENSITIVE_KEY = /^(authorization|headers|cookie|set-cookie|apikey|x-api-key)$|(?:^|[_-])(token|secret|password|passwd|api[_-]?key|code[_-]?verifier|private[_-]?key|credential)s?$/i;
const SENSITIVE_CAMEL_KEY = /(?<=[a-z])(Token|Secret|Password|Passwd|ApiKey|CodeVerifier|PrivateKey|Credential)s?$/;

export function redactString(input) {
  if (typeof input !== "string") return input;
  return input
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, "Basic [REDACTED]")
    .replace(/(Authorization\s*:\s*)[^\r\n"'}]+/gi, "$1[REDACTED]")
    .replace(/((?:https?|wss?|ftp):\/\/)([^:@/\s]+):([^@/\s]+)@/gi, "$1[REDACTED]:[REDACTED]@")
    .replace(/([?&](?:code|state|access_token|refresh_token|id_token|client_secret|token|api_key)=)[^&\s"'<>]+/gi, "$1[REDACTED]");
}

export function redactValue(value, depth = 0, ancestors = new Set()) {
  if (typeof value === "string") return redactString(value);
  if (!value || typeof value !== "object") return value;
  if (depth >= 6 || ancestors.has(value)) return "[REDACTED]";
  if (value instanceof Error) {
    const out = {
      name: value.name,
      message: redactString(value.message || ""),
    };
    if (value.code !== undefined) out.code = value.code;
    return out;
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, depth + 1, ancestors));
    }
    const clean = {};
    for (const [key, val] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key) || SENSITIVE_CAMEL_KEY.test(key)) {
        clean[key] = "[REDACTED]";
      } else {
        clean[key] = redactValue(val, depth + 1, ancestors);
      }
    }
    return clean;
  } finally {
    ancestors.delete(value);
  }
}

const LOG_DIR = getLogDirectory();
const LOG_FILE = "mcp-hub.log";
export class Logger {
  constructor(options = {}) {
    this.logFile = options.logFile || path.join(LOG_DIR, LOG_FILE);
    this.logLevel = options.logLevel || 'info';
    this.enableFileLogging = options.enableFileLogging !== false
    this.maxHistory = Number.isInteger(options.maxHistory) && options.maxHistory >= 0 ? options.maxHistory : 200;
    this.history = [];
    this.sseManager = null;

    this.LOG_LEVELS = {
      error: 0,
      warn: 1,
      info: 2,
      debug: 3,
    };

    // Initialize logging
    this.initializeLogFile();
    this.setupErrorHandlers();
  }

  /**
   * Sets the SSE manager for real-time log streaming
   * @param {SSEManager} manager SSE manager instance
   */
  setSseManager(manager) {
    this.sseManager = manager;
  }

  /**
   * Initialize log file
   */
  initializeLogFile() {
    if (!this.enableFileLogging) return;

    try {
      const logDir = path.dirname(this.logFile);
      fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
      // Ensure private log file exists without truncating logs from other active workspaces
      const fd = fs.openSync(this.logFile, 'a', 0o600);
      fs.closeSync(fd);
      fs.chmodSync(this.logFile, 0o600);
    } catch (error) {
      console.error(`Failed to initialize log file: ${error.message}`);
      this.enableFileLogging = false;
    }
  }

  /**
   * Setup error handlers for EPIPE
   */
  setupErrorHandlers() {
    const handleError = (error) => {
      //INFO: when mcp-hub is not started from a terminal, but bya program when the program is closed, writing to stdout,stderr will throw an EPIPE error
      if (error.code !== 'EPIPE') {
        console.error('Stream error:', error);
      }
    };

    process.stdout.on('error', handleError);
    process.stderr.on('error', handleError);
  }

  /**
   * Core logging method that all other methods use
   */
  log(type, message, data = {}, code = null, options = {}) {
    const { exit = false, exitCode = 1, level = type, skipBroadcast = false } = options;

    if (this.LOG_LEVELS[this.logLevel] < this.LOG_LEVELS[level]) return;

    const safeMessage = redactString(message);
    const safeData = redactValue(data);
    const entry = {
      type,
      message: safeMessage,
      data: safeData,
      timestamp: new Date().toISOString(),
      ...(code && { code }),
    };

    // Console output
    const consoleMethod = type === 'error' ? 'error' :
      type === 'warn' ? 'warn' :
        type === 'debug' ? 'debug' : 'log';

    console[consoleMethod](JSON.stringify(entry));

    if (this.maxHistory > 0) {
      this.history.push(entry);
      if (this.history.length > this.maxHistory) {
        this.history.shift();
      }
    }

    const levelTag = String(type || 'info').toUpperCase();
    const codeTag = code ? ` [${code}]` : '';
    this.file(`[${entry.timestamp}] [${levelTag}]${codeTag} ${entry.message}`);
    // Broadcast through SSE if available and appropriate level
    if (!skipBroadcast && this.sseManager && this.LOG_LEVELS[level] <= this.LOG_LEVELS[this.logLevel]) {
      this.sseManager.broadcast('log', entry);
    }

    if (exit) {
      process.exitCode = exitCode;
      if (process.listenerCount('SIGTERM') > 0) {
        process.emit('SIGTERM');
      } else {
        process.exit(exitCode);
      }
    }
  }

  file(message) {
    // File output
    if (this.enableFileLogging) {
      try {
        fs.appendFileSync(this.logFile, redactString(message) + '\n', { mode: 0o600 });
      } catch (error) {
        if (error.code !== 'EPIPE') {
          this.enableFileLogging = false;
        }
      }
    }
  }

  /**
   * Log status update
   */
  logUpdate(metadata = {}) {
    this.log('info', 'MCP Hub status updated', metadata, 'MCP_HUB_UPDATED');
  }

  /**
   * Log capability changes
   */
  logCapabilityChange(type, serverName, data = {}) {
    this.log(
      'info',
      `${serverName} ${type.toLowerCase()} list updated`,
      { type, server: serverName, ...data },
      `${type}_LIST_CHANGED`
    );
  }

  /**
   * Log info message
   */
  info(message, data = {}) {
    this.log('info', message, data);
  }

  /**
   * Log warning message
   */
  warn(message, data = {}) {
    this.log('warn', message, data);
  }

  /**
   * Log debug message
   */
  debug(message, data = {}) {
    this.log('debug', message, data);
  }

  /**
   * Log error message
   */
  error(code, message, data = {}, exit = false, exitCode = 1) {
    this.log('error', message, data, code, { exit, exitCode });
  }

  /**
   * Returns a shallow copy of recent redacted log entries
   * @returns {Array<Object>}
   */
  getHistory() {
    return this.history.slice();
  }

  /**
   * Clears the in-memory log ring buffer
   */
  clearHistory() {
    this.history = [];
  }

  /**
   * Set log level
   */
  setLogLevel(level) {
    if (this.LOG_LEVELS[level] !== undefined) {
      this.logLevel = level;
    }
  }

  /**
   * Enable/disable file logging
   */
  setFileLogging(enable) {
    this.enableFileLogging = enable;
    if (enable) {
      this.initializeLogFile();
    }
  }
}

// Create logger instance
const logger = new Logger({
  logLevel: "debug",
});

// Handle unhandled errors
process.on("uncaughtException", (error) => {
  logger.error(
    error.code || "UNHANDLED_ERROR",
    `An unhandled error occurred: ${error}`,
    { message: error.message, stack: error.stack },
    true,
    1
  );
});

// Handle unhandled promise rejections 
process.on("unhandledRejection", (error) => {
  logger.error(
    "UNHANDLED_REJECTION",
    `An unhandled rejection occurred: ${error}`,
    {},
    true,
    1
  );
});

export default logger;
