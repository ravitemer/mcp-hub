# Troubleshooting Guide

## 1. Local Auth (`401` / `403`)

`mcp-hub` (`5.x`) listens only on `127.0.0.1` and separates credentials by role under `${XDG_STATE_HOME:-~/.local/state}/mcp-hub/auth/`:

- **`<port>.header`** — Editor management API (`/api/*`)
- **`<port>.mcp.header`** — External MCP clients (`POST`/`GET`/`DELETE /mcp`, legacy `POST /messages`, and `mcp-hub --stdio`)

Common fixes:
- **`401 Unauthorized`**: Ensure you are passing the matching role token (using the editor token on `/mcp` or the MCP client token on `/api/*` returns `401`) and that the token matches the currently running hub process (tokens rotate on every startup).
- **`403 Forbidden`**: Only `Host: 127.0.0.1:<port>` / `localhost:<port>` and absent or matching same-origin `Origin` headers are accepted. If behind a reverse proxy, set upstream `Host: 127.0.0.1:<port>` and reject untrusted browser origins.

## 2. OAuth, DCR `403` & HTML Response Errors

- **`Dynamic client registration failed: HTTP 403` or `does not support dynamic client registration`** (e.g. Slack, Figma):
  Configure pre-registered static OAuth credentials on the server entry in `servers.json`:
  ```json
  {
    "url": "https://mcp.slack.com/mcp",
    "oauth": {
      "clientId": "${SLACK_CLIENT_ID}",
      "clientSecret": "${SLACK_CLIENT_SECRET}",
      "scopes": ["channels:read"],
      "redirectUri": "http://127.0.0.1:3118/callback"
    }
  }
  ```
- **`Server returned an HTML page instead of JSON/MCP data`**:
  Usually indicates an incorrect endpoint path, missing `Authorization`/custom header, or an enterprise SSO/VPN login wall intercepting the request.
- **Stale or revoked OAuth tokens**:
  `mcp-hub 5.1.0` automatically invalidates rejected grants/clients via `invalidateCredentials()`. If a flow still stalls, retry authorization or delete the server's entry in `${XDG_DATA_HOME:-~/.local/share}/mcp-hub/oauth-storage.json`.

## 3. Streamable HTTP `/mcp` Sessions

- Every Streamable HTTP client must send `POST /mcp` (`initialize`) first and pass the returned `Mcp-Session-Id` header on subsequent `POST`/`GET`/`DELETE /mcp` requests.
- A `404` on `/mcp` means the hub restarted or the session was closed via `DELETE /mcp` — re-initialize a fresh session.
- A `400` on `POST /mcp` without `Mcp-Session-Id` means the body was not a valid JSON-RPC `initialize` request.

## 4. Verify Servers with MCP Inspector

Test any individual MCP server directly before troubleshooting the hub:

```bash
npx @modelcontextprotocol/inspector command arg1 arg2
```

Ensure `node` (`>= 22.0.0`), `npx`, or `uvx` are on the `PATH` seen by the hub. See [mcp-inspector](https://github.com/modelcontextprotocol/inspector) for details.

## 5. File Watching Issues

MCP Hub uses `chokidar` for config file watching (`--watch`). If edits aren't picked up reliably:

### Editor Settings (Neovim)
```vim
:set backupcopy?  " Recommended: auto or yes
:set backup?      " Recommended: nobackup
:set writebackup? " Optional: nowritebackup
```

### File Permissions
- Verify config files have read permissions and parent directories are accessible.
- Note that reviewed project configs pinned via `MCP_HUB_WORKSPACE_SHA256` intentionally reject silent disk changes until re-reviewed in Neovim.

### System Limits (Linux)
```bash
cat /proc/sys/fs/inotify/max_user_watches
# If too low:
echo fs.inotify.max_user_watches=524288 | sudo tee -a /etc/sysctl.conf
sudo sysctl -p
```
