import { createHash } from "node:crypto";
import fs from "fs/promises";
import chokidar from "chokidar";
import { EventEmitter } from "events";
import path from "path";
import JSON5 from "json5";
import logger from "./logger.js";
import { ConfigError, wrapError } from "./errors.js";
import deepEqual from "fast-deep-equal";
export class ConfigManager extends EventEmitter {
  // Key fields to compare for server config changes
  #KEY_FIELDS = [
    'command', 'args', 'env', 'disabled', 'url', 'headers', 'oauth',
    'disabled_tools', 'enabled_tools',
    'dev', 'name', 'cwd', 'config_source',
  ];
  #previousConfig = null;
  #watcher = null;
  #sessionDisabledOverrides = new Map();

  /**
   * Detect if config uses VS Code format (has "servers" key)
   * @param {Object} config - Raw config object
   * @returns {boolean} True if VS Code format detected
   */
  #isVSCodeFormat(config) {
    return config.servers && typeof config.servers === 'object' &&
      (!config.mcpServers || Object.keys(config.mcpServers).length === 0);
  }

  /**
   * Convert VS Code servers format to mcpServers format
   * @param {Object} config - Raw config object  
   * @returns {Object} Config with servers converted to mcpServers
   */
  #normalizeServersKey(config) {
    if (!config.servers) return config;

    const normalized = { ...config };

    // Convert servers to mcpServers (prefer servers if both exist)
    normalized.mcpServers = config.servers;

    // Keep servers key for potential round-trip editing
    // delete normalized.servers;

    return normalized;
  }

  constructor(configPathOrObject) {
    super();
    this.workspaceDigest = process.env.MCP_HUB_WORKSPACE_SHA256;
    this.configPaths = null;
    this.config = null;
    this.watcher = null;

    if (typeof configPathOrObject === "string") {
      this.configPaths = [configPathOrObject];
    } else if (Array.isArray(configPathOrObject)) {
      this.configPaths = configPathOrObject;
    } else if (configPathOrObject && typeof configPathOrObject === "object") {
      this.config = configPathOrObject;
      this.#previousConfig = JSON.parse(JSON.stringify(configPathOrObject));
    }
  }
  /**
   * Calculate differences between old and new server configs
   */
  #diffConfigs(oldServers = {}, newServers = {}) {
    const changes = {
      added: [],      // New servers
      removed: [],    // Deleted servers
      modified: [],   // Changed server configs
      unchanged: [],  // Same config
      details: {}     // Details of what changed for each modified server
    };

    // Find removed servers
    Object.keys(oldServers || {}).forEach(name => {
      if (!newServers[name]) {
        changes.removed.push(name);
      }
    });

    // Find added/modified servers
    Object.entries(newServers).forEach(([name, newConfig]) => {
      if (!oldServers?.[name]) {
        changes.added.push(name);
      } else {
        // Check each key field for changes
        const modifiedFields = this.#KEY_FIELDS.filter(field => {
          if (field === 'disabled') {
            return Boolean(oldServers[name].disabled) !== Boolean(newConfig.disabled);
          }
          if (!Object.hasOwn(oldServers[name], field) && !Object.hasOwn(newConfig, field)) {
            return false;
          }
          if (!Object.hasOwn(oldServers[name], field) || !Object.hasOwn(newConfig, field)) {
            return true;
          }
          if (
            field === 'args' ||
            field === 'env' ||
            field === 'headers' ||
            field === 'oauth' ||
            field === 'disabled_tools' ||
            field === 'enabled_tools' ||
            field === 'dev'
          ) {
            return !deepEqual(oldServers[name][field], newConfig[field]);
          }
          return oldServers[name][field] !== newConfig[field];
        });

        if (modifiedFields.length > 0) {
          changes.modified.push(name);
          changes.details[name] = {
            modifiedFields,
            oldValues: modifiedFields.reduce((acc, field) => {
              acc[field] = oldServers[name][field];
              return acc;
            }, {}),
            newValues: modifiedFields.reduce((acc, field) => {
              acc[field] = newConfig[field];
              return acc;
            }, {})
          };
        } else {
          changes.unchanged.push(name);
        }
      }
    });

    return changes;
  }

  setSessionDisabled(serverName, disabled) {
    if (!this.config?.mcpServers?.[serverName]) {
      return;
    }
    const nextDisabled = Boolean(disabled);
    const existing = this.#sessionDisabledOverrides.get(serverName);
    const diskDisabled = existing
      ? existing.diskDisabled
      : Boolean(this.config.mcpServers[serverName].disabled);

    if (nextDisabled === diskDisabled) {
      this.#sessionDisabledOverrides.delete(serverName);
    } else {
      this.#sessionDisabledOverrides.set(serverName, {
        disabled: nextDisabled,
        diskDisabled,
      });
    }

    this.config.mcpServers[serverName].disabled = nextDisabled;
    if (this.#previousConfig?.mcpServers?.[serverName]) {
      this.#previousConfig.mcpServers[serverName].disabled = nextDisabled;
    }
  }

  clearSessionDisabledOverrides() {
    this.#sessionDisabledOverrides.clear();
  }

  async updateConfig(newConfigOrPath) {
    if (typeof newConfigOrPath === "string") {
      // Update config path and reload
      this.configPaths = [newConfigOrPath];
      await this.loadConfig();
    } else if (Array.isArray(newConfigOrPath)) {
      // Update config paths and reload
      this.configPaths = newConfigOrPath;
      await this.loadConfig();
    } else if (newConfigOrPath && typeof newConfigOrPath === "object") {
      // Update config directly with deep clone for previousConfig
      this.config = newConfigOrPath;
      this.#previousConfig = JSON.parse(JSON.stringify(newConfigOrPath));
    }
  }

  async loadConfig() {
    if (!this.configPaths || this.configPaths.length === 0) {
      throw new ConfigError("No config paths specified");
    }

    try {
      // Load and merge all config files
      let mergedConfig = { mcpServers: {} };

      if (this.workspaceDigest && this.configPaths.length !== 2) {
        throw new ConfigError("Expected one reviewed workspace configuration");
      }
      for (const [index, configPath] of this.configPaths.entries()) {
        try {
          let content;
          if (index === 1 && this.workspaceDigest) {
            const rawBytes = await fs.readFile(configPath);
            if (createHash("sha256").update(rawBytes).digest("hex") !== this.workspaceDigest) {
              throw new ConfigError("Workspace configuration changed. Review it again in Neovim.");
            }
            content = rawBytes.toString("utf-8");
          } else {
            content = await fs.readFile(configPath, "utf-8");
          }
          const rawConfig = JSON5.parse(content);
          if (!rawConfig || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
            throw new ConfigError(`Invalid config format in ${configPath}: root must be an object`, {
              configPath,
            });
          }

          // Log format for debugging
          if (this.#isVSCodeFormat(rawConfig)) {
            logger.debug(`VS Code format detected in ${configPath}, converted 'servers' to 'mcpServers'`);
          }

          // Convert VS Code format if needed
          const config = this.#normalizeServersKey(rawConfig);

          // Accept legacy empty array [] written by older Neovim vim.json.encode({})
          if (Array.isArray(config.mcpServers) && config.mcpServers.length === 0) {
            config.mcpServers = {};
          }

          if (!config.mcpServers || typeof config.mcpServers !== "object" || Array.isArray(config.mcpServers)) {
            throw new ConfigError(`Invalid config format in ${configPath}: 'mcpServers' must be an object`, {
              configPath,
            });
          }

          // Add config_source to each server config before merging
          Object.entries(config.mcpServers).forEach(([serverName, serverConfig]) => {
            if (serverName === "__proto__" || serverName === "constructor" || serverName === "prototype") {
              throw new ConfigError(`Invalid server name '${serverName}' in ${configPath}`, {
                configPath,
                server: serverName,
              });
            }
            if (!serverConfig || typeof serverConfig !== "object" || Array.isArray(serverConfig)) {
              throw new ConfigError(`Server '${serverName}' configuration must be an object`, {
                configPath,
                server: serverName,
              });
            }
            mergedConfig.mcpServers[serverName] = {
              ...serverConfig,
              config_source: configPath // Track which file this server came from
            };
          });

          // For other top-level properties, later config files override earlier ones
          Object.keys(config).forEach(key => {
            if (key !== 'mcpServers' && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
              mergedConfig[key] = config[key];
            }
          });
        } catch (error) {
          if (error.code === 'ENOENT') {
            logger.debug(`Config file not found, skipping: ${configPath}`);
            continue; // Skip missing files
          }
          throw new ConfigError(`Failed to load config from ${configPath}: ${error.message}`, {
            configPath,
            error: error.message
          });
        }
      }

      const newConfig = mergedConfig;

      // Validate each server configuration
      for (const [name, server] of Object.entries(newConfig.mcpServers)) {
        const hasStdioFields = server.command !== undefined;
        const hasSseFields = server.url !== undefined;

        // Check for mixed fields
        if (hasStdioFields && hasSseFields) {
          throw new ConfigError(
            `Server '${name}' cannot mix stdio and sse fields`,
            {
              server: name,
            }
          );
        }

        // Validate optional tool filter lists (shared across stdio and remote servers)
        for (const listField of ["disabled_tools", "enabled_tools"]) {
          if (server[listField] !== undefined) {
            if (!Array.isArray(server[listField]) || server[listField].some((item) => typeof item !== "string")) {
              throw new ConfigError(`Server '${name}' ${listField} must be an array of strings`, {
                server: name,
                field: listField,
              });
            }
          }
        }

        // Validate based on detected type
        if (hasStdioFields) {
          // STDIO validation
          if (!server.command) {
            throw new ConfigError(`Server '${name}' missing command value`, {
              server: name,
            });
          }
          if (!Array.isArray(server.args)) {
            server.args = []; // Default to empty array if not provided
          }
          // Normalize legacy empty array [] (written by older Neovim vim.json.encode({}))
          if (Array.isArray(server.env) && server.env.length === 0) {
            server.env = {};
          }
          if (server.env && (typeof server.env !== "object" || Array.isArray(server.env))) {
            throw new ConfigError(
              `Server '${name}' has invalid environment config`,
              {
                server: name,
              }
            );
          }
          server.type = "stdio"; // Add type for internal use
        } else if (hasSseFields) {
          // SSE validation
          if (typeof server.url !== "string" || server.url.trim() === "") {
            throw new ConfigError(`Server '${name}' has invalid url`, {
              server: name,
            });
          }
          // Defer URL parsing when the URL contains ${...} placeholders that will
          // be resolved at connection time via envResolver.resolveConfig().
          if (!server.url.includes("${")) {
            try {
              new URL(server.url); // Validate URL format
            } catch (error) {
              throw new ConfigError(`Server '${name}' has invalid url`, {
                server: name,
                error: error.message,
              });
            }
          }
          if (Array.isArray(server.env) && server.env.length === 0) {
            server.env = {};
          }
          if (server.env && (typeof server.env !== "object" || Array.isArray(server.env))) {
            throw new ConfigError(
              `Server '${name}' has invalid environment config`,
              {
                server: name,
              }
            );
          }
          if (Array.isArray(server.headers) && server.headers.length === 0) {
            server.headers = {};
          }
          if (server.headers && (typeof server.headers !== "object" || Array.isArray(server.headers))) {
            throw new ConfigError(
              `Server '${name}' has invalid headers config`,
              {
                server: name,
              }
            );
          }
          if (server.oauth !== undefined) {
            if (!server.oauth || typeof server.oauth !== "object" || Array.isArray(server.oauth)) {
              throw new ConfigError(`Server '${name}' has invalid oauth config`, { server: name });
            }
            const { clientId, clientSecret, scopes, scope, redirectUri, clientMetadataUrl, tokenEndpointAuthMethod } = server.oauth;
            if (clientId !== undefined && (typeof clientId !== "string" || clientId.trim() === "")) {
              throw new ConfigError(`Server '${name}' oauth.clientId must be a non-empty string`, { server: name });
            }
            if (clientSecret !== undefined && typeof clientSecret !== "string") {
              throw new ConfigError(`Server '${name}' oauth.clientSecret must be a string`, { server: name });
            }
            if (
              scopes !== undefined &&
              typeof scopes !== "string" &&
              (!Array.isArray(scopes) || scopes.some((s) => typeof s !== "string"))
            ) {
              throw new ConfigError(`Server '${name}' oauth.scopes must be a string or array of strings`, { server: name });
            }
            if (scope !== undefined && typeof scope !== "string") {
              throw new ConfigError(`Server '${name}' oauth.scope must be a string`, { server: name });
            }
            if (redirectUri !== undefined) {
              if (typeof redirectUri !== "string" || redirectUri.trim() === "") {
                throw new ConfigError(`Server '${name}' oauth.redirectUri must be a non-empty string`, { server: name });
              }
              if (!redirectUri.includes("${")) {
                let parsed;
                try {
                  parsed = new URL(redirectUri);
                } catch (error) {
                  throw new ConfigError(`Server '${name}' has invalid oauth.redirectUri`, {
                    server: name,
                    error: error.message,
                  });
                }
                if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                  throw new ConfigError(`Server '${name}' oauth.redirectUri must use http: or https:`, { server: name });
                }
              }
            }
            if (clientMetadataUrl !== undefined) {
              if (typeof clientMetadataUrl !== "string" || clientMetadataUrl.trim() === "") {
                throw new ConfigError(`Server '${name}' oauth.clientMetadataUrl must be a non-empty string`, { server: name });
              }
              if (!clientMetadataUrl.includes("${")) {
                let parsed;
                try {
                  parsed = new URL(clientMetadataUrl);
                } catch (error) {
                  throw new ConfigError(`Server '${name}' has invalid oauth.clientMetadataUrl`, {
                    server: name,
                    error: error.message,
                  });
                }
                if (parsed.protocol !== "https:" || parsed.pathname === "/") {
                  throw new ConfigError(
                    `Server '${name}' oauth.clientMetadataUrl must be an HTTPS URL with a non-root pathname`,
                    { server: name }
                  );
                }
              }
            }
            if (
              tokenEndpointAuthMethod !== undefined &&
              !["none", "client_secret_basic", "client_secret_post", "private_key_jwt"].includes(tokenEndpointAuthMethod)
            ) {
              throw new ConfigError(`Server '${name}' has invalid oauth.tokenEndpointAuthMethod`, { server: name });
            }
          }
          server.type = "sse"; // Add type for internal use
        } else {
          throw new ConfigError(
            `Server '${name}' must include either command (for stdio) or url (for sse)`,
            {
              server: name,
            }
          );
        }

        // Validate dev field (only for stdio servers)
        if (server.dev !== undefined) {
          if (!hasStdioFields) {
            throw new ConfigError(
              `Server '${name}' dev field is only supported for stdio servers`,
              {
                server: name,
              }
            );
          }
          // Validate dev configuration
          this.#validateDevConfig(name, server.dev);
        }
      }
      // Preserve session-scoped start/stop overrides across unrelated config reloads
      // (e.g. toggling a global server while a read-only project server was stopped for this session).
      for (const [name, override] of this.#sessionDisabledOverrides.entries()) {
        const server = newConfig.mcpServers[name];
        if (!server) {
          this.#sessionDisabledOverrides.delete(name);
          continue;
        }
        if (Boolean(server.disabled) === override.diskDisabled) {
          server.disabled = override.disabled;
        } else {
          // On-disk disabled value explicitly changed; let disk win and drop the session override.
          this.#sessionDisabledOverrides.delete(name);
        }
      }

      // Calculate changes from previous config
      const changes = this.#diffConfigs(this.#previousConfig?.mcpServers, newConfig.mcpServers);

      // Store new config as current, with deep clone for previousConfig to ensure separate references
      this.config = newConfig;
      this.#previousConfig = JSON.parse(JSON.stringify(newConfig));

      logger.debug(`Config loaded successfully from ${this.configPaths.join(", ")}`);

      // Include changes in return data
      return { config: newConfig, changes };
      // return this.config;
    } catch (error) {
      if (error instanceof ConfigError) {
        throw error; // Re-throw our custom errors
      }
      // Wrap any other errors
      throw wrapError(error, "CONFIG_READ_ERROR", {});
    }
  }

  /**
   * Watch the config file for changes using chokidar
   * This provides reliable file watching across different editors and platforms
   */
  watchConfig() {
    if (this.#watcher) {
      return;
    }

    if (!this.configPaths || this.configPaths.length === 0) {
      logger.warn('No config paths to watch');
      return;
    }

    try {
      // Initialize chokidar watcher to watch all config files
      this.#watcher = chokidar.watch(this.configPaths, {
        // Wait for writes to fully complete before triggering
        awaitWriteFinish: {
          stabilityThreshold: 200, // Wait 200ms after last write
          pollInterval: 100       // Check every 100ms
        },
        persistent: true,         // Keep watching
        usePolling: false,        // Use native events when possible
        ignoreInitial: true      // Don't trigger on initial file load
      });

      // Handle file changes (including atomic-rename add/unlink events)
      const handleFileEvent = async (changedPath) => {
        try {
          logger.debug(`Config file change detected at ${changedPath}`);

          // Load and parse updated config
          const { config, changes } = await this.loadConfig();

          // Emit change event with changes
          this.emit('configChanged', { config, changes });

          // Log change summary
          if (changes.added.length === 0 &&
            changes.removed.length === 0 &&
            changes.modified.length === 0) {
            // logger.debug('No significant config changes detected');
          } else {
            logger.info('Config changes processed', {
              changedFile: changedPath,
              added: changes.added.length,
              removed: changes.removed.length,
              modified: changes.modified.length
            });
          }
        } catch (error) {
          this.emit('configChanged', {});
          logger.error(
            'CONFIG_RELOAD_ERROR',
            `Error reloading config after change: ${error.message}`,
            error instanceof ConfigError
              ? error.data
              : { error: error.message },
            false
          );
        }
      };

      this.#watcher.on('change', handleFileEvent);
      this.#watcher.on('add', handleFileEvent);
      this.#watcher.on('unlink', handleFileEvent);

      // Handle watcher errors
      this.#watcher.on('error', (error) => {
        logger.error(
          'CONFIG_WATCH_ERROR',
          'Config watcher error',
          { error: error.message },
          false
        );
      });

      logger.debug(`Started watching ${this.configPaths.join(", ")} files`, {
        paths: this.configPaths
      });
    } catch (error) {
      throw new ConfigError('Failed to start config watcher', {
        paths: this.configPaths,
        error: error.message
      });
    }
  }
  /**
   * Stop watching the config file
   * Closes the chokidar watcher instance
   */
  stopWatching() {
    if (this.#watcher) {
      const closePromise = this.#watcher.close();
      this.#watcher = null;
      logger.debug(`Stopped watching config file at ${this.configPaths.join(", ")}`);
      return closePromise;
    }
  }
  getConfig() {
    return this.config;
  }

  getServerConfig(serverName) {
    return this.config?.mcpServers?.[serverName];
  }

  #validateDevConfig(serverName, devConfig = {}) {
    if (devConfig.enabled !== undefined && typeof devConfig.enabled !== "boolean") {
      throw new ConfigError(`Server '${serverName}' dev.enabled must be a boolean`);
    }

    if (devConfig.watch !== undefined && (!Array.isArray(devConfig.watch) || !devConfig.watch.every(p => typeof p === "string"))) {
      throw new ConfigError(`Server '${serverName}' dev.watch must be an array of strings`);
    }

    if (!devConfig.cwd || typeof devConfig.cwd !== "string" || !path.isAbsolute(devConfig.cwd)) {
      throw new ConfigError(`Server '${serverName}' dev.cwd must be an absolute path`);
    }
  }
}
