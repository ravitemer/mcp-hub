<div align="center">
<h1>MCP Hub</h1>

**A lightweight, security-hardened coordinator for [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) servers and clients**

[![npm version](https://badge.fury.io/js/mcp-hub.svg)](https://www.npmjs.com/package/mcp-hub)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D%2022-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-2025--11--25-111827?style=flat-square)](https://modelcontextprotocol.io)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](LICENSE.md)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat-square)](CONTRIBUTING.md)
[![Sponsor](https://img.shields.io/badge/Sponsor-GitHub-EA4AAA?style=flat-square&logo=githubsponsors&logoColor=white)](https://github.com/sponsors/ravitemer)

[Quick Start](#-quick-start) · [Connecting Clients](#-connecting-mcp-clients) · [Configuration](#-configuration) · [CLI Reference](#-cli-reference) · [API & Events](docs/API.md) · [Neovim Plugin](https://github.com/ravitemer/mcphub.nvim)

</div>

<!-- corporate-feature:start -->
<!-- corporate-feature:end -->

---

MCP Hub runs a single local coordinator (`127.0.0.1`) that manages multiple local (`stdio`) and remote (`streamable-http` / `sse`) MCP servers and exposes two strictly separated, authenticated interfaces:

1. **Management REST & SSE API (`/api/*`)** — Start/stop/refresh servers, invoke tools/resources/prompts, query the marketplace, and stream live events & logs (powers [`mcphub.nvim`](https://github.com/ravitemer/mcphub.nvim)).
2. **Unified MCP Server Endpoint (`/mcp` & `--stdio` bridge)** — Aggregates capabilities from all connected servers under one namespaced connection (e.g. `filesystem__search`, `github__create_issue`) so external clients like Claude Desktop, Cursor, or VS Code connect once instead of spawning duplicate server processes.

---

## Feature Support

| Category | Feature | Support | Notes |
|----------|---------|---------|-------|
| **MCP Transports** | Streamable HTTP | ✅ | Primary transport for both remote MCP servers and the unified `/mcp` endpoint (`POST`/`GET`/`DELETE`) |
| | SSE | ✅ | Backwards-compatible fallback for legacy remote servers and legacy `/mcp` + `/messages` clients |
| | STDIO | ✅ | Local MCP servers + external client bridge (`mcp-hub --stdio`) |
| **Authentication** | Paired Local Auth (`local-auth-v1`) | ✅ | Loopback-only (`127.0.0.1`) with role-separated `0600` bearer tokens |
| | OAuth 2.1 + PKCE | ✅ | Dynamic registration, static `clientId`/`clientSecret`, `clientMetadataUrl`, custom loopback callbacks, `0600` storage |
| | Custom Headers | ✅ | API keys and bearer tokens with `${}` / `${cmd:}` expansion |
| **Capabilities** | Tools, Resources, Templates, Prompts | ✅ | Full `nextCursor` pagination, server-side `enabled_tools`/`disabled_tools` globs, and live `listChanged` propagation |
| | Roots, Sampling, Completion | ❌ | Not yet supported |
| **Configuration** | Universal `${}` & `${cmd:}` | ✅ | Environment, command substitution, and multi-pass variable resolution |
| | VS Code & JSON5 | ✅ | `servers` & `mcpServers` keys, `${env:}`, `${input:}`, predefined vars, comments |
| | Multi-file Merge & Watch | ✅ | Multiple `--config` files merged in order with selective reload |
| | Dev Mode Hot Reload | ✅ | Watches project files and restarts modified servers automatically |
| **Operations** | Workspaces & Auto-Shutdown | ✅ | Tracks active instances across projects with configurable grace delay |
| | Marketplace Registry | ✅ | Cached server catalog with search, category/tag filtering, and docs |

---

## 🚀 Quick Start

### Requirements

- **Node.js `>= 22.0.0`**

### Install

```bash
npm install -g mcp-hub@5.1.0
```

> Match the `mcp-hub` release to [`mcphub.nvim`](https://github.com/ravitemer/mcphub.nvim): **`mcp-hub@5.1.0`** pairs with **`mcphub.nvim` `7.1.0+`** (including `7.2.0`).

### Run

```bash
# Single configuration file
mcp-hub --port 37373 --config ~/.config/mcphub/servers.json

# Multiple config files (merged in order; later files override earlier ones)
mcp-hub --port 37373 \
  --config ~/.config/mcphub/servers.json \
  --config ./.mcphub/servers.json \
  --watch --auto-shutdown --shutdown-delay 300000
```

---

## 🔐 Security & Local Authentication (`5.x`)

`mcp-hub 5.x` enforces strict local access control by default:

- **Loopback-only binding**: Listens strictly on `127.0.0.1` and rejects non-loopback `Host` headers and browser `Origin` headers.
- **Role-separated rotating tokens**: On every startup, `mcp-hub` writes two `0600` header files under `${XDG_STATE_HOME:-~/.local/state}/mcp-hub/auth/`:
  - `<port>.header` — Management API (`/api/*`) credential for editors such as `mcphub.nvim`
  - `<port>.mcp.header` — MCP client credential for `/mcp` (`POST`/`GET`/`DELETE`), legacy `POST /messages`, and `mcp-hub --stdio`
- **Workspace integrity pinning**: When started with `MCP_HUB_WORKSPACE_SHA256`, the hub verifies the raw SHA-256 digest of the project config file before loading or reloading it.
- **Automatic secret redaction**: Authorization headers, tokens, passwords, and basic-auth URLs are redacted from logs (`0600` permissions) and SSE log broadcasts.

See [SECURITY.md](SECURITY.md) for reporting vulnerabilities.

---

## 🔌 Connecting MCP Clients

### Local Clients via `--stdio` Bridge (Recommended)

Connect Claude Desktop, Cursor, VS Code, or any stdio-compatible MCP client to an already running hub:

```json
{
  "mcpServers": {
    "Hub": {
      "command": "mcp-hub",
      "args": ["--stdio", "--port", "37373"]
    }
  }
}
```

- Reads the current `<port>.mcp.header` automatically on connect, so you never have to copy rotating local tokens after hub restarts.
- Never starts a duplicate hub or reads server configs directly.
- Run under the same user account and `XDG_STATE_HOME` as the hub. If your client cannot find `mcp-hub` on `PATH`, pass the absolute executable path (or run `:MCPHubClientConfig` inside Neovim).
- Reconnect the client after a hub restart; interrupted calls are not automatically replayed.

### Direct Streamable HTTP / SSE & Remote VM Access

The `/mcp` endpoint natively speaks **MCP Streamable HTTP** (`POST`/`GET`/`DELETE /mcp` with `Mcp-Session-Id`) and remains backwards-compatible with legacy **SSE** (`GET /mcp` + `POST /messages`).

For a hub running on a remote VM (or clients like Codex CLI, VS Code, or Cursor without a local `mcp-hub` install), keep `mcp-hub` bound to `127.0.0.1` behind an authenticating HTTPS reverse proxy (e.g. Caddy or Nginx) that:

- Authenticates remote clients and forwards `/mcp` (`POST`, `GET`, `DELETE`) and legacy `POST /messages` (and optionally `/api/*` with a separate editor token)
- Substitutes the host's current `<port>.mcp.header` (or `<port>.header` for `/api/*`)
- Sets upstream `Host: 127.0.0.1:<port>`, preserves query strings, disables response buffering for SSE, rejects untrusted `Origin` headers, and omits credentials from logs

**Direct Streamable HTTP client snippet** (clients supporting custom headers; legacy SSE clients can set `"type": "sse"` on the same `/mcp` URL):

```json
{
  "mcpServers": {
    "Hub": {
      "type": "streamable-http",
      "url": "https://hub.example/mcp",
      "headers": {
        "Authorization": "Bearer <gateway-client-token>"
      }
    }
  }
}
```

**Remote `--stdio` bridge** (keeps the gateway token in a `0600` file instead of app settings):

```bash
mcp-hub --stdio --server-url https://hub.example --auth-file /absolute/path/client.header
```

Where `client.header` is a user-owned `0600` single-line file containing `Authorization: Bearer <gateway-client-token>`.

---

## ⚙️ Configuration

MCP Hub supports JSON and JSON5 (comments & trailing commas) with both `mcpServers` and VS Code's `servers` key. **Every string field** (`command`, `args`, `env`, `cwd`, `url`, `headers`, `oauth`) supports universal `${}` placeholders.

### Example `servers.json`

```json5
{
  "mcpServers": {
    // Local STDIO server with command substitution, env vars, tool filtering, and dev hot-reload
    "local-server": {
      "command": "${MCP_BINARY_PATH}/server",
      "args": ["--token", "${API_TOKEN}", "--workspace", "${workspaceFolder}"],
      "env": {
        "API_TOKEN": "${cmd: op read op://vault/api/token}",
        "FALLBACK_FROM_HOST_ENV": null
      },
      "cwd": "${workspaceFolder}",
      "enabled_tools": ["read_*", "search_*"],
      "disabled_tools": ["*_unsafe"],
      "dev": {
        "enabled": true,
        "cwd": "/absolute/path/to/server",
        "watch": ["src/**/*.ts", "**/*.json"]
      }
    },

    // Remote Streamable-HTTP / SSE server with headers
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": {
        "Authorization": "Bearer ${env:GITHUB_PERSONAL_ACCESS_TOKEN}"
      }
    },

    // Remote OAuth server without Dynamic Client Registration (e.g. Slack, Figma)
    "slack": {
      "url": "https://mcp.slack.com/mcp",
      "oauth": {
        "clientId": "${SLACK_CLIENT_ID}",
        "clientSecret": "${SLACK_CLIENT_SECRET}",
        "scopes": ["channels:read"],
        "redirectUri": "http://127.0.0.1:3118/callback"
      }
    }
  }
}
```

### Universal Placeholder Syntax

| Syntax | Behavior |
|--------|----------|
| `${VAR}` / `${env:VAR}` | Resolves from server `env`, `MCP_HUB_ENV`, or `process.env` |
| `${cmd: command args}` | Executes command and substitutes trimmed stdout |
| `${workspaceFolder}` / `${cwd}` | Hub's current working directory |
| `${workspaceFolderBasename}` | Basename of the hub's working directory |
| `${userHome}` | Current user's home directory |
| `${pathSeparator}` / `${/}` | OS path separator (`/` or `\`) |
| `${input:variable-id}` | VS Code input variable (populated via `MCP_HUB_ENV` JSON) |
| `null` or `""` (in `env`) | Falls back to `process.env[KEY]` |

**Global Environment (`MCP_HUB_ENV`)**: Pass a JSON object in `MCP_HUB_ENV` to inject shared variables (including `input:*` entries) into all managed servers; server-specific `env` values override `MCP_HUB_ENV`.

### Server-Side Tool Filtering

Limit large capability sets (e.g. GitHub, Jira, cloud CLIs) per server with `enabled_tools` (allowlist) and `disabled_tools` (denylist):

- Both accept exact tool names or `*` / `?` glob patterns (e.g. `"issue_*"`, `"*_delete"`).
- `disabled_tools` always overrides `enabled_tools` (so `enabled_tools: ["issue_*"]` + `disabled_tools: ["issue_delete"]` exposes all issue tools except delete).
- Enforced server-side across both `/mcp` (`tools/list` and `tools/call`) and `POST /api/servers/tools`, while `GET /api/servers` keeps returning all tools by default (`?includeDisabled=false` to filter) so management UIs like `:MCPHub` can re-enable them.
- Updating `enabled_tools` / `disabled_tools` reloads in-place without restarting the server process.

### Static OAuth Client Credentials (`oauth`)

For remote MCP servers that reject RFC 7591 Dynamic Client Registration (such as Slack or Figma) or require a pre-registered OAuth app / fixed callback URL, add an optional `oauth` block on the server entry:

| Field | Type | Description |
|-------|------|-------------|
| `clientId` | `string` | Pre-registered OAuth client ID (skips Dynamic Client Registration) |
| `clientSecret` | `string` | Optional OAuth client secret (automatically redacted from logs, never written to `oauth-storage.json`) |
| `scopes` / `scope` | `string[] \| string` | Requested OAuth scopes |
| `redirectUri` | `string` | Custom redirect URI; loopback URLs on another port (e.g. `http://127.0.0.1:3118/callback`) automatically start a short-lived `127.0.0.1`-only callback listener during sign-in |
| `clientMetadataUrl` | `string` | HTTPS URL with non-root path for MCP `2025-11-25` Client ID Metadata Documents (SEP-991) |
| `tokenEndpointAuthMethod` | `string` | Optional override (`"none"`, `"client_secret_basic"`, `"client_secret_post"`, `"private_key_jwt"`) |

All string fields in `oauth` support `${ENV}` and `${cmd: ...}` placeholder substitution.

### Multiple Config Files

Passing `--config` multiple times merges server maps in order (later files override earlier server definitions with the same name). Non-existent files are skipped gracefully.

---

## 💻 CLI Reference

```bash
# Start hub server
mcp-hub --port <1-65535> --config <path> [--config <path2> ...] [options]

# Bridge an external MCP client over stdio to a running hub
mcp-hub --stdio [--port 37373 | --server-url https://hub.example --auth-file <path>]
```

| Flag | Description | Default |
|------|-------------|---------|
| `--port`, `-p` | Loopback port (`1`–`65535`) | Required (server) / `37373` (`--stdio`) |
| `--config`, `-c` | Path to config file (repeatable; merged in order) | Required (server) |
| `--watch`, `-w` | Watch config files and selectively reload changed servers | `false` |
| `--auto-shutdown` | Shut down automatically once no SSE clients remain connected | `false` |
| `--shutdown-delay` | Grace period in milliseconds before auto-shutdown (`>= 0`) | `0` |
| `--stdio` | Run as a stdio MCP client bridge to an existing hub | `false` |
| `--server-url` | Remote HTTPS gateway origin (with `--stdio`) | — |
| `--auth-file` | Path to `0600` `Authorization: Bearer ...` file (with `--stdio`) | — |
| `--check-local-access` | Print supported local auth protocol (`local-auth-v1`) | — |
| `--version`, `-v` | Print CLI version | — |
| `--help`, `-h` | Show help message | — |

---

## ❄️ NixOS / Home Manager

Add `mcp-hub` as a flake input:

```nix
{
  inputs = {
    mcp-hub.url = "github:ravitemer/mcp-hub";
  };
}
```

Add `inputs.mcp-hub.packages.${system}.default` to `environment.systemPackages` or `home.packages` (or pass `cmd = "${inputs.mcp-hub.packages.${system}.default}/bin/mcp-hub"` in [`mcphub.nvim`](https://ravitemer.github.io/mcphub.nvim/installation#nixos)).

---

## 📡 API, SSE Events & Logging

- **Full REST API, SSE Event Stream, Error Shapes & Logging Reference**: see **[docs/API.md](docs/API.md)**.
- **Logs**: Written with `0600` permissions (secrets redacted) to `${XDG_STATE_HOME:-~/.local/state}/mcp-hub/logs/mcp-hub.log` and streamed to connected clients over `GET /api/events` (including replay of buffered startup logs via `log_history`).
- **Troubleshooting**: See [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

---

## 🛠️ Development

```bash
npm install
npm test          # Vitest test suite
npm run lint      # ESLint
npm run build     # Bundle standalone dist/cli.js
```

---

## 💜 Sponsors

MCP Hub is free and open source. If you find it useful, consider [sponsoring on GitHub](https://github.com/sponsors/ravitemer).

[Monthly sponsorships for teams](https://ravitemer.github.io/mcphub.nvim/sponsor.html)

<p align="center">
  <a href="https://github.com/protivinsky"><img src="https://github.com/protivinsky.png" width="44px" alt="Tomas Protivinsky" /></a>
  <a href="https://github.com/CryogenicPlanet"><img src="https://github.com/CryogenicPlanet.png" width="44px" alt="CryogenicPlanet" /></a>
  <a href="https://github.com/olimorris"><img src="https://github.com/olimorris.png" width="44px" alt="Oli Morris" /></a>
  <a href="https://github.com/supermemoryai"><img src="https://github.com/supermemoryai.png" width="44px" alt="Super Memory" /></a>
  <a href="https://github.com/yingmanwumen"><img src="https://github.com/yingmanwumen.png" width="44px" alt="yingmanwumen" /></a>
  <a href="https://github.com/yetone"><img src="https://github.com/yetone.png" width="44px" alt="Yetone" /></a>
  <a href="https://github.com/omarcresp"><img src="https://github.com/omarcresp.png" width="44px" alt="omarcresp" /></a>
  <a href="https://github.com/petermoser"><img src="https://github.com/petermoser.png" width="44px" alt="petermoser" /></a>
  <a href="https://github.com/watsy0007"><img src="https://github.com/watsy0007.png" width="44px" alt="watsy0007" /></a>
  <a href="https://github.com/kohane27"><img src="https://github.com/kohane27.png" width="44px" alt="kohane27" /></a>
  <a href="https://github.com/copleykj"><img src="https://github.com/copleykj.png" width="44px" alt="Kelly Copley" /></a>
  <a href="https://github.com/nom-social"><img src="https://github.com/nom-social.png" width="44px" alt="Nom Social" /></a>
  <a href="https://github.com/serranomorante"><img src="https://github.com/serranomorante.png" width="44px" alt="Patricio Serrano" /></a>
  <a href="https://github.com/gwenwindflower"><img src="https://github.com/gwenwindflower.png" width="44px" alt="winnie" /></a>
</p>

## License

[MIT](LICENSE.md)
