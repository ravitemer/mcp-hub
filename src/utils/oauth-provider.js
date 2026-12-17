/**
 * OAuth provider for MCP Hub that manages authorization flow and token storage
 * Implements the OAuth client interface required by the MCP SDK
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import logger from "./logger.js";
import fs from 'fs/promises';
import path from 'path';
import { getDataDirectory } from "./xdg-paths.js";

// File level storage cache (always merged with disk inside lock on write)
let serversStorage = {};

class StorageManager {
  constructor() {
    this.path = path.join(getDataDirectory(), 'oauth-storage.json');
    this.lockPath = this.path + '.lock';
    this._lockQueue = Promise.resolve();
    this._initPromise = null;
    this._lastStat = null;
  }

  _isProcessRunning(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err.code === 'EPERM';
    }
  }

  async _tryBreakStaleLock() {
    try {
      const raw = await fs.readFile(this.lockPath, 'utf8');
      const owner = Number.parseInt(raw.split(':')[0], 10);
      const isDead = Number.isInteger(owner) && owner > 0 && !this._isProcessRunning(owner);
      const stat = await fs.stat(this.lockPath);
      const isStale = Date.now() - stat.mtimeMs > 30000;
      if (isDead || isStale) {
        await fs.unlink(this.lockPath).catch(() => {});
        return true;
      }
    } catch {
      /* lock disappeared or still being written */
    }
    return false;
  }

  async _withLock(fn) {
    const execute = async () => this._acquireAndRunLock(fn);
    const queued = this._lockQueue.then(execute, execute);
    this._lockQueue = queued.catch(() => {});
    return queued;
  }

  async _acquireAndRunLock(fn) {
    await fs.mkdir(path.dirname(this.path), { recursive: true, mode: 0o700 });
    const maxRetries = 30;
    const retryDelay = 50;
    const token = `${process.pid}:${randomBytes(8).toString('hex')}`;

    const release = async () => {
      try {
        const current = await fs.readFile(this.lockPath, 'utf8');
        if (current === token) {
          await fs.unlink(this.lockPath);
        }
      } catch {
        /* already removed */
      }
    };

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        await fs.writeFile(this.lockPath, token, { flag: 'wx', mode: 0o600 });
        try {
          return await fn();
        } finally {
          await release();
        }
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        if (await this._tryBreakStaleLock()) continue;
        await new Promise(resolve => setTimeout(resolve, retryDelay));
      }
    }

    if (await this._tryBreakStaleLock()) {
      await fs.writeFile(this.lockPath, token, { flag: 'wx', mode: 0o600 });
      try {
        return await fn();
      } finally {
        await release();
      }
    }

    throw new Error(`Failed to acquire OAuth storage lock after ${maxRetries} attempts`);
  }

  async _readDisk() {
    try {
      const stat = await fs.stat(this.path);
      const data = await fs.readFile(this.path, 'utf8');
      const parsed = JSON.parse(data);
      this._lastStat = { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, ino: stat.ino };
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      for (const entry of Object.values(parsed)) {
        if (entry && typeof entry === 'object') delete entry.codeVerifier;
      }
      return parsed;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        logger.warn(`Error reading storage: ${err.message}`);
      }
      this._lastStat = null;
      return {};
    }
  }

  async _writeAtomic(data) {
    const tmp = `${this.path}.${randomBytes(8).toString('hex')}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), { flag: 'wx', mode: 0o600 });
    try {
      await fs.rename(tmp, this.path);
      const stat = await fs.stat(this.path);
      this._lastStat = { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, ino: stat.ino };
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
  }

  async ensureInitialized() {
    if (!this._initPromise) {
      this._initPromise = this.init();
    }
    return this._initPromise;
  }

  async init() {
    try {
      await fs.mkdir(path.dirname(this.path), { recursive: true, mode: 0o700 });
      try {
        await fs.chmod(this.path, 0o600);
      } catch (err) {
        if (err.code !== 'ENOENT') logger.warn(`Error securing storage: ${err.message}`);
      }
      serversStorage = await this._readDisk();
    } catch (err) {
      logger.warn(`Storage initialization error: ${err.message}`);
    }
  }

  async refresh() {
    try {
      const stat = await fs.stat(this.path);
      if (
        this._lastStat &&
        stat.mtimeMs === this._lastStat.mtimeMs &&
        stat.ctimeMs === this._lastStat.ctimeMs &&
        stat.size === this._lastStat.size &&
        stat.ino === this._lastStat.ino
      ) {
        return serversStorage;
      }
    } catch (err) {
      if (err.code === 'ENOENT') {
        this._lastStat = null;
        serversStorage = {};
        return serversStorage;
      }
    }
    serversStorage = await this._readDisk();
    return serversStorage;
  }

  get(serverUrl) {
    if (!serversStorage[serverUrl]) {
      serversStorage[serverUrl] = { clientInfo: null, tokens: null };
    }
    return serversStorage[serverUrl];
  }

  async update(serverUrl, data) {
    try {
      await this._withLock(async () => {
        const disk = await this._readDisk();
        const existing = disk[serverUrl] || { clientInfo: null, tokens: null };
        disk[serverUrl] = { ...existing, ...data };
        await this._writeAtomic(disk);
        serversStorage = disk;
      });
    } catch (err) {
      logger.warn(`Error saving storage: ${err.message}`);
    }
  }
}

// Singleton instance (lazy-initialized on first OAuth storage access)
const storage = new StorageManager();

export default class MCPHubOAuthProvider {
  constructor({ serverName, serverUrl, hubServerUrl, oauthConfig = null }) {
    this.serverName = serverName;
    this.serverUrl = serverUrl;
    this.hubServerUrl = hubServerUrl;
    this.oauthConfig = oauthConfig && typeof oauthConfig === "object" ? oauthConfig : null;
    this.generatedAuthUrl = null;
    if (typeof this.oauthConfig?.clientMetadataUrl === "string" && this.oauthConfig.clientMetadataUrl.length > 0) {
      this.clientMetadataUrl = this.oauthConfig.clientMetadataUrl;
    }
  }

  get hasStaticClient() {
    return typeof this.oauthConfig?.clientId === "string" && this.oauthConfig.clientId.length > 0;
  }

  state() {
    const value = randomBytes(32).toString("hex");
    this.pendingState = { value, expires: Date.now() + 10 * 60 * 1000 };
    return value;
  }

  matchesState(value) {
    const pending = this.pendingState;
    if (!pending || typeof value !== "string") return false;
    const expected = Buffer.from(pending.value);
    const supplied = Buffer.from(value);
    if (supplied.length !== expected.length) return false;
    return timingSafeEqual(supplied, expected);
  }

  consumeState(value) {
    const pending = this.pendingState;
    if (!pending || typeof value !== "string") return "invalid";
    const expected = Buffer.from(pending.value);
    const supplied = Buffer.from(value);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return "invalid";
    }
    this.pendingState = null;
    return Date.now() >= pending.expires ? "expired" : "valid";
  }

  get redirectUrl() {
    if (typeof this.oauthConfig?.redirectUri === "string" && this.oauthConfig.redirectUri.length > 0) {
      return this.oauthConfig.redirectUri;
    }
    const callbackURL = new URL("/api/oauth/callback", this.hubServerUrl);
    callbackURL.searchParams.append("server_name", this.serverName);
    return callbackURL.toString();
  }

  needsCustomCallbackListener() {
    const customUri = this.oauthConfig?.redirectUri;
    if (typeof customUri !== "string" || customUri.length === 0) {
      return false;
    }
    try {
      const target = new URL(customUri);
      if (target.protocol !== "http:") return false;
      if (target.hostname !== "127.0.0.1" && target.hostname !== "localhost") return false;
      const targetPort = Number(target.port);
      if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) return false;
      if (this.hubServerUrl) {
        const hubPort = Number(new URL(this.hubServerUrl).port);
        if (targetPort === hubPort) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  _configuredScope() {
    const raw = this.oauthConfig?.scopes ?? this.oauthConfig?.scope;
    if (Array.isArray(raw)) {
      const joined = raw.map((s) => String(s).trim()).filter(Boolean).join(" ");
      return joined || undefined;
    }
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      return trimmed || undefined;
    }
    return undefined;
  }

  get clientMetadata() {
    const scope = this._configuredScope();
    const tokenEndpointAuthMethod =
      this.oauthConfig?.tokenEndpointAuthMethod ||
      (this.oauthConfig?.clientSecret ? "client_secret_post" : "none");
    return {
      redirect_uris: [this.redirectUrl],
      token_endpoint_auth_method: tokenEndpointAuthMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_name: "MCP Hub",
      client_uri: "https://github.com/ravitemer/mcp-hub",
      ...(scope ? { scope } : {}),
    };
  }

  async clientInformation() {
    if (this.hasStaticClient) {
      logger.debug(`[${this.serverName}] Using configured static OAuth client credentials`);
      const info = { client_id: this.oauthConfig.clientId };
      if (this.oauthConfig.clientSecret) {
        info.client_secret = this.oauthConfig.clientSecret;
      }
      if (this.oauthConfig.tokenEndpointAuthMethod) {
        info.token_endpoint_auth_method = this.oauthConfig.tokenEndpointAuthMethod;
      }
      return info;
    }
    await storage.ensureInitialized();
    await storage.refresh();
    const data = storage.get(this.serverUrl);
    logger.debug(`[${this.serverName}] Getting client information`);
    return data.clientInfo;
  }

  async saveClientInformation(info) {
    if (this.hasStaticClient) {
      logger.debug(`[${this.serverName}] Skipping disk save for static OAuth client credentials`);
      return;
    }
    await storage.ensureInitialized();
    logger.debug(`[${this.serverName}] Saving client information`);
    return storage.update(this.serverUrl, { clientInfo: info });
  }

  async tokens() {
    await storage.ensureInitialized();
    await storage.refresh();
    return storage.get(this.serverUrl).tokens;
  }

  async saveTokens(tokens) {
    await storage.ensureInitialized();
    logger.debug(`[${this.serverName}] Saving tokens`);
    return storage.update(this.serverUrl, { tokens });
  }

  async invalidateCredentials(scope = "all") {
    logger.debug(`[${this.serverName}] Invalidating OAuth credentials (${scope})`);
    if (scope === "verifier" || scope === "all") {
      this.verifier = undefined;
    }
    if (scope === "discovery" || scope === "all") {
      this.discoveryState = undefined;
    }
    const patch = {};
    if (scope === "tokens" || scope === "all") {
      patch.tokens = null;
    }
    if ((scope === "client" || scope === "all") && !this.hasStaticClient) {
      patch.clientInfo = null;
    }
    if (Object.keys(patch).length > 0) {
      await storage.ensureInitialized();
      await storage.update(this.serverUrl, patch);
    }
  }

  async redirectToAuthorization(authUrl) {
    logger.debug(`[${this.serverName}] Redirecting to authorization`);
    this.generatedAuthUrl = authUrl;
    return true;
  }

  async saveCodeVerifier(verifier) {
    logger.debug(`[${this.serverName}] Saving code verifier`);
    this.verifier = verifier;
  }

  async codeVerifier() {
    logger.debug(`[${this.serverName}] Getting code verifier`);
    return this.verifier;
  }
}
