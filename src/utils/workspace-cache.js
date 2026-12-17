import { randomBytes } from 'node:crypto';
import fs from 'fs/promises';
import path from 'path';
import { getXDGDirectory } from './xdg-paths.js';
import logger from './logger.js';
import chokidar from 'chokidar';
import { EventEmitter } from 'events';

/**
 * Manages the global workspace cache file that tracks active mcp-hub instances
 * across all workspaces on the system.
 */
export class WorkspaceCacheManager extends EventEmitter {
    constructor(options = {}) {
        super();
        this.cacheFilePath = path.join(getXDGDirectory('state'), 'workspaces.json');
        this.lockFilePath = this.cacheFilePath + '.lock';
        this.watcher = null;
        this.isWatching = false;
        this.port = options.port || null;
        this._lockQueue = Promise.resolve();
    }

    /**
   * Get the current workspace key (port as string)
   */
    getWorkspaceKey() {
        return this.port ? this.port.toString() : null;
    }

    /**
   * Initialize the cache manager and start watching for changes
   */
    async initialize() {
        try {
            // Ensure the state directory exists
            const stateDir = path.dirname(this.cacheFilePath);
            await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });

            // Ensure the cache file exists
            await this._ensureCacheFile();

            logger.debug('WorkspaceCacheManager initialized', {
                cacheFile: this.cacheFilePath,
                workspaceKey: this.getWorkspaceKey()
            });
        } catch (error) {
            logger.error('WORKSPACE_CACHE_INIT_ERROR', `Failed to initialize workspace cache: ${error.message}`, {
                cacheFile: this.cacheFilePath,
                error: error.message
            }, false);
            throw error;
        }
    }

    /**
   * Register this hub instance in the workspace cache
   */
    async register(port, configFiles = []) {
        // Update our port reference
        this.port = port;
        const workspaceKey = this.getWorkspaceKey();

        if (!workspaceKey) {
            throw new Error('Cannot register workspace: no port specified');
        }

        const entry = {
            cwd: process.cwd(),
            config_files: configFiles,
            pid: process.pid,
            port: this.port,
            startTime: new Date().toISOString(),
            state: 'active',
            activeConnections: 0,
            shutdownStartedAt: null,
            shutdownDelay: null
        };

        try {
            await this._withLock(async () => {
                const cache = await this._readCache();
                cache[workspaceKey] = entry;
                await this._writeCache(cache);
            });

            logger.info(`Registered workspace on port ${port}`, {
                port,
                cwd: entry.cwd,
                pid: entry.pid,
                config_files: configFiles.length
            });
        } catch (error) {
            logger.error('WORKSPACE_CACHE_REGISTER_ERROR', `Failed to register workspace: ${error.message}`, {
                port,
                error: error.message
            }, false);
            throw error;
        }
    }

    /**
   * Deregister this hub instance from the workspace cache
   */
    async deregister() {
        const workspaceKey = this.getWorkspaceKey();

        if (!workspaceKey) {
            logger.debug('No workspace key available for deregistration');
            return;
        }

        try {
            await this._withLock(async () => {
                const cache = await this._readCache();
                if (cache[workspaceKey] && cache[workspaceKey].pid === process.pid) {
                    delete cache[workspaceKey];
                    await this._writeCache(cache);
                }
            });

            logger.info(`Deregistered workspace on port ${this.port}`, {
                port: this.port,
                cwd: process.cwd()
            });
        } catch (error) {
            logger.error('WORKSPACE_CACHE_DEREGISTER_ERROR', `Failed to deregister workspace: ${error.message}`, {
                port: this.port,
                error: error.message
            }, false);
            // Don't throw on deregister errors to avoid blocking shutdown
        }
    }

    /**
   * Start watching the cache file for changes
   */
    async startWatching() {
        if (this.isWatching) {
            return;
        }

        try {
            this.watcher = chokidar.watch(this.cacheFilePath, {
                persistent: true,
                ignoreInitial: true,
                awaitWriteFinish: {
                    stabilityThreshold: 100,
                    pollInterval: 50
                }
            });

            this.watcher.on('change', async () => {
                try {
                    const workspaces = await this._readCache();
                    this.emit('workspacesUpdated', workspaces);
                    logger.debug('Workspace cache updated', {
                        activeWorkspaces: Object.keys(workspaces).length
                    });
                } catch (error) {
                    logger.error('WORKSPACE_CACHE_WATCH_ERROR', `Error reading cache on file change: ${error.message}`, {
                        error: error.message
                    }, false);
                }
            });

            this.watcher.on('error', (error) => {
                logger.error('WORKSPACE_CACHE_WATCH_ERROR', `Workspace cache watcher error: ${error.message}`, {
                    error: error.message
                }, false);
            });

            this.isWatching = true;
            logger.debug('Started watching workspace cache file');
        } catch (error) {
            logger.error('WORKSPACE_CACHE_WATCH_START_ERROR', `Failed to start watching workspace cache: ${error.message}`, {
                error: error.message
            }, false);
            throw error;
        }
    }

    /**
   * Stop watching the cache file
   */
    async stopWatching() {
        if (!this.isWatching || !this.watcher) {
            return;
        }

        try {
            await this.watcher.close();
            this.watcher = null;
            this.isWatching = false;
            logger.debug('Stopped watching workspace cache file');
        } catch (error) {
            logger.error('WORKSPACE_CACHE_WATCH_STOP_ERROR', `Error stopping workspace cache watcher: ${error.message}`, {
                error: error.message
            }, false);
        }
    }

    /**
   * Get all active workspaces from the cache
   */
    async getActiveWorkspaces() {
        try {
            return await this._readCache();
        } catch (error) {
            logger.error('WORKSPACE_CACHE_READ_ERROR', `Failed to read workspace cache: ${error.message}`, {
                error: error.message
            }, false);
            return {};
        }
    }

    /**
   * Clean up stale entries (where the process is no longer running)
   */
    async cleanupStaleEntries() {
        try {
            await this._withLock(async () => {
                const cache = await this._readCache();
                const cleanedCache = {};
                let removedCount = 0;

                for (const [workspaceKey, entry] of Object.entries(cache)) {
                    if (await this._isProcessRunning(entry.pid)) {
                        cleanedCache[workspaceKey] = entry;
                    } else {
                        logger.debug(`Removing stale workspace entry: ${workspaceKey} (PID: ${entry.pid})`);
                        removedCount++;
                    }
                }

                if (removedCount > 0) {
                    await this._writeCache(cleanedCache);
                    logger.info(`Cleaned up ${removedCount} stale workspace entries`);
                }
            });
        } catch (error) {
            logger.error('WORKSPACE_CACHE_CLEANUP_ERROR', `Failed to cleanup stale entries: ${error.message}`, {
                error: error.message
            }, false);
        }
    }

    /**
   * Update workspace state in the cache
   */
    async updateWorkspaceState(port, updates) {
        const workspaceKey = port.toString();

        try {
            await this._withLock(async () => {
                const cache = await this._readCache();
                if (cache[workspaceKey]) {
                    // Merge updates with existing entry
                    cache[workspaceKey] = { ...cache[workspaceKey], ...updates };
                    await this._writeCache(cache);

                    logger.debug(`Updated workspace state for port ${port}`, {
                        port,
                        updates
                    });
                }
            });
        } catch (error) {
            logger.error('WORKSPACE_CACHE_UPDATE_ERROR', `Failed to update workspace state: ${error.message}`, {
                port,
                updates,
                error: error.message
            }, false);
        }
    }

    /**
   * Mark workspace as shutting down
   */
    async setShutdownTimer(port, shutdownDelay) {
        await this.updateWorkspaceState(port, {
            state: 'shutting_down',
            shutdownStartedAt: new Date().toISOString(),
            shutdownDelay: shutdownDelay,
            activeConnections: 0
        });

        logger.info(`Workspace on port ${port} entering shutdown state`, {
            port,
            shutdownDelay
        });
    }

    /**
   * Cancel shutdown timer and return to active state
   */
    async cancelShutdownTimer(port) {
        await this.updateWorkspaceState(port, {
            state: 'active',
            shutdownStartedAt: null,
            shutdownDelay: null
        });

        logger.info(`Workspace on port ${port} shutdown cancelled, returning to active`, {
            port
        });
    }

    /**
   * Update active connections count
   */
    async updateActiveConnections(port, connectionCount) {
        await this.updateWorkspaceState(port, {
            activeConnections: connectionCount
        });
    }

    /**
   * Shutdown the cache manager
   */
    async shutdown() {
        await this.stopWatching();
        await this.deregister();
        this.removeAllListeners();
        logger.debug('WorkspaceCacheManager shutdown complete');
    }

    // Private methods

    /**
   * Ensure the cache file exists, creating an empty one if necessary
   */
    async _ensureCacheFile() {
        try {
            await fs.writeFile(this.cacheFilePath, '{}', { flag: 'wx', mode: 0o600 });
        } catch (error) {
            if (error.code !== 'EEXIST') {
                throw error;
            }
        }
    }

    /**
   * Read the workspace cache from disk
   */
    async _readCache() {
        try {
            const content = await fs.readFile(this.cacheFilePath, 'utf8');
            return JSON.parse(content || '{}');
        } catch (error) {
            if (error.code === 'ENOENT') {
                return {};
            }
            throw error;
        }
    }

    /**
   * Write the workspace cache atomically to disk
   */
    async _writeCache(cache) {
        const content = JSON.stringify(cache, null, 2);
        const tmp = `${this.cacheFilePath}.${randomBytes(8).toString('hex')}.tmp`;
        await fs.writeFile(tmp, content, { flag: 'wx', mode: 0o600 });
        try {
            await fs.rename(tmp, this.cacheFilePath);
        } catch (error) {
            await fs.unlink(tmp).catch(() => {});
            throw error;
        }
    }

    /**
     * Execute a function with file locking to prevent race conditions
     */
    async _withLock(fn) {
        const execute = async () => this._acquireAndRunLock(fn);
        const queued = this._lockQueue.then(execute, execute);
        this._lockQueue = queued.catch(() => {});
        return queued;
    }

    async _tryBreakStaleLock(forceAfterWait = false) {
        try {
            const raw = await fs.readFile(this.lockFilePath, 'utf8');
            const pid = Number.parseInt(raw.split(':')[0], 10);
            const isDead = Number.isInteger(pid) && pid > 0 && !(await this._isProcessRunning(pid));
            const stat = await fs.stat(this.lockFilePath);
            const isStale = Date.now() - stat.mtimeMs > 30000;
            if (isDead || isStale || (forceAfterWait && (!Number.isInteger(pid) || pid <= 0))) {
                await fs.unlink(this.lockFilePath).catch(() => {});
                return true;
            }
        } catch {
            // Lock disappeared or is still being written
        }
        return false;
    }

    async _acquireAndRunLock(fn) {
        const maxRetries = 20;
        const retryDelay = 50;
        const token = `${process.pid}:${randomBytes(8).toString('hex')}`;

        for (let attempt = 0; attempt < maxRetries; attempt++) {
            try {
                await fs.writeFile(this.lockFilePath, token, { flag: 'wx', mode: 0o600 });

                try {
                    return await fn();
                } finally {
                    // Verify lock ownership before unlinking
                    try {
                        const current = await fs.readFile(this.lockFilePath, 'utf8');
                        if (current === token) {
                            await fs.unlink(this.lockFilePath);
                        }
                    } catch {
                        // Lock already removed
                    }
                }
            } catch (error) {
                if (error.code === 'EEXIST') {
                    const cleared = await this._tryBreakStaleLock(false);
                    if (cleared) continue;
                    await new Promise(resolve => setTimeout(resolve, retryDelay));
                    continue;
                }
                throw error; // Other errors are not retry-able
            }
        }

        // Last check for stale/invalid lock before failing
        if (await this._tryBreakStaleLock(true)) {
            logger.warn(`Cleared stale workspace lock file after ${maxRetries} attempts`, {
                lockFile: this.lockFilePath,
            });
            await fs.writeFile(this.lockFilePath, token, { flag: 'wx', mode: 0o600 });
            try {
                return await fn();
            } finally {
                try {
                    const current = await fs.readFile(this.lockFilePath, 'utf8');
                    if (current === token) {
                        await fs.unlink(this.lockFilePath);
                    }
                } catch {
                    // Lock already removed
                }
            }
        }

        throw new Error(`Failed to acquire workspace lock after ${maxRetries} attempts`);
    }

    /**
   * Check if a process is still running
   */
    async _isProcessRunning(pid) {
        if (!Number.isInteger(pid) || pid <= 0) return false;
        try {
            // Sending signal 0 checks if process exists without actually sending a signal
            process.kill(pid, 0);
            return true;
        } catch (error) {
            return error.code === 'EPERM';
        }
    }
}
