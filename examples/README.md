# MCP Hub Integration Examples

This directory shows how to talk to a running `mcp-hub` (`>= 5.1.0`) instance using:

1. **Node.js Client (`node-client.js`)** — Uses Node `>= 22` built-in `fetch` with the local `0600` Bearer credentials:
   - Reads `${XDG_STATE_HOME:-~/.local/state}/mcp-hub/auth/<port>.header` for management REST/SSE APIs (`/api/health`, `/api/servers`, `/api/events`).
   - Connects directly to `POST`/`GET`/`DELETE /mcp` via `StreamableHTTPClientTransport` using `<port>.mcp.header`.
2. **Neovim Lua Integration (`neovim-integration.lua`)** — Zero-dependency Neovim `>= 0.10` example using built-in `vim.system` + `curl --header @<port>.header` (no `plenary.nvim` required).

> For full production Neovim integration (interactive UI, workspace SHA-256 review, CodeCompanion / Avante / CopilotChat extensions, and native Lua servers), use [`mcphub.nvim`](https://github.com/ravitemer/mcphub.nvim).

## Running the Node.js Example

Start a hub first:

```bash
mcp-hub --port 37373 --config ~/.config/mcphub/servers.json --watch
```

Then run:

```bash
node examples/node-client.js 37373
```

## External MCP Clients

To attach Claude Desktop, Codex CLI, Cursor, or VS Code to a running hub without writing custom code:

- **Local clients (recommended):** Use `mcp-hub --stdio --port 37373` (automatically reads the rotating `<port>.mcp.header`).
- **Streamable HTTP clients:** Connect to `/mcp` with `Authorization: Bearer <token>` from `<port>.mcp.header` (or behind an authenticated HTTPS gateway for remote VMs). See the root [README.md](../README.md#-connecting-mcp-clients) and [docs/API.md](../docs/API.md).
