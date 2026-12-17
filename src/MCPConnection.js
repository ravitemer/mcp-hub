import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import MCPHubOAuthProvider from "./utils/oauth-provider.js";
import { startCustomCallbackListener } from "./utils/oauth-callback.js";
import {
  ListToolsResultSchema,
  ListResourcesResultSchema,
  ListResourceTemplatesResultSchema,
  GetPromptResultSchema,
  CallToolResultSchema,
  ReadResourceResultSchema,
  LoggingMessageNotificationSchema,
  ToolListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  PromptListChangedNotificationSchema,
  ListPromptsResultSchema,
} from "@modelcontextprotocol/sdk/types.js";
import EventEmitter from "events";
import logger from "./utils/logger.js";
import open from "open";
import {
  ConnectionError,
  ToolError,
  ServerError,
  ResourceError,
  wrapError,
} from "./utils/errors.js";
import { DevWatcher } from "./utils/dev-watcher.js";
import { envResolver } from "./utils/env-resolver.js";
import { isToolAllowed, filterTools } from "./utils/tool-filter.js";

const ConnectionStatus = {
  CONNECTED: "connected",
  CONNECTING: "connecting",
  DISCONNECTED: "disconnected",
  UNAUTHORIZED: "unauthorized", // New status for OAuth flow
  DISABLED: "disabled"
};

//When a server is being installed for the first time, it might takes some time to install the dependencies
const CLIENT_CONNECT_TIMEOUT = 5 * 60000 //5 minutes


export class MCPConnection extends EventEmitter {
  constructor(name, config, marketplace, hubServerUrl) {
    super();
    this.name = name; // Keep as mcpId

    // OAuth state
    this.authProvider = null;
    this.authCallback = null;
    this.authCode = null;
    this._customCallbackListener = null;

    // Dev watcher for file changes (stdio servers only)
    this.devWatcher = null;

    // Preserve the configured server key (or explicit config.name) as displayName,
    // and fall back to marketplace metadata only for missing descriptions.
    this.displayName = config.name || name;
    let serverDescription = "";
    const registryServers = marketplace?.cache?.registry?.servers || marketplace?.cache?.catalog?.items;
    if (Array.isArray(registryServers)) {
      const item = registryServers.find(
        (entry) => entry.id === name || entry.mcpId === name
      );
      if (item?.description) {
        serverDescription = item.description;
      }
    }
    this.config = config;
    this.description = config.description ? config.description : serverDescription
    this.client = null;
    this.transport = null;
    this.transportType = config.type; // Store the transport type from config
    this.tools = [];
    this.resources = [];
    this.prompts = [];
    this.resourceTemplates = [];
    this.status = config.disabled ? ConnectionStatus.DISABLED : ConnectionStatus.DISCONNECTED;
    this.error = null;
    this.startTime = null;
    this.lastStarted = null;
    this.disabled = config.disabled || false;
    this.authorizationUrl = null;
    this.hubServerUrl = hubServerUrl;
    this.serverInfo = null; // Will store server's reported name/version
    this._devRestarting = false;
    this._devRestartPending = null;

    // Initialize dev watcher for stdio servers with dev config
    if (this.transportType === 'stdio' && config.dev) {
      this.devWatcher = new DevWatcher(this.name, config.dev);
      this.devWatcher.on('filesChanged', (data) => this.#handleDevFilesChanged(data));
    }
  }

  async start() {
    // If disabled, enable it
    if (this.disabled) {
      this.disabled = false;
      this.config.disabled = false;
      this.status = ConnectionStatus.DISCONNECTED;
    }

    // If already connected, return current state
    if (this.status === ConnectionStatus.CONNECTED) {
      return this.getServerInfo();
    }

    await this.connect();
    return this.getServerInfo();
  }

  async stop(disable = false) {
    if (disable) {
      this.disabled = true;
      this.config.disabled = true;
      this.status = ConnectionStatus.DISABLED;
    }

    // if (this.status !== "disconnected") {
    await this.disconnect();
    // }

    return this.getServerInfo();
  }

  // Calculate uptime in seconds
  getUptime() {
    if (!this.startTime || ![ConnectionStatus.CONNECTED, ConnectionStatus.DISABLED].includes(this.status)) {
      return 0;
    }
    return Math.floor((Date.now() - this.startTime) / 1000);
  }

  async connect(config) {
    try {
      if (config) {
        this.config = config
        if (config.disabled !== undefined) {
          this.disabled = Boolean(config.disabled)
        }
      }
      if (this.config?.name) {
        this.displayName = this.config.name
      }
      if (this.disabled) {
        this.status = ConnectionStatus.DISABLED;
        this.startTime = Date.now(); // Track uptime even when disabled
        this.lastStarted = new Date().toISOString();
        return;
      }

      this.error = null;
      this.status = ConnectionStatus.CONNECTING;
      this.lastStarted = new Date().toISOString();

      // Close any leftover transport before opening a fresh one (e.g. after OAuth exchange)
      if (this.client) {
        this.client.onclose = null;
        this.removeNotificationHandlers();
        this.client = null;
      }
      if (this.transport) {
        const previousTransport = this.transport;
        this.transport = null;
        try {
          await previousTransport.close();
        } catch (closeErr) {
          logger.debug(`'${this.name}': Error closing prior transport before reconnect: ${closeErr.message}`);
        }
      }

      // Resolve config once for all transport types
      const resolvedConfig = await envResolver.resolveConfig(this.config, [
        'env', 'args', 'command', 'url', 'headers', 'cwd', 'oauth'
      ]);

      try {
        // Create appropriate transport based on transport type
        if (this.transportType === 'stdio') {
          this.transport = await this._createStdioTransport(resolvedConfig);
          this.client = this._createClient();
          await this.client.connect(this.transport, {
            timeout: CLIENT_CONNECT_TIMEOUT
          });
        } else {
          // Validate resolved URL before transport / OAuth provider creation
          try {
            new URL(resolvedConfig.url);
          } catch (urlError) {
            throw new Error(`Invalid resolved URL for server '${this.name}': ${urlError.message}`);
          }
          if (resolvedConfig.oauth?.redirectUri) {
            let parsedRedirect;
            try {
              parsedRedirect = new URL(resolvedConfig.oauth.redirectUri);
            } catch (redirectErr) {
              throw new Error(`Invalid resolved oauth.redirectUri for server '${this.name}': ${redirectErr.message}`);
            }
            if (parsedRedirect.protocol !== "http:" && parsedRedirect.protocol !== "https:") {
              throw new Error(`Invalid resolved oauth.redirectUri protocol for server '${this.name}'`);
            }
          }
          if (resolvedConfig.oauth?.clientMetadataUrl) {
            let parsedMeta;
            try {
              parsedMeta = new URL(resolvedConfig.oauth.clientMetadataUrl);
            } catch (metaErr) {
              throw new Error(`Invalid resolved oauth.clientMetadataUrl for server '${this.name}': ${metaErr.message}`);
            }
            if (parsedMeta.protocol !== "https:" || parsedMeta.pathname === "/") {
              throw new Error(
                `Resolved oauth.clientMetadataUrl for server '${this.name}' must be an HTTPS URL with a non-root pathname`
              );
            }
          }
          // First try Streamable HTTP transport, falling back to legacy SSE only for transport incompatibility
          try {
            this.authProvider = this._createOAuthProvider(resolvedConfig.url, resolvedConfig.oauth);
            this.transport = await this._createStreambleHTTPTransport(this.authProvider, resolvedConfig);
            this.client = this._createClient();
            await this.client.connect(this.transport, {
              timeout: CLIENT_CONNECT_TIMEOUT
            });
          } catch (httpError) {
            // 401 / UnauthorizedError -> initiate OAuth flow
            if (this._isAuthError(httpError)) {
              logger.debug(`'${this.name}' streamable-http transport needs authorization: ${httpError.message}`);
              return this._handleUnauthorizedConnection();
            }
            // Do not mask OAuth/DCR/403 errors by falling back to legacy SSE (which fails with 405)
            if (this._isOAuthOrRegistrationError(httpError)) {
              logger.debug(`'${this.name}' OAuth/registration error on streamable-http (skipping SSE fallback): ${httpError.message}`);
              throw this._formatConnectionError(httpError);
            }
            try {
              logger.debug(`'${this.name}' streamable-http error: ${httpError.message}. Falling back to SSE transport`);
              this.authProvider = this._createOAuthProvider(resolvedConfig.url, resolvedConfig.oauth);
              this.transport = await this._createSSETransport(this.authProvider, resolvedConfig);
              this.client = this._createClient();
              await this.client.connect(this.transport, {
                timeout: CLIENT_CONNECT_TIMEOUT
              });
            } catch (sseError) {
              if (this._isAuthError(sseError)) {
                logger.debug(`'${this.name}' SSE transport needs authorization: ${sseError.message}`);
                return this._handleUnauthorizedConnection();
              }
              if (this._isOAuthOrRegistrationError(sseError)) {
                throw this._formatConnectionError(sseError);
              }
              // If legacy SSE returns 404/405 while the original Streamable HTTP error was something else
              // (e.g. HTML response, 500, timeout), surface the original Streamable HTTP error instead of masking it.
              const sseCode = sseError?.code;
              const httpCode = httpError?.code;
              const isSseUnsupported =
                sseCode === 405 ||
                sseCode === 404 ||
                /\((?:405|404)\)/.test(sseError?.message || "");
              const isHttpUnsupported = httpCode === 405 || httpCode === 404;
              const rootError = isSseUnsupported && !isHttpUnsupported ? httpError : sseError;
              logger.debug(`'${this.name}' failed to start connection with http and sse transports: ${rootError.message}`);
              throw this._formatConnectionError(rootError);
            }
          }
        }
      } catch (error) {
        logger.debug(`'${this.name}' failed to start connection: ${error.message}`);
        throw error
      }

      // Fetch server info and initial capabilities before marking as connected
      await this.fetchServerInfo();
      await this.updateCapabilities();

      // Set up notification handlers
      this.setupNotificationHandlers();

      // Only mark as connected after capabilities are fetched
      this.authorizationUrl = null;
      this.status = ConnectionStatus.CONNECTED;
      this.startTime = Date.now();
      this.error = null;

      // Start dev watcher if configured
      if (this.devWatcher) {
        await this.devWatcher.start(this.config.dev);
      }

      logger.info(`'${this.name}' MCP server connected`);
    } catch (error) {
      // Ensure proper cleanup on error
      await this.disconnect(error.message);
      throw new ConnectionError(
        `Failed to connect to "${this.name}" MCP server: ${error.message}`,
        {
          server: this.name,
          error: error.message,
        }
      );
    }
  }

  removeNotificationHandlers() {
    if (!this.client) return
    // Remove all notification handlers
    // For some reason removeNotificationHandlers doesn't seem to work 
    // so we are setting them to nothing
    const nothing = () => { };
    this.client.setNotificationHandler(ToolListChangedNotificationSchema, nothing)
    this.client.setNotificationHandler(ResourceListChangedNotificationSchema, nothing)
    this.client.setNotificationHandler(PromptListChangedNotificationSchema, nothing)
    this.client.setNotificationHandler(LoggingMessageNotificationSchema, nothing)
  }

  setupNotificationHandlers() {
    if (!this.client) return

    // Handle general logging messages
    this.client.setNotificationHandler(
      LoggingMessageNotificationSchema,
      (notification) => {
        let params = notification.params || {}
        let data = params.data ?? {}
        let level = params.level || "debug"
        let summary = typeof data === "string"
          ? data
          : (typeof data?.message === "string" ? data.message : "server log");
        logger.debug(`[${this.name}] ${level}: ${summary}`, {
          server: this.name,
          level,
          data,
        });
      }
    );
    const map = {
      "tools": ToolListChangedNotificationSchema,
      "resources": ResourceListChangedNotificationSchema,
      "prompts": PromptListChangedNotificationSchema,
    }
    // Handle tool list changes
    Object.keys(map).forEach(type => {
      this.client.setNotificationHandler(map[type], async () => {
        logger.debug(`'${this.name}': Received ${type}Changed notification`)
        await this.updateCapabilities(type === "resources" ? ["resources", "resourceTemplates"] : [type]);
        const updatedData = type === "resources" ? {
          resources: this.resources,
          resourceTemplates: this.resourceTemplates,
        } : {
          [type]: this[type],
        }
        this.emit(`${type}Changed`, {
          server: this.name,
          ...updatedData,
        })
      })
    })
  }


  async fetchServerInfo() {
    if (!this.client) {
      return;
    }

    try {
      // Get server info from the connected server
      this.serverInfo = this.client.getServerVersion();
    } catch (error) {
      logger.debug(`Could not fetch server info for '${this.name}': ${error.message}`);
      this.serverInfo = null;
    }
  }

  async updateCapabilities(capabilitiesToUpdate) {
    //skip for disabled servers
    if (!this.client) {
      return;
    }
    const MAX_CAPABILITY_PAGES = 64;
    // Helper function to safely fetch all pages of a capability list (MCP nextCursor pagination)
    const fetchAllPages = async (method, schema, key) => {
      const items = [];
      const seenCursors = new Set();
      let cursor;

      for (let page = 0; page < MAX_CAPABILITY_PAGES; page++) {
        try {
          const requestPayload = cursor !== undefined ? { method, params: { cursor } } : { method };
          const response = await this.client.request(requestPayload, schema);
          if (!response || !Array.isArray(response[key])) {
            break;
          }
          items.push(...response[key]);
          const nextCursor = response.nextCursor;
          if (!nextCursor || seenCursors.has(nextCursor)) {
            break;
          }
          seenCursors.add(nextCursor);
          cursor = nextCursor;
        } catch (err) {
          if (page > 0) {
            logger.debug(`'${this.name}': Pagination stopped for '${method}' on page ${page + 1}: ${err.message}`);
          }
          break;
        }
      }
      return items;
    };
    const map = {
      tools: {
        method: "tools/list",
        schema: ListToolsResultSchema,
      },
      resources: {
        method: "resources/list",
        schema: ListResourcesResultSchema,
      },
      resourceTemplates: {
        method: "resources/templates/list",
        schema: ListResourceTemplatesResultSchema,
      },
      prompts: {
        method: "prompts/list",
        schema: ListPromptsResultSchema,
      }
    }

    try {
      const typesToFetch = capabilitiesToUpdate || Object.keys(map);
      const fetchPromises = typesToFetch.map(async (type) => {
        this[type] = await fetchAllPages(map[type].method, map[type].schema, type);
      });
      await Promise.all(fetchPromises);
    } catch (error) {
      // Only log as warning since missing capabilities are expected in some cases
      logger.warn(`Error updating capabilities for server '${this.name}'`, {
        server: this.name,
        error: error.message,
      });
    }
  }

  isToolEnabled(toolName) {
    return isToolAllowed(toolName, this.config);
  }

  async raw_request(...args) {
    if (!this.client) {
      throw new ToolError("Server not initialized", {
        server: this.name,
      });
    }
    if (this.status !== ConnectionStatus.CONNECTED) {
      throw new ServerError("Server not connected", {
        server: this.name,
        status: this.status,
      });
    }

    try {
      return await this.client.request(...args);
    } catch (error) {
      throw wrapError(error, "RAW_REQUEST_ERROR", {
        server: this.name,
      });
    }
  }


  async getPrompt(promptName, args, request_options) {
    if (!this.client) {
      throw new ToolError("Server not initialized", {
        server: this.name,
        prompt: promptName,
      });
    }
    if (this.status !== ConnectionStatus.CONNECTED) {
      throw new ToolError("Server not connected", {
        server: this.name,
        prompt: promptName,
        status: this.status,
      });
    }

    const prompt = this.prompts.find((p) => p.name === promptName);
    if (!prompt) {
      throw new ToolError("Prompt not found", {
        server: this.name,
        prompt: promptName,
        availablePrompts: this.prompts.map((p) => p.name),
      });
    }
    //check args, it should be either a list or an object or null
    if (args && !Array.isArray(args) && typeof args !== "object") {
      throw new ToolError("Invalid arguments", {
        server: this.name,
        prompt: promptName,
        args,
      });
    }

    try {

      return await this.client.request({
        method: "prompts/get", params: {
          name: promptName,
          arguments: args
        }
      }, GetPromptResultSchema, request_options);
    } catch (error) {
      throw wrapError(error, "PROMPT_EXECUTION_ERROR", {
        server: this.name,
        prompt: promptName,
        args,
      });
    }

  }

  /*
  * | Scenario            | Example Response                                                                 |
    |---------------------|----------------------------------------------------------------------------------|
    | Text Output         | `{ "content": [{ "type": "text", "text": "Hello, World!" }], "isError": false }` |
    | Image Output        | `{ "content": [{ "type": "image", "data": "base64data...", "mimeType": "image/png" }], "isError": false }` |
    | Text Resource       | `{ "content": [{ "type": "resource", "resource": { "uri": "file.txt", "text": "Content" } }], "isError": false }` |
    | Binary Resource     | `{ "content": [{ "type": "resource", "resource": { "uri": "image.jpg", "blob": "base64data...", "mimeType": "image/jpeg" } }], "isError": false }` |
    | Error Case          | `{ "content": [], "isError": true }` (Note: Error details might be in JSON-RPC level) |
    */
  async callTool(toolName, args, request_options) {
    if (!this.client) {
      throw new ToolError("Server not initialized", {
        server: this.name,
        tool: toolName,
      });
    }

    if (this.status !== ConnectionStatus.CONNECTED) {
      throw new ToolError("Server not connected", {
        server: this.name,
        tool: toolName,
        status: this.status,
      });
    }

    const tool = this.tools.find((t) => t.name === toolName);
    if (!tool) {
      throw new ToolError("Tool not found", {
        server: this.name,
        tool: toolName,
        availableTools: this.tools.filter((t) => this.isToolEnabled(t.name)).map((t) => t.name),
      });
    }

    if (!this.isToolEnabled(toolName)) {
      throw new ToolError(`Tool '${toolName}' is disabled by server configuration`, {
        server: this.name,
        tool: toolName,
      });
    }

    //check args, it should be either a list or an object or null
    if (args && !Array.isArray(args) && typeof args !== "object") {
      throw new ToolError("Invalid arguments", {
        server: this.name,
        tool: toolName,
        args,
      });
    }

    try {
      return await this.client.request(
        {
          method: "tools/call",
          params: {
            name: toolName,
            arguments: args,
          },
        },
        CallToolResultSchema,
        request_options
      );
    } catch (error) {
      throw wrapError(error, "TOOL_EXECUTION_ERROR", {
        server: this.name,
        tool: toolName,
        args,
      });
    }
  }

  /*
  * | Scenario                     | Example Response                                                                 |
    |------------------------------|----------------------------------------------------------------------------------|
    | Text Resource                | `{ "contents": [{ "uri": "file.txt", "text": "This is the content of the file." }] }` |
    | Binary Resource without `mimeType` | `{ "contents": [{ "uri": "image.jpg", "blob": "base64encodeddata..." }] }`         |
    | Binary Resource with `mimeType` | `{ "contents": [{ "uri": "image.jpg", "mimeType": "image/jpeg", "blob": "base64encodeddata..." }] }` |
    | Multiple Resources           | `{ "contents": [{ "uri": "file1.txt", "text": "Content of file1" }, { "uri": "file2.png", "blob": "base64encodeddata..." }] }` |
    | No Resources (empty)         | `{ "contents": [] }`                                                             |
  */

  async readResource(uri, request_options) {
    if (!this.client) {
      throw new ResourceError("Server not initialized", {
        server: this.name,
        uri,
      });
    }

    if (this.status !== ConnectionStatus.CONNECTED) {
      throw new ResourceError("Server not connected", {
        server: this.name,
        uri,
        status: this.status,
      });
    }

    // const isValidResource =
    //   this.resources.some((r) => r.uri === uri) ||
    //   this.resourceTemplates.some((t) => {
    //     // Convert template to regex pattern
    //     const pattern = t.uriTemplate.replace(/\{[^}]+\}/g, "[^/]+");
    //     return new RegExp(`^${pattern}$`).test(uri);
    //   });

    // if (!isValidResource) {
    //   throw new ResourceError(`Resource not found : ${uri}`, {
    //     server: this.name,
    //     uri,
    //     availableResources: this.resources.map((r) => r.uri),
    //     availableTemplates: this.resourceTemplates.map((t) => t.uriTemplate),
    //   });
    // }

    try {
      return await this.client.request(
        {
          method: "resources/read",
          params: { uri },
        },
        ReadResourceResultSchema,
        request_options
      );
    } catch (error) {
      throw wrapError(error, "RESOURCE_READ_ERROR", {
        server: this.name,
        uri,
      });
    }
  }



  async resetState(error) {
    this.client = null;
    this.transport = null;
    this.tools = [];
    this.resources = [];
    this.prompts = [];
    this.resourceTemplates = [];
    this.status = this.config.disabled ? ConnectionStatus.DISABLED : ConnectionStatus.DISCONNECTED;
    this.error = error || null;
    this.startTime = null;
    this.lastStarted = null;
    this.disabled = this.config.disabled || false;
    this.authorizationUrl = null;
    this.authProvider = null;
    this.serverInfo = null;
  }

  async disconnect(error) {
    const client = this.client;
    const transport = this.transport;
    try {
      if (client) {
        // Detach close handler so intentional disconnect does not look like an unexpected drop
        client.onclose = null;
      }
      this.removeNotificationHandlers();

      // Stop dev watcher
      if (this.devWatcher) {
        await this.devWatcher.stop();
      }

      // Close any active custom loopback OAuth callback listener
      await this.stopCustomCallbackListener();

      if (transport) {
        // First try to terminate the session gracefully (with bounded timeout)
        if (transport.sessionId && typeof transport.terminateSession === "function") {
          let timer;
          try {
            logger.debug(`'${this.name}': Terminating session before exit...`);
            await Promise.race([
              Promise.resolve(transport.terminateSession()),
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error("Session termination timed out")), 3000);
              }),
            ]);
          } catch (terminateErr) {
            logger.debug(`'${this.name}': Error terminating session: ${terminateErr.message}`);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        try {
          await transport.close();
        } catch (closeErr) {
          logger.debug(`'${this.name}': Error closing transport: ${closeErr.message}`);
        }
      }
    } finally {
      await this.resetState(error);
    }
  }

  // Create OAuth provider with proper metadata and storage
  _createOAuthProvider(serverUrl = this.config.url, oauthConfig = this.config.oauth) {
    return new MCPHubOAuthProvider({
      serverName: this.name,
      serverUrl: serverUrl || this.config.url,
      hubServerUrl: this.hubServerUrl,
      oauthConfig,
    });
  }

  async stopCustomCallbackListener() {
    if (!this._customCallbackListener) return;
    const listener = this._customCallbackListener;
    this._customCallbackListener = null;
    try {
      await listener.close();
    } catch (err) {
      logger.debug(`'${this.name}': Error closing custom OAuth callback listener: ${err.message}`);
    }
  }

  async ensureCustomCallbackListener(onCallback) {
    if (!this.authProvider?.needsCustomCallbackListener?.()) {
      return null;
    }
    await this.stopCustomCallbackListener();
    this._customCallbackListener = await startCustomCallbackListener({
      redirectUrl: this.authProvider.redirectUrl,
      serverName: this.name,
      onCallback,
    });
    logger.debug(`'${this.name}': Listening for OAuth callback on 127.0.0.1:${this._customCallbackListener.port}`);
    return this._customCallbackListener;
  }

  async authorize() {
    if (!this.authorizationUrl) {
      throw new Error(`No authorization URL available for server '${this.name}'`);
    }
    const parsed = new URL(this.authorizationUrl);
    const isLocalHttp =
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
    if (parsed.protocol !== "https:" && !isLocalHttp) {
      throw new Error(`Refusing to open non-HTTPS authorization URL for server '${this.name}'`);
    }
    // log it in cases where the user in a browserless environment
    logger.info(`Opening authorization URL for '${this.name}'`);
    // Open the authorization URL in the default browser 
    await open(parsed.toString());
    //Once the user authorizes, handleAuthCallback is called.
    return {
      authorizationUrl: this.authorizationUrl,
    };
  }

  async reconnect() {
    if (this.client) {
      await this.disconnect();
    }
    await this.connect();
  }


  async handleAuthCallback(code) {
    logger.debug(`Handling OAuth callback for server '${this.name}'`);
    await this.stopCustomCallbackListener();
    await this.transport.finishAuth(code);
    logger.debug(`Successful code exchange for '${this.name}': Authorized, connecting with new tokens`);
    await this.connect();
    if (this.status !== ConnectionStatus.CONNECTED) throw new Error("Authorization incomplete");
  }

  getServerInfo({ includeDisabled = true } = {}) {
    const tools = includeDisabled ? this.tools : filterTools(this.tools, this.config);
    return {
      name: this.name, // Original mcpId
      displayName: this.displayName, // Friendly name from marketplace
      description: this.description,
      transportType: this.transportType, // Include transport type in server info
      status: this.status,
      error: this.error,
      capabilities: {
        tools,
        resources: this.resources,
        resourceTemplates: this.resourceTemplates,
        prompts: this.prompts,
      },
      uptime: this.getUptime(),
      lastStarted: this.lastStarted,
      authorizationUrl: this.authorizationUrl,
      serverInfo: this.serverInfo, // Include server's reported name/version
      config_source: this.config.config_source, // Include which config file this server came from
    };
  }

  async _createStdioTransport(resolvedConfig) {

    // Build serverEnv with resolved values
    const serverEnv = {
      // INFO: getDefaultEnvironment is imp in order to start mcp servers properly
      ...getDefaultEnvironment(),
      ...resolvedConfig.env,
    };

    const transport = new StdioClientTransport({
      cwd: resolvedConfig.cwd,
      command: resolvedConfig.command, // Now supports ${} placeholders too!
      args: resolvedConfig.args,       // Supports both ${} and legacy $VAR
      env: serverEnv,
      stderr: 'pipe',
    });

    //listen to stderr for stdio servers
    const stderrStream = transport.stderr;
    if (stderrStream) {
      stderrStream.on("data", (data) => {
        const errorOutput = data.toString().trim();
        if (errorOutput) {
          logger.warn(`${this.name} stderr: ${errorOutput}`);
        }
      });
    }
    return transport
  }


  async _createStreambleHTTPTransport(authProvider, resolvedConfig) {

    const options = {
      authProvider,
      requestInit: {
        headers: resolvedConfig.headers, // Already resolved with commands support
      },
      // reconnectionOptions?: StreamableHTTPReconnectionOptions
      // sessionId?: string;
    }
    const transport = new StreamableHTTPClientTransport(new URL(resolvedConfig.url), options);
    return transport
  }

  async _createSSETransport(authProvider, resolvedConfig) {
    const transport = new SSEClientTransport(new URL(resolvedConfig.url), {
      requestInit: {
        headers: resolvedConfig.headers, // Already resolved with commands support
      },
      authProvider,
    });
    return transport;
  }

  _createClient() {
    const client = new Client(
      {
        name: "mcp-hub",
        version: "1.0.0",
      },
      {
        capabilities: {},
      }
    );
    client.onerror = (error) => {
      //INFO: onerror is being called for even minor errors, so debug seems more appropriate
      logger.debug(`'${this.name}' error: ${error.message}`);
    };

    client.onclose = () => {
      logger.debug(`'${this.name}' transport closed`);
      if (this.status === ConnectionStatus.CONNECTED) {
        this.status = this.disabled ? ConnectionStatus.DISABLED : ConnectionStatus.DISCONNECTED;
      }
      this.startTime = null;
      // Emit close event for handling reconnection / UI updates
      this.emit("connectionClosed", {
        server: this.name,
        type: this.transportType
      });
    };
    return client;
  }

  _isAuthError(error) {
    return error?.code === 401 || error instanceof UnauthorizedError;
  }

  _isOAuthOrRegistrationError(error) {
    if (!error) return false;
    if (error.code === 403) return true;
    const name = String(error.name || "");
    if (
      /OAuth|InvalidClient|InvalidGrant|UnauthorizedClient|InvalidScope|InvalidRedirect|Registration/i.test(name)
    ) {
      return true;
    }
    const msg = String(error.message || "");
    return /dynamic client registration|incompatible auth server|invalid_client|invalid_grant|invalid_scope|invalid_redirect_uri|client_id_metadata|authorization server metadata|oauth/i.test(
      msg
    );
  }

  _formatConnectionError(error) {
    const msg = String(error?.message || error || "Unknown connection error");
    if (/Unexpected token '<'|not valid JSON|<!DOCTYPE|<html/i.test(msg)) {
      return new Error(
        `Server returned an HTML page instead of JSON/MCP data (${msg}). Check the server URL, custom headers/auth, or SSO/VPN requirements.`
      );
    }
    if (
      /dynamic client registration|incompatible auth server/i.test(msg) &&
      !this.config?.oauth?.clientId
    ) {
      return new Error(
        `${msg}. If this server requires a pre-registered OAuth app, configure "oauth": { "clientId": "...", "redirectUri": "..." } in servers.json.`
      );
    }
    return error instanceof Error ? error : new Error(msg);
  }

  _handleUnauthorizedConnection() {
    logger.warn(`Server '${this.name}' requires authorization`);
    this.status = ConnectionStatus.UNAUTHORIZED;
    //our custom oauth provider stores auth url generated from redirecthandler rather than opening url  right away
    this.authorizationUrl = this.authProvider.generatedAuthUrl;
    if (!this.authorizationUrl) {
      logger.warn(`No authorization URL available for server '${this.name}'`);
    }
  }

  async #handleDevFilesChanged(data) {
    if (this._devRestarting) {
      this._devRestartPending = data;
      return;
    }
    this._devRestarting = true;
    try {
      let currentData = data;
      while (currentData) {
        this._devRestartPending = null;
        try {
          logger.debug(`Dev file changes detected, restarting server '${this.name}'`);

          // Emit dev restart starting event
          this.emit('devServerRestarting', {
            changes: { modified: [this.name] },
            reason: 'dev_file_change',
            files: currentData.relativeFiles,
            timestamp: currentData.timestamp,
          });
          // Perform restart
          await this.restartForDev();
          // Emit dev restart completed event
          this.emit('devServerRestarted', {
            changes: { modified: [this.name] },
            reason: 'dev_file_change',
            files: currentData.relativeFiles,
            timestamp: new Date().toISOString(),
            newCapabilities: this.getServerInfo().capabilities,
          });
          logger.debug(`Dev restart completed for server '${this.name}'`);
        } catch (error) {
          logger.error(
            'DEV_RESTART_ERROR',
            `Failed to restart server '${this.name}' after file changes: ${error.message}`,
            {
              server: this.name,
              files: currentData.relativeFiles,
              error: error.message,
            },
            false
          );
          // Still emit the completed event with error info
          this.emit('devServerRestarted', {
            changes: { modified: [this.name] },
            reason: 'dev_file_change',
            files: currentData.relativeFiles,
            timestamp: new Date().toISOString(),
            error: error.message,
          });
        }
        currentData = this._devRestartPending;
      }
    } finally {
      this._devRestarting = false;
    }
  }

  async restartForDev() {
    // Store current config and dev watcher before reset
    const currentConfig = this.config;
    const devWatcher = this.devWatcher; // Preserve dev watcher
    // Disconnect current connection (but keep dev watcher running)
    if (this.client) {
      this.client.onclose = null;
    }
    this.removeNotificationHandlers();
    if (this.transport) {
      try {
        await this.transport.close();
      } catch (closeErr) {
        logger.debug(`'${this.name}': Error closing transport during dev restart: ${closeErr.message}`);
      }
    }
    // Reset connection state using resetState
    await this.resetState();
    // Restore dev watcher and set connecting status
    this.devWatcher = devWatcher;
    this.status = ConnectionStatus.CONNECTING;
    // Reconnect with same config
    await this.connect(currentConfig);
  }
}
