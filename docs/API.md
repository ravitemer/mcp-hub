# MCP Hub HTTP & SSE API Reference

All local management routes are served on `http://127.0.0.1:<port>` and require the rotating per-process management bearer token written to `${XDG_STATE_HOME:-~/.local/state}/mcp-hub/auth/<port>.header` (`0600` permissions):

```http
Authorization: Bearer <editor-token>
```

Unified MCP transport endpoints (`POST`/`GET`/`DELETE /mcp` for Streamable HTTP, plus legacy `GET /mcp` and `POST /messages` for SSE) use a **separate** client token written to `<port>.mcp.header`. Non-loopback `Host` headers and browser `Origin` headers are rejected with `403`.

JSON request bodies are capped at `4mb`. While the hub is still initializing (`state === "starting"`), management endpoints other than `/api/health`, `/api/events`, and `/api/oauth/*` return `503 Service Unavailable` (`HUB_NOT_READY`).

---

## Health & Lifecycle

### `GET /api/health`

Returns current hub readiness, local auth capability, active workspace digest, connected servers, SSE clients, MCP endpoint stats, and active workspaces.

```json
{
  "status": "ok",
  "local_auth": 1,
  "workspace_digest": null,
  "state": "ready",
  "server_id": "mcp-hub-37373",
  "version": "5.1.0",
  "activeClients": 1,
  "timestamp": "2026-12-17T00:00:00.000Z",
  "servers": [],
  "connections": { "totalConnections": 1, "connections": [] },
  "mcpEndpoint": { "totalClients": 0, "activeClients": 0 },
  "workspaces": { "current": "37373", "allActive": {} }
}
```

### `POST /api/restart`

Reloads configuration files, disconnects existing servers, and reconnects configured servers in-process.

```json
{ "status": "ok", "timestamp": "2026-12-17T00:00:00.000Z" }
```

### `POST /api/hard-restart`

Signals connected clients that the hub is restarting and initiates a graceful process exit (`SIGTERM`) after flushing the HTTP response so clients can spawn a fresh process with updated environment variables.

### `GET /api/workspaces`

Lists all active workspace hubs registered in the XDG workspace cache.

```json
{
  "workspaces": {
    "37373": {
      "pid": 12345,
      "port": 37373,
      "cwd": "/path/to/dir",
      "config_files": ["/Users/me/.config/mcphub/servers.json"],
      "state": "active",
      "activeConnections": 1,
      "shutdownDelay": 300000
    }
  },
  "timestamp": "2026-12-17T00:00:00.000Z"
}
```

---

## Server Management

### `GET /api/servers`

Lists all configured MCP servers along with connection status, capabilities (`tools`, `resources`, `resourceTemplates`, `prompts`), uptime, and error state. Pass `?includeDisabled=false` to omit tools excluded by `enabled_tools` / `disabled_tools` (defaults to `true` so management UIs can toggle disabled tools back on).

```json
{ "servers": [ ... ], "timestamp": "2026-12-17T00:00:00.000Z" }
```

### `POST /api/servers/info`

Body: `{ "server_name": "github" }`  
Query: `?includeDisabled=false` (optional — omits tools excluded by `enabled_tools` / `disabled_tools`; defaults to `true`)  
Returns `{ "server": { ... }, "timestamp": "..." }`.

### `POST /api/servers/start`

Body: `{ "server_name": "github" }`  
Starts or reconnects the specified server, records a session-scoped enabled override (preserved across unrelated config file reloads until disk changes or `POST /api/restart`), and broadcasts a `servers_updated` SSE event.

### `POST /api/servers/stop`

Body: `{ "server_name": "github" }`  
Query: `?disable=true` (optional — marks the server disabled for the current hub session, preserved across unrelated config file reloads until disk changes or `POST /api/restart`)  
Stops the specified server and broadcasts a `servers_updated` SSE event.

### `POST /api/servers/refresh`

Body: `{ "server_name": "github" }`  
Refreshes tools, resources, resource templates, and prompts for one server.

### `GET /api/refresh`

Refreshes capabilities across all connected servers.

```json
{ "status": "ok", "servers": [ ... ], "timestamp": "2026-12-17T00:00:00.000Z" }
```

---

## MCP Capability Execution

All execution endpoints accept an optional `request_options` object (`{ "timeout": 60000 }` — positive integer milliseconds capped at `3600000`).

### `POST /api/servers/tools`

```json
{
  "server_name": "filesystem",
  "tool": "read_file",
  "arguments": { "path": "README.md" },
  "request_options": { "timeout": 60000 }
}
```

Response: `{ "result": { "content": [ ... ], "isError": false }, "timestamp": "..." }`

### `POST /api/servers/resources`

```json
{
  "server_name": "filesystem",
  "uri": "file:///path/to/README.md",
  "request_options": { "timeout": 60000 }
}
```

Response: `{ "result": { "contents": [ ... ] }, "timestamp": "..." }`

### `POST /api/servers/prompts`

```json
{
  "server_name": "git",
  "prompt": "commit_help",
  "arguments": { "type": "feat" },
  "request_options": { "timeout": 60000 }
}
```

Response: `{ "result": { "description": "...", "messages": [ ... ] }, "timestamp": "..." }`

---

## OAuth Authorization

### `POST /api/servers/authorize`

Body: `{ "server_name": "remote-oauth-server" }`  
Starts PKCE OAuth authorization for a remote server that is in `unauthorized` state and returns the authorization URL / browser launch status. If the server configures a custom loopback `oauth.redirectUri` on another port (e.g. `http://127.0.0.1:3118/callback`), a temporary `127.0.0.1`-only listener is started automatically for the sign-in flow.

### `GET /api/oauth/callback`

OAuth redirect receiver (exempt from the editor bearer header because it is invoked by the browser redirect, authenticated by the single-use PKCE `state` parameter).

### `POST /api/oauth/manual_callback`

Body: `{ "url": "http://127.0.0.1:37373/api/oauth/callback?code=...&state=...&server_name=..." }` (or a configured custom `redirectUri` with `code` + `state` — `server_name` is resolved via constant-time `state` lookup when omitted)  
Completes OAuth authorization from a manually pasted redirect URL (useful over SSH or remote sessions).

---

## Marketplace

### `GET /api/marketplace`

Query parameters (all optional): `search`, `category`, `tags` (comma-separated or repeated), `sort` (`stars` | `name` | `newest`).

Response: `{ "servers": [ ... ], "timestamp": "..." }`

### `POST /api/marketplace/details`

Body: `{ "mcpId": "..." }`  
Fetches and caches README / detailed documentation for a marketplace server.

Response: `{ "server": { ... }, "timestamp": "..." }`

---

## Unified MCP Endpoint

Protected by `<port>.mcp.header` (`Authorization: Bearer <mcp-token>`). Exposed tools honor server-side `enabled_tools` / `disabled_tools` filtering on both `tools/list` and `tools/call`:

- **Streamable HTTP (Recommended):**
  - `POST /mcp` — Initialize a session (returns `Mcp-Session-Id`) or send JSON-RPC requests/notifications with `Mcp-Session-Id`.
  - `GET /mcp` *(with `Mcp-Session-Id`)* — Opens the optional Streamable HTTP notification SSE stream for `listChanged` updates.
  - `DELETE /mcp` *(with `Mcp-Session-Id`)* — Cleanly terminates the Streamable HTTP session.
- **Legacy SSE (Backwards-Compatible):**
  - `GET /mcp` *(without `Mcp-Session-Id`)* — Opens a legacy MCP SSE session stream (`text/event-stream`).
  - `POST /messages?sessionId=<id>` — Delivers JSON-RPC MCP client messages for an active legacy SSE session.

---

## Real-Time Event Stream (`GET /api/events`)

Opens a Server-Sent Events stream (`Content-Type: text/event-stream`, `Cache-Control: no-cache, no-store`).

### Event Types

| Event | Description |
|-------|-------------|
| `heartbeat` | Periodic keepalive (`every 10s`) with `connections` count and `timestamp` |
| `hub_state` | Hub lifecycle transitions (`starting`, `ready`, `restarting`, `restarted`, `stopping`, `stopped`, `error`) |
| `log_history` | Replays buffered startup/recent log entries on initial SSE connect (`{ "entries": [ ... ] }`) |
| `log` | Individual live log entry (`{ "type": "info"\|"warn"\|"error"\|"debug", "message": "...", "code": "...", "data": ..., "timestamp": "..." }`) |
| `subscription_event` | Domain updates keyed by `type`: `config_changed`, `servers_updating`, `servers_updated`, `tool_list_changed`, `resource_list_changed`, `prompt_list_changed`, `workspaces_updated` |

---

## Error Response Format

All `/api/*` errors return structured JSON (internal stack traces and raw `originalError` objects are stripped):

```json
{
  "error": "Missing server name",
  "code": "VALIDATION_ERROR",
  "data": { "field": "server_name" },
  "timestamp": "2026-12-17T00:00:00.000Z"
}
```

Common HTTP status codes:

- `400` — `VALIDATION_ERROR`, `INVALID_JSON`
- `401` — Missing or invalid Bearer token
- `403` — Disallowed `Host` or `Origin` header
- `404` — `SERVER_NOT_FOUND`
- `413` — `PAYLOAD_TOO_LARGE` (`> 4mb`)
- `503` — `HUB_NOT_READY` (hub still starting)
- `500` — Server/tool/resource/prompt execution errors

---

## Logging

- **Log file path**: `${XDG_STATE_HOME:-~/.local/state}/mcp-hub/logs/mcp-hub.log` (`0600` permissions, appended across sessions/workspaces rather than truncated on startup).
- **Redaction**: Sensitive keys (`authorization`, `token`, `secret`, `password`, `api_key`, etc.), Bearer/Basic headers, and URL userinfo credentials are automatically redacted before writing to disk or streaming over SSE.
- **Ring buffer**: Up to 200 recent log entries are kept in memory and replayed to newly connected SSE clients via `log_history`.
