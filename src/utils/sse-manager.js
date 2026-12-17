import EventEmitter from 'events';
import { randomUUID } from 'node:crypto';
import logger from './logger.js';

const HEART_BEAT_INTERVAL = 10000;

/**
 * Core event types supported by the SSE system
 */
export const EventTypes = {
  HEARTBEAT: 'heartbeat',
  HUB_STATE: 'hub_state',
  LOG: 'log',
  LOG_HISTORY: 'log_history',
  SUBSCRIPTION_EVENT: 'subscription_event'
};

/**
 * SSE connection states
 */
export const ConnectionState = {
  CONNECTED: 'connected',
  DISCONNECTED: 'disconnected',
  ERROR: 'error'
};

export const SubscriptionTypes = {
  CONFIG_CHANGED: 'config_changed',
  SERVERS_UPDATING: "servers_updating",
  SERVERS_UPDATED: 'servers_updated',
  TOOL_LIST_CHANGED: 'tool_list_changed',
  RESOURCE_LIST_CHANGED: 'resource_list_changed',
  PROMPT_LIST_CHANGED: 'prompt_list_changed',
  WORKSPACES_UPDATED: 'workspaces_updated'
}

/**
 * Hub states for UI synchronization
 */
export const HubState = {
  STARTING: 'starting',
  READY: 'ready',
  RESTARTING: 'restarting',
  RESTARTED: 'restarted',
  STOPPED: "stopped",
  STOPPING: 'stopping',
  ERROR: 'error',
};

/**
 * Manages Server-Sent Events (SSE) connections and event broadcasting
 */
export class SSEManager extends EventEmitter {
  /**
   * @param {Object} options Configuration options
   * @param {boolean} options.autoShutdown Whether to shutdown when no clients are connected
   * @param {number} options.shutdownDelay Delay in ms before shutdown
   * @param {number} options.heartbeatInterval Interval in ms for heartbeat events
   */
  constructor(options = {}) {
    super();
    this.connections = new Map();
    this.heartbeatInterval = options.heartbeatInterval || HEART_BEAT_INTERVAL
    this.autoShutdown = options.autoShutdown || false;
    this.shutdownDelay = options.shutdownDelay || 0;
    this.shutdownTimer = null;
    this.heartbeatTimer = null;
    this.workspaceCache = options.workspaceCache || null;
    this.port = options.port || null;

    this.setupHeartbeat();
    this.setupAutoShutdown();
  }

  /**
   * Sets up auto-shutdown behavior when no clients are connected
   * @private
   */
  setupAutoShutdown() {
    if (!this.autoShutdown) return;

    logger.debug("Setting up auto shutting down")
    this.on('connectionClosed', async () => {
      // Update workspace cache with current connection count
      if (this.workspaceCache && this.port) {
        await this.workspaceCache.updateActiveConnections(this.port, this.connections.size);
      }

      if (this.connections.size === 0) {
        if (this.shutdownTimer) {
          clearTimeout(this.shutdownTimer);
        }

        // Mark workspace as shutting down in cache
        if (this.workspaceCache && this.port) {
          await this.workspaceCache.setShutdownTimer(this.port, this.shutdownDelay);
        }

        // Re-check after awaiting cache write in case a client reconnected in the meantime
        if (this.connections.size > 0) {
          if (this.workspaceCache && this.port) {
            await this.workspaceCache.cancelShutdownTimer(this.port);
          }
          return;
        }

        if (this.shutdownTimer) {
          clearTimeout(this.shutdownTimer);
        }

        logger.debug(`Starting timer for auto shutdown (${this.shutdownDelay}ms)`);
        this.shutdownTimer = setTimeout(() => {
          logger.info('No active SSE connections, initiating shutdown', {
            shutdownDelay: this.shutdownDelay
          });
          process.emit('SIGTERM');
        }, this.shutdownDelay);
      }
    });
  }

  /**
   * Sets up periodic heartbeat events
   * @private
   */
  setupHeartbeat() {
    this.heartbeatTimer = setInterval(() => {
      this.broadcast(EventTypes.HEARTBEAT, {
        connections: this.connections.size,
        timestamp: new Date().toISOString()
      });
    }, this.heartbeatInterval);

    // Ensure timer doesn't prevent Node from exiting
    this.heartbeatTimer.unref();
  }

  /**
   * Adds a new SSE connection
   * @param {Request} req Express request object
   * @param {Response} res Express response object
   * @returns {Object} Connection object
   */
  async addConnection(req, res) {
    const id = randomUUID();

    const connection = {
      id,
      res,
      state: ConnectionState.CONNECTED,
      connectedAt: new Date(),
      lastEventAt: new Date(),
      send: (event, data) => {
        if (res.writableEnded || connection.state !== ConnectionState.CONNECTED) return false;

        try {
          res.write(`event: ${event}\n`);
          res.write(`data: ${JSON.stringify({
            ...data,
            timestamp: data?.timestamp || new Date().toISOString()
          })}\n\n`);

          connection.lastEventAt = new Date();
          return true;
        } catch (error) {
          connection.state = ConnectionState.ERROR;
          this.connections.delete(id);
          logger.log(
            'error',
            error.message,
            {
              clientId: id,
              event,
              error: error.stack
            },
            'SSE_SEND_ERROR',
            { exit: false, skipBroadcast: true }
          );
          return false;
        }
      }
    };

    // Configure SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-store');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering

    // Set error handling before adding connection
    req.on('error', (error) => {
      connection.state = ConnectionState.DISCONNECTED;
      this.connections.delete(id);
      logger.debug(`SSE_CONNECTION_ERROR: ${error.message}`, {
        error: error.message,
        stack: error.stack
      });
    });

    // Handle client disconnect
    req.on('close', () => {
      connection.state = ConnectionState.DISCONNECTED;
      if (this.connections.delete(id)) {
        this.emit('connectionClosed', { id, remaining: this.connections.size });
        logger.debug('SSE client disconnected');
      }
    });

    // Cancel any pending shutdown
    if (this.shutdownTimer) {
      clearTimeout(this.shutdownTimer);
      this.shutdownTimer = null;

      // Cancel shutdown in workspace cache
      if (this.workspaceCache && this.port) {
        await this.workspaceCache.cancelShutdownTimer(this.port);
      }
    }

    // Client may have disconnected while cancelling shutdown timer
    if (req.destroyed || res.writableEnded || connection.state !== ConnectionState.CONNECTED) {
      return connection;
    }

    this.connections.set(id, connection);

    // Update workspace cache with new connection count
    if (this.workspaceCache && this.port) {
      await this.workspaceCache.updateActiveConnections(this.port, this.connections.size);
    }

    logger.debug('SSE client connected', {
      clientId: id,
      totalConnections: this.connections.size
    });

    return connection;
  }

  /**
   * Broadcasts an event to all connected clients
   * @param {string} event Event type
   * @param {Object} data Event data
   * @returns {number} Number of clients the event was sent to
   */
  broadcast(event, data) {
    let sentCount = 0;

    for (const [id, connection] of this.connections) {
      if (connection.state === ConnectionState.CONNECTED) {
        if (connection.send(event, data)) {
          sentCount++;
        }
      } else {
        // Clean up dead connections
        this.connections.delete(id);
      }
    }

    return sentCount;
  }

  /**
   * Sends an event to a specific client
   * @param {string} clientId Client identifier
   * @param {string} event Event type
   * @param {Object} data Event data
   * @returns {boolean} Whether the event was sent successfully
   */
  sendToClient(clientId, event, data) {
    const connection = this.connections.get(clientId);
    if (!connection || connection.state !== ConnectionState.CONNECTED) {
      return false;
    }
    return connection.send(event, data);
  }

  /**
   * Gets stats about current connections
   * @returns {Object} Connection statistics
   */
  getStats() {
    return {
      totalConnections: this.connections.size,
      connections: Array.from(this.connections.values()).map(conn => ({
        id: conn.id,
        state: conn.state,
        connectedAt: conn.connectedAt,
        lastEventAt: conn.lastEventAt
      }))
    };
  }

  /**
   * Performs clean shutdown of all SSE connections
   */
  async shutdown() {
    logger.debug(`Shutting down SSE manager (${this.connections.size} connections)`);

    // Clear timers
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    if (this.shutdownTimer) {
      clearTimeout(this.shutdownTimer);
      this.shutdownTimer = null;
    }

    // Close all connections
    for (const connection of this.connections.values()) {
      if (!connection.res.writableEnded) {
        connection.res.end();
      }
    }

    this.connections.clear();
    this.removeAllListeners();

    logger.debug('SSE manager shutdown complete');
  }
}
