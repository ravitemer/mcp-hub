import express from "express";
import { localAccess } from "./utils/local-access.js";
import { callbackParams, findConnectionByState, finishAuthorization, oauthMessage } from "./utils/oauth-callback.js";
import logger from "./utils/logger.js";
import { MCPHub } from "./MCPHub.js";
import { SSEManager, EventTypes, HubState, SubscriptionTypes } from "./utils/sse-manager.js";
import {
  router,
  registerRoute,
} from "./utils/router.js";
import {
  MCPHubError,
  ValidationError,
  ServerError,
  isMCPHubError,
  wrapError,
} from "./utils/errors.js";
import { getMarketplace } from "./marketplace.js";
import { MCPServerEndpoint } from "./mcp/server.js";
import { WorkspaceCacheManager } from "./utils/workspace-cache.js";

const SERVER_ID = "mcp-hub";

// Create Express app
const app = express();
app.disable("x-powered-by");
app.use((req, res, next) => {
  if (!serviceManager) return res.sendStatus(503);
  serviceManager.access.check(req, res, next);
});
app.use(express.json({ limit: "4mb" }));

// Startup readiness guard so pre-initialization calls receive 503 instead of 500 TypeErrors
router.use((req, res, next) => {
  if (
    req.path === "/health" ||
    req.path === "/events" ||
    req.path === "/oauth/callback" ||
    req.path === "/oauth/manual_callback"
  ) {
    return next();
  }
  if (req.path.startsWith("/marketplace")) {
    if (!marketplace) {
      return res.status(503).json({
        error: "Marketplace is still initializing",
        code: "HUB_STARTING",
        data: {},
        timestamp: new Date().toISOString(),
      });
    }
    return next();
  }
  if (req.path === "/workspaces") {
    if (!serviceManager?.workspaceCache) {
      return res.status(503).json({
        error: "MCP Hub is still starting",
        code: "HUB_STARTING",
        data: {},
        timestamp: new Date().toISOString(),
      });
    }
    return next();
  }
  if (!serviceManager?.mcpHub) {
    return res.status(503).json({
      error: "MCP Hub is still starting",
      code: "HUB_STARTING",
      data: {},
      timestamp: new Date().toISOString(),
    });
  }
  return next();
});

app.use("/api", router);

function sanitizeRequestOptions(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return undefined;
  }
  const safe = {};
  if (typeof options.timeout === "number" && Number.isFinite(options.timeout) && options.timeout > 0) {
    safe.timeout = options.timeout;
  }
  if (typeof options.maxTotalTimeout === "number" && Number.isFinite(options.maxTotalTimeout) && options.maxTotalTimeout > 0) {
    safe.maxTotalTimeout = options.maxTotalTimeout;
  }
  if (typeof options.resetTimeoutOnProgress === "boolean") {
    safe.resetTimeoutOnProgress = options.resetTimeoutOnProgress;
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

function sanitizeErrorData(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return {};
  }
  const clean = {};
  for (const [k, v] of Object.entries(data)) {
    if (k === "originalError" || k === "stack") continue;
    clean[k] = v;
  }
  return clean;
}

// Helper to determine HTTP status code from error type
function getStatusCode(error) {
  if (error instanceof ValidationError) return 400;
  if (error instanceof ServerError) return 500;
  if (error.code === "SERVER_NOT_FOUND") return 404;
  if (error.code === "SERVER_NOT_CONNECTED") return 503;
  if (error.code === "TOOL_NOT_FOUND" || error.code === "RESOURCE_NOT_FOUND")
    return 404;
  return 500;
}

let serviceManager = null;
let marketplace = null;
let mcpServerEndpoint = null;

class ServiceManager {
  constructor(options = {}) {
    this.config = options.config;
    this.port = options.port;
    this.access = localAccess(this.port);
    this.autoShutdown = options.autoShutdown;
    this.shutdownDelay = options.shutdownDelay;
    this.watch = options.watch;
    this.mcpHub = null;
    this.server = null;
    this.workspaceCache = new WorkspaceCacheManager(options);
    this.sseManager = new SSEManager({
      ...options,
      workspaceCache: this.workspaceCache,
      port: this.port
    });
    this.state = 'starting';
    this.shutdownPromise = null;
    // Connect logger to SSE manager
    logger.setSseManager(this.sseManager);
  }
  isReady() {
    return this.state === HubState.READY
  }

  getState(extraData = {}) {
    return {
      state: this.state,
      server_id: SERVER_ID,
      pid: process.pid,
      port: this.port,
      timestamp: new Date().toISOString(),
      ...extraData
    }
  }

  setState(newState, extraData) {
    this.state = newState;
    this.broadcastHubState(extraData);

    // Emit state change event via MCPHub for MCP endpoint to sync tools
    if (this.mcpHub) {
      this.mcpHub.emit('hubStateChanged', { state: newState, extraData });
    }
  }

  /**
   * Broadcasts current hub state to all clients
   * @private
   */
  broadcastHubState(extraData = {}) {
    this.sseManager.broadcast(EventTypes.HUB_STATE, this.getState(extraData));
  }

  broadcastSubscriptionEvent(eventType, data = {}) {
    this.sseManager.broadcast(EventTypes.SUBSCRIPTION_EVENT, {
      type: eventType,
      ...data
    });
  }

  async initializeMCPHub() {
    // Initialize workspace cache first and clear stale entries from prior crashes
    logger.debug("Initializing workspace cache");
    await this.workspaceCache.initialize();
    await this.workspaceCache.cleanupStaleEntries();
    await this.workspaceCache.register(this.port, this.config);
    await this.workspaceCache.startWatching();

    // Setup workspace cache event handlers
    this.workspaceCache.on('workspacesUpdated', (workspaces) => {
      this.broadcastSubscriptionEvent(SubscriptionTypes.WORKSPACES_UPDATED, { workspaces });
    });

    // Initialize marketplace second
    logger.debug("Initializing marketplace catalog");
    marketplace = getMarketplace();
    await marketplace.initialize();
    logger.debug(`Marketplace initialized with ${marketplace.cache.registry?.servers?.length || 0} servers`);

    // Then initialize MCP Hub
    logger.debug("Initializing MCP Hub");
    this.mcpHub = new MCPHub(this.config, {
      watch: this.watch,
      port: this.port,
      marketplace,
    });

    // Setup event handlers
    this.mcpHub.on("configChangeDetected", (data) => {
      this.broadcastSubscriptionEvent(SubscriptionTypes.CONFIG_CHANGED, data)
    });

    // Setup event handlers
    this.mcpHub.on("importantConfigChanged", (changes) => {
      this.broadcastSubscriptionEvent(SubscriptionTypes.SERVERS_UPDATING, { changes })
    });
    this.mcpHub.on("importantConfigChangeHandled", (changes) => {
      this.broadcastSubscriptionEvent(SubscriptionTypes.SERVERS_UPDATED, { changes })
    });

    // Server-specific events
    this.mcpHub.on("toolsChanged", (data) => {
      this.broadcastSubscriptionEvent(SubscriptionTypes.TOOL_LIST_CHANGED, data)
    });

    this.mcpHub.on("resourcesChanged", (data) => {
      this.broadcastSubscriptionEvent(SubscriptionTypes.RESOURCE_LIST_CHANGED, data)
    });

    this.mcpHub.on("promptsChanged", (data) => {
      this.broadcastSubscriptionEvent(SubscriptionTypes.PROMPT_LIST_CHANGED, data)
    });

    // Dev mode event handlers
    this.mcpHub.on("devServerRestarting", (data) => {
      this.broadcastSubscriptionEvent(SubscriptionTypes.SERVERS_UPDATING, data);
    });
    this.mcpHub.on("devServerRestarted", (data) => {
      this.broadcastSubscriptionEvent(SubscriptionTypes.SERVERS_UPDATED, data);
    });
    this.mcpHub.on("connectionClosed", (data) => {
      this.broadcastSubscriptionEvent(SubscriptionTypes.SERVERS_UPDATED, {
        changes: { modified: data?.server ? [data.server] : [] },
      });
    });

    // Initialize MCP server endpoint
    try {
      mcpServerEndpoint = new MCPServerEndpoint(this.mcpHub);
      logger.debug("MCP clients can connect with mcp-hub --stdio --port " + this.port);
    } catch (error) {
      logger.error("MCP_ENDPOINT_INIT_ERROR", "Failed to initialize MCP server endpoint", {
        error: error.message
      }, false);
    }

    await this.mcpHub.initialize();
    this.setState(HubState.READY)
  }

  async restartHub() {
    if (this.mcpHub) {
      this.setState(HubState.RESTARTING)
      logger.info("Restarting MCP Hub");
      await this.mcpHub.initialize(true);
      logger.info("MCP Hub restarted successfully");
      this.setState(HubState.RESTARTED, { has_restarted: true })
    }
  }

  async startServer() {
    return new Promise((resolve, reject) => {
      logger.debug(`Starting HTTP server on port ${this.port}`, {
        port: this.port,
      });

      //INFO: this doesn't throw EADDRINUSE in express@v5 but is thrown inside on("error")
      this.server = app.listen(this.port, "127.0.0.1", () => {
        try { this.access.publish(); } catch (error) {
          this.server.close();
          return reject(error);
        }
        logger.info(`MCP Hub listening on 127.0.0.1:${this.port}`, { port: this.port });
        resolve();
      });

      this.server.on("error", (error) => {
        this.setState(HubState.ERROR, { message: error.message, code: error.code })
        logger.warn(`HTTP server failed to start on port ${this.port}: ${error.code || error.message}`, {
          port: this.port,
          code: error.code,
        });
        reject(
          wrapError(error, "HTTP_SERVER_ERROR", {
            port: this.port,
          })
        );
      });
    });
  }

  async stopServer() {
    return new Promise((resolve, reject) => {
      if (!this.server) {
        logger.debug(
          "HTTP server is already stopped and cannot be stopped again"
        );
        resolve();
        return;
      }

      logger.debug("Stopping HTTP server and closing all connections");
      const serverToClose = this.server;
      serverToClose.close((error) => {
        if (error) {
          logger.error(
            "SERVER_STOP_ERROR",
            "Failed to stop HTTP server",
            {
              error: error.message,
              stack: error.stack,
            },
            false
          );
          reject(wrapError(error, "SERVER_STOP_ERROR"));
          return;
        }

        logger.debug("HTTP server stopped");
        this.server = null;
        resolve();
      });
      serverToClose.closeIdleConnections?.();
    });
  }

  async stopMCPHub() {
    if (!this.mcpHub) {
      logger.debug("MCP Hub is already stopped and cannot be stopped again");
      return;
    }

    logger.debug("Stopping MCP Hub and cleaning up resources");
    try {
      await this.mcpHub.cleanup();
      logger.debug("MCP Hub stopped and cleaned up");
      this.mcpHub = null;
    } catch (error) {
      logger.error(
        "HUB_STOP_ERROR",
        "Failed to stop MCP Hub",
        {
          error: error.message,
          stack: error.stack,
        },
        false
      );
    }
  }

  setupSignalHandlers() {
    const shutdown = (signal) => async () => {
      logger.info(`Received ${signal} signal - initiating graceful shutdown`, {
        signal,
      });
      try {
        await this.shutdown();
        logger.info("Graceful shutdown completed successfully");
        process.exit(process.exitCode || 0);
      } catch (error) {
        logger.error(
          "SHUTDOWN_ERROR",
          "Shutdown failed",
          {
            error: error.message,
            stack: error.stack,
          },
          false,
          1
        );
        process.exit(1);
      }
    };

    process.on("SIGTERM", shutdown("SIGTERM"));
    process.on("SIGINT", shutdown("SIGINT"));
  }

  async shutdown() {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = (async () => {
      this.access.revoke();
      this.setState(HubState.STOPPING)
      logger.debug("Starting graceful shutdown process");

      // Close MCP server endpoint
      if (mcpServerEndpoint) {
        try {
          await mcpServerEndpoint.close();
          mcpServerEndpoint = null;
        } catch (error) {
          logger.debug(`Error closing MCP server endpoint: ${error.message}`);
        }
      }

      //INFO:Sometimes this might take some time, keeping the process alive, this might cause issue when restarting 
      //INFO: MUST catch the error here to avoid unhandled rejection, which will again call shutdown() leading to infinite loop
      this.stopServer().catch((error) => {
        // Mostly happens when the server is already stopped (race condition)
        logger.debug(`Error stopping HTTP server: ${error.message}`);
      })
      await Promise.allSettled([
        this.stopMCPHub(),
        this.sseManager.shutdown(),
        this.workspaceCache.shutdown()
      ]);
      this.setState(HubState.STOPPED)
    })();

    return this.shutdownPromise;
  }
}

// Register SSE endpoint
registerRoute("GET", "/events", "Subscribe to server events", async (req, res) => {
  try {
    if (!serviceManager?.sseManager) {
      throw new ServerError("SSE manager not initialized");
    }
    // Capture pre-connection history before addConnection() broadcasts its own connect log
    const logHistory = logger.getHistory();
    // Add client connection
    const connection = await serviceManager.sseManager.addConnection(req, res);
    // Send initial state
    connection.send(EventTypes.HUB_STATE, serviceManager.getState());
    // Replay buffered startup/recent logs in a single SSE event
    if (logHistory.length > 0) {
      connection.send(EventTypes.LOG_HISTORY, { entries: logHistory });
    }
  } catch (error) {
    logger.error(
      'SSE_SETUP_ERROR',
      'Failed to setup SSE connection',
      {
        error: error.message,
        stack: error.stack
      },
      false
    );

    // Ensure response is ended
    if (!res.writableEnded) {
      res.status(500).end();
    }
  }
});

// Register MCP Streamable HTTP + legacy SSE endpoint
app.get("/mcp", async (req, res) => {
  try {
    if (!mcpServerEndpoint) {
      throw new ServerError("MCP server endpoint not initialized");
    }
    if (req.headers["mcp-session-id"]) {
      await mcpServerEndpoint.handleStreamableHTTP(req, res);
    } else {
      await mcpServerEndpoint.handleSSEConnection(req, res);
    }
  } catch (error) {
    logger.warn(`Failed to setup MCP connection: ${error.message}`);
    if (!res.headersSent) {
      res.status(500).send("Error establishing MCP connection");
    }
  }
});

app.post("/mcp", async (req, res) => {
  try {
    if (!mcpServerEndpoint) {
      throw new ServerError("MCP server endpoint not initialized");
    }
    await mcpServerEndpoint.handleStreamableHTTP(req, res);
  } catch (error) {
    logger.warn(`Failed to handle MCP Streamable HTTP request: ${error.message}`);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

app.delete("/mcp", async (req, res) => {
  try {
    if (!mcpServerEndpoint) {
      throw new ServerError("MCP server endpoint not initialized");
    }
    await mcpServerEndpoint.handleStreamableHTTP(req, res);
  } catch (error) {
    logger.warn(`Failed to close MCP Streamable HTTP session: ${error.message}`);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// Register legacy MCP SSE messages endpoint
app.post("/messages", async (req, res) => {
  try {
    if (!mcpServerEndpoint) {
      throw new ServerError("MCP server endpoint not initialized");
    }
    await mcpServerEndpoint.handleMCPMessage(req, res);
  } catch (error) {
    logger.warn(`Failed to handle MCP message: ${error.message}`);
    if (!res.headersSent) {
      res.status(500).send('Error handling MCP message');
    }
  }
});

// Register marketplace endpoints
registerRoute(
  "GET",
  "/marketplace",
  "Get marketplace catalog with filtering and sorting",
  async (req, res) => {
    const { search, category, tags, sort } = req.query;
    const normalizedTags = Array.isArray(tags)
      ? tags.flatMap((t) => String(t).split(",")).filter(Boolean)
      : typeof tags === "string" && tags.length > 0
        ? tags.split(",").filter(Boolean)
        : undefined;
    try {
      const servers = await marketplace.getCatalog({
        search: typeof search === "string" ? search : undefined,
        category: typeof category === "string" ? category : undefined,
        tags: normalizedTags,
        sort: typeof sort === "string" ? sort : undefined,
      });
      res.json({
        servers,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      throw wrapError(error, "MARKETPLACE_ERROR", {
        query: req.query,
      });
    }
  }
);

registerRoute(
  "POST",
  "/marketplace/details",
  "Get detailed server information",
  async (req, res) => {
    const { mcpId } = req.body;
    try {
      if (!mcpId) {
        throw new ValidationError("Missing mcpId in request body");
      }

      const details = await marketplace.getServerDetails(mcpId);
      if (!details) {
        throw new ValidationError("Server not found", { mcpId });
      }

      res.json({
        server: details,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      throw wrapError(error, "MARKETPLACE_ERROR", {
        mcpId: req.body.mcpId,
      });
    }
  }
);

// Register workspaces endpoint
registerRoute(
  "GET",
  "/workspaces",
  "Get all active workspaces",
  async (req, res) => {
    try {
      const workspaces = await serviceManager.workspaceCache.getActiveWorkspaces();
      res.json({
        workspaces,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      throw wrapError(error, "WORKSPACE_ERROR", {
        operation: "list_workspaces",
      });
    }
  }
);

// Register server start endpoint
registerRoute(
  "POST",
  "/servers/start",
  "Start a server",
  async (req, res) => {
    const { server_name } = req.body;
    if (!server_name) {
      throw new ValidationError("Missing server name", { field: "server_name" });
    }
    try {
      const status = await serviceManager.mcpHub.startServer(server_name);
      res.json({
        status: "ok",
        server: status,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      throw wrapError(error, "SERVER_START_ERROR", { server: server_name });
    } finally {
      serviceManager.broadcastSubscriptionEvent(SubscriptionTypes.SERVERS_UPDATED, {
        changes: {
          modified: [server_name],
        }
      });
    }
  }
);

// Register server stop endpoint
registerRoute(
  "POST",
  "/servers/stop",
  "Stop a server",
  async (req, res) => {
    const { server_name } = req.body;
    if (!server_name) {
      throw new ValidationError("Missing server name", { field: "server_name" });
    }
    try {
      const { disable } = req.query;
      const status = await serviceManager.mcpHub.stopServer(
        server_name,
        disable === "true"
      );
      res.json({
        status: "ok",
        server: status,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      throw wrapError(error, "SERVER_STOP_ERROR", { server: server_name });
    } finally {
      serviceManager.broadcastSubscriptionEvent(SubscriptionTypes.SERVERS_UPDATED, {
        changes: {
          modified: [server_name],
        }
      });
    }
  }
);

// Register health check endpoint
registerRoute("GET", "/health", "Check server health", async (req, res) => {
  const healthData = {
    status: "ok",
    local_auth: 1,
    workspace_digest: process.env.MCP_HUB_WORKSPACE_SHA256 || null,
    state: serviceManager?.state || HubState.STARTING,
    server_id: SERVER_ID,
    version: process.env.VERSION,
    activeClients: serviceManager?.sseManager?.connections.size || 0,
    timestamp: new Date().toISOString(),
    servers: serviceManager?.mcpHub?.getAllServerStatuses() || [],
    connections: serviceManager?.sseManager?.getStats() || { totalConnections: 0, connections: [] }
  };

  // Add MCP endpoint stats if available
  if (mcpServerEndpoint) {
    healthData.mcpEndpoint = mcpServerEndpoint.getStats();
  }

  // Add workspace information if available
  if (serviceManager?.workspaceCache) {
    try {
      healthData.workspaces = {
        current: serviceManager.workspaceCache.getWorkspaceKey(),
        allActive: await serviceManager.workspaceCache.getActiveWorkspaces()
      };
    } catch (error) {
      logger.debug(`Failed to get workspace info for health check: ${error.message}`);
    }
  }

  res.json(healthData);
});

// Register server list endpoint
registerRoute(
  "GET",
  "/servers",
  "List all MCP servers and their status",
  (req, res) => {
    const includeDisabled = req.query?.includeDisabled !== "false";
    const servers = serviceManager.mcpHub.getAllServerStatuses({ includeDisabled });
    res.json({
      servers,
      timestamp: new Date().toISOString(),
    });
  }
);

// Register server info endpoint
registerRoute(
  "POST",
  "/servers/info",
  "Get status of a specific server",
  (req, res) => {
    const { server_name } = req.body;
    try {
      if (!server_name) {
        throw new ValidationError("Missing server name", { field: "server_name" });
      }
      const includeDisabled = req.query?.includeDisabled !== "false";
      const status = serviceManager.mcpHub.getServerStatus(server_name, { includeDisabled });
      res.json({
        server: status,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      throw wrapError(error, "SERVER_NOT_FOUND", {
        server: server_name
      });
    }
  }
);

// Reloads the config file, disconnects all existing servers, and reconnects servers from the new config
registerRoute("POST", "/restart", "Restart MCP Hub", async (req, res) => {
  try {
    await serviceManager.restartHub();
    res.json({
      status: "ok",
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    throw wrapError(error, "HUB_RESTART_ERROR");
  }
})

// Sends a hard-restarting signal to all the clients. ON receiving clients should kill the process and start it again
// This is needed in order to load the latest process.env
// For usual restarts use the /restart endpoint
registerRoute("POST", "/hard-restart", "Hard Restart MCP Hub", async (req, res) => {
  try {
    const shouldTerminate = Boolean(serviceManager.mcpHub);
    if (shouldTerminate) {
      serviceManager.setState(HubState.RESTARTING);
      let signaled = false;
      const triggerShutdown = () => {
        if (signaled) return;
        signaled = true;
        setImmediate(() => process.emit("SIGTERM"));
      };
      res.once("finish", triggerShutdown);
      res.once("close", triggerShutdown);
    }
    res.json({
      status: "ok",
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    throw wrapError(error, "HUB_HARD_RESTART_ERROR");
  }
})

// Register server refresh endpoint
registerRoute(
  "POST",
  "/servers/refresh",
  "Refresh a server's capabilities",
  async (req, res) => {
    const { server_name } = req.body;
    try {
      if (!server_name) {
        throw new ValidationError("Missing server name", { field: "server_name" });
      }
      const info = await serviceManager.mcpHub.refreshServer(server_name);
      res.json({
        status: "ok",
        server: info,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      throw wrapError(error, "SERVER_REFRESH_ERROR", { server: server_name });
    }
  }
);

// Register all servers refresh endpoint
registerRoute(
  "GET",
  "/refresh",
  "Refresh all servers' capabilities",
  async (req, res) => {
    try {
      const results = await serviceManager.mcpHub.refreshAllServers();
      res.json({
        status: "ok",
        servers: results,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      throw wrapError(error, "SERVERS_REFRESH_ERROR");
    }
  }
);

//Register prompt endpoint

registerRoute(
  "POST",
  "/servers/prompts",
  "Get a prompt from a specific server",
  async (req, res) => {

    const { server_name, prompt, arguments: args, request_options } = req.body;
    try {

      if (!server_name) {
        throw new ValidationError("Missing server name", { field: "server_name" });
      }
      if (!prompt) {
        throw new ValidationError("Missing prompt name", { field: "prompt" });
      }
      const result = await serviceManager.mcpHub.getPrompt(
        server_name,
        prompt,
        args || {},
        sanitizeRequestOptions(request_options)
      );
      res.json({
        result,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      throw wrapError(error, error.code || "PROMPT_EXECUTION_ERROR", {
        server: server_name,
        prompt,
        ...(error.data || {}),
      });
    }
  }
)



// Register tool execution endpoint
registerRoute(
  "POST",
  "/servers/tools",
  "Execute a tool on a specific server",
  async (req, res) => {

    const { server_name, tool, arguments: args, request_options } = req.body;
    try {

      if (!server_name) {
        throw new ValidationError("Missing server name", { field: "server_name" });
      }
      if (!tool) {
        throw new ValidationError("Missing tool name", { field: "tool" });
      }
      const result = await serviceManager.mcpHub.callTool(
        server_name,
        tool,
        args || {},
        sanitizeRequestOptions(request_options)
      );
      res.json({
        result,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      throw wrapError(error, error.code || "TOOL_EXECUTION_ERROR", {
        server: server_name,
        tool,
        ...(error.data || {}),
      });
    }
  }
);

// Register resource access endpoint
registerRoute(
  "POST",
  "/servers/resources",
  "Access a resource on a specific server",
  async (req, res) => {

    const { server_name, uri, request_options } = req.body;
    try {

      if (!server_name) {
        throw new ValidationError("Missing server name", { field: "server_name" });
      }

      if (!uri) {
        throw new ValidationError("Missing resource URI", { field: "uri" });
      }
      const result = await serviceManager.mcpHub.readResource(
        server_name,
        uri,
        sanitizeRequestOptions(request_options)
      );
      res.json({
        result,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      throw wrapError(error, error.code || "RESOURCE_READ_ERROR", {
        server: server_name,
        uri,
        ...(error.data || {}),
      });
    }
  }
);


registerRoute(
  "POST",
  "/servers/authorize",
  "Handles opening different kinds of uris",
  async (req, res) => {
    const { server_name } = req.body;
    try {
      if (!server_name) {
        throw new ValidationError("Missing server name", { field: "server_name" });
      }
      const connection = serviceManager.mcpHub.getConnection(server_name);
      if (!connection) {
        throw new MCPHubError("SERVER_NOT_FOUND", `Server not found: ${server_name}`, {
          server: server_name,
        });
      }
      if (connection.authProvider?.needsCustomCallbackListener?.()) {
        await connection.ensureCustomCallbackListener(async (callbackUrl) => (await completeOAuth(callbackUrl)).result);
      }
      const result = await connection.authorize();
      res.json(result);
    } catch (error) {
      if (isMCPHubError(error)) {
        throw error;
      }
      throw wrapError(error, "OPEN_REQUEST_ERROR", error.data || {});
    }
  }
)

async function completeOAuth(url, manual = false) {
  const params = callbackParams(url);
  const resolvedServerName =
    params?.server_name || findConnectionByState(serviceManager?.mcpHub, params?.state)?.name;
  try {
    const result = await finishAuthorization(serviceManager.mcpHub, params, manual ? url : undefined);
    if (result !== "invalid" && resolvedServerName) {
      serviceManager.broadcastSubscriptionEvent(SubscriptionTypes.SERVERS_UPDATED, {
        changes: { modified: [resolvedServerName] },
      });
    }
    return { result, serverName: resolvedServerName || null };
  } catch {
    logger.warn("OAuth authorization did not complete");
    return { result: "failed", serverName: resolvedServerName || null };
  }
}

registerRoute("POST", "/oauth/manual_callback", "Handle manual authorization", async (req, res) => {
  let url;
  try { url = new URL(req.body?.url); } catch { return res.sendStatus(400); }
  const { result, serverName } = await completeOAuth(url, true);
  // A deliberate cancellation has been processed. Keep it out of the editor's HTTP error log.
  if (result === "cancelled") return res.json({ status: result, message: oauthMessage(result) });
  if (result !== "ok") return res.status(400).json({ error: oauthMessage(result) });
  res.json({
    status: "ok",
    message: oauthMessage(result),
    server_name: serverName,
    timestamp: new Date().toISOString(),
  });
});

registerRoute("GET", "/oauth/callback", "Handle OAuth callback", async (req, res) => {
  const { result } = await completeOAuth(new URL(req.originalUrl, "http://localhost"));
  res.status(result === "ok" ? 200 : 400).type("text/plain").send(oauthMessage(result)
    + (result === "ok" ? " You may close this window." : ""));
});

// Router error handler middleware
router.use((err, req, res, next) => {
  void next;
  // Determine if it's our custom error or needs wrapping
  const error = isMCPHubError(err)
    ? err
    : wrapError(err, "REQUEST_ERROR", {
      path: req.path,
      method: req.method,
    });

  // Only send error response if headers haven't been sent
  if (!res.headersSent) {
    res.status(getStatusCode(error)).json({
      error: error.message,
      code: error.code,
      data: sanitizeErrorData(error.data),
      timestamp: new Date().toISOString(),
    });
  }
});

// App-level error handler (catches express.json SyntaxError / PayloadTooLargeError before router)
app.use((err, req, res, next) => {
  void next;
  if (res.headersSent) return;
  if (err?.type === "entity.too.large") {
    return res.status(413).json({
      error: "Request payload too large",
      code: "PAYLOAD_TOO_LARGE",
      data: {},
      timestamp: new Date().toISOString(),
    });
  }
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({
      error: "Invalid JSON request body",
      code: "INVALID_JSON",
      data: {},
      timestamp: new Date().toISOString(),
    });
  }
  const status = typeof err?.status === "number" ? err.status : 500;
  res.status(status).json({
    error: err?.message || "Internal server error",
    code: err?.code || "INTERNAL_ERROR",
    data: {},
    timestamp: new Date().toISOString(),
  });
});

// Start the server with options
export async function startServer(options = {}) {
  try {
    serviceManager = new ServiceManager(options);
    serviceManager.setupSignalHandlers();

    // Start HTTP server first to fail fast on port conflicts
    await serviceManager.startServer();

    // Then initialize MCP Hub
    await serviceManager.initializeMCPHub();
  } catch (error) {
    const wrappedError = wrapError(error, error.code || "SERVER_START_ERROR");
    try {
      if (serviceManager) {
        serviceManager.setState(HubState.ERROR, {
          message: wrappedError.message,
          code: wrappedError.code,
          data: wrappedError.data,
        });
        if (serviceManager.server?.listening) {
          await serviceManager.shutdown();
        }
      }
    } catch (shutdownErr) {
      logger.debug(`Error during startup failure cleanup: ${shutdownErr.message}`);
    } finally {
      logger.error(
        wrappedError.code,
        wrappedError.message,
        wrappedError.data,
        false,
        1
      );
      process.exit(1);
    }
  }
}

export default app;
