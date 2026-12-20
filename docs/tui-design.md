# mcp-hub terminal UI — design (Phase 1)

Status: **proposal, awaiting maintainer review**. Nothing here is implemented yet.
Date: 2026-12-20. Baseline: `mcp-hub` `main` @ `9d757d6` (v5.1.0), `mcphub.nvim` `main` @ `250d7e8` (v7.2.3).

---

## 1. TL;DR

1. **D1 – Architecture:** the hub stays a daemon; the TUI is `mcp-hub ui`, a *pure client* of the existing `/api/*` + SSE API (same as mcphub.nvim). It discovers hubs from `workspaces.json`, attaches to one (picker if several), and from Milestone 4 can spawn a detached hub when none is running.
2. **D2 – Repository:** same repo, same npm package. New code under `src/client/` (framework-free API/state layer) and `src/tui/`, bundled as a second lazily loaded esbuild output so `--stdio` and server start-up don't pay for it.
3. **D3 – Stack:** **TypeScript + Ink 8 (React 19)**. Users already need Node ≥ 22 for the hub, so the TUI installs for free with `npm i -g mcp-hub`; the client layer is reusable by a future VS Code extension or web UI. Go + Bubble Tea v2 is the runner-up and the fallback if the Ink spike in M1 fails its budget.
4. **D4 – API:** mostly additive tags and fields in M1–M2. The big change is in M3: **the hub never writes config files today.** mcphub.nvim writes them itself. The hub gets a config read/write API (`GET /api/config`, `PUT|PATCH|DELETE /api/servers/config`, `persist` on start/stop), which mcphub.nvim can adopt later.
5. **Milestone 1:** discover/attach (with picker) → server list with live status over SSE → start/stop and enable/disable (session-scoped, labelled as such) → error detail with the server's stderr tail → live logs filterable by server → `?` help and hint bar. One small hub change: stderr log lines tagged with their server, plus `stderr_tail` in server info.

---

## 2. Findings from the codebase

Everything below was read from source or observed by running the hub (§2.4). Corrections to the brief are listed first.

### 2.1 Things in the brief that turned out to be wrong or incomplete

| # | Brief said | What the code does |
|---|---|---|
| F1 | "The hub already persists `disabled: true/false` through `configManager.updateConfig` when servers are disabled/enabled via the API." | **No hub code path writes a user config file.** `MCPHub.startServer/stopServer` always take the `setSessionDisabled` branch because `ConfigManager` defines that method (`src/MCPHub.js:147-155`, `:169-177`, `src/utils/config.js:137-160`). The `updateConfig` fallback is dead code, and `updateConfig(object)` only replaces the in-memory config anyway (`src/utils/config.js:175-179`). The only files the hub writes are its own state: marketplace cache, `workspaces.json`, OAuth tokens and auth headers (`grep writeFile src/`). |
| F2 | (implied) API disable is durable | API enable/disable is **session-scoped** and is wiped by `POST /api/restart` (`src/MCPHub.js:44-46` → `clearSessionDisabledOverrides`). This matches `docs/API.md`, but it means a TUI built on today's API cannot make a "disable" survive a hub restart. |
| F3 | (question) which config mutations live in Lua | **All of them.** mcphub.nvim writes the JSON file directly for enable/disable (`lua/mcphub/hub.lua:729-735`, `:805-815`), tool/resource/prompt filters (`lua/mcphub/ui/views/main.lua:861`), auto-approve and custom instructions, which are plugin-only keys (`main.lua:161`, `:719`, `:761`, `:874`), add/edit/rename (`lua/mcphub/utils/init.lua:552-559`), delete (`utils/init.lua:679`) and marketplace install, which is just "add server" with a prefilled template (`lua/mcphub/ui/views/marketplace.lua:631-660`). The writer is `config_manager.update_server_config` → `write_config_file` (`lua/mcphub/utils/config_manager.lua:169-215`, `:364-452`). The hub picks up the change only because the plugin always starts it with `--watch` (`lua/mcphub/hub.lua:286-291`). The plugin calls the API only for remote hubs, pinned project files, or when it explicitly asks (`hub.lua:774-788`, `:849-866`). |
| F4 | "zero-config start" | The hub itself has no defaults: `--port` and `--config` are `demandOption: true` (`src/utils/cli.js:70-81`). The de-facto defaults (`37373`, `~/.config/mcphub/servers.json`) live in the Neovim plugin (`lua/mcphub/config.lua:14`, `:18`). Only the `--stdio` bridge defaults to port 37373 (`src/utils/stdio-bridge.js:19`). |
| F5 | `hub_state` includes `stopped` | `stopped` is **never delivered** to SSE clients on shutdown. The SSE manager closes every stream (`src/server.js:417-421`) before `setState(STOPPED)` runs (`:422`). Observed: `ready → restarting → stopping → EOF` on `hard-restart`. Clients must treat stream EOF as "hub gone". |
| F6 | `/api/hard-restart` restarts the hub | It only **exits** the process (`src/server.js:765-786`, `process.emit("SIGTERM")`). Whoever spawned the hub has to start it again. mcphub.nvim does that when it owns the process. A TUI that merely attached cannot, because the workspace entry does not record how the hub was launched (`src/utils/workspace-cache.js:68-78`). |

### 2.2 Other facts that shape the design

- **Auth.** Tokens are written as `Authorization: Bearer <hex>\n` to `<state>/mcp-hub/auth/<port>.header` and `<port>.mcp.header`, by atomic rename, with mode `0600`, in a `0700` directory (`src/utils/local-access.js:28-35`, `:58-72`). They are revoked (unlinked) on shutdown (`:51-56`, `src/server.js:397`). `readBearer` is the reference validator a client must replicate: absolute path, regular file, ≤ 4 KiB, owned by the current uid, no group/other bits on POSIX, strict regex (`local-access.js:16-26`). The state base for auth is `XDG_STATE_HOME || ~/.local/state` with **no legacy fallback** (`local-access.js:6-10`).
- **Hub discovery.** `workspaces.json` lives in `getXDGDirectory('state')` (`src/utils/workspace-cache.js:16`). That function **does** fall back to `~/.mcp-hub/` if the directory exists (`src/utils/xdg-paths.js:18-25`), and mcphub.nvim mirrors the fallback (`lua/mcphub/utils/workspace.lua:115-126`). A client must apply both rules exactly: legacy fallback for `workspaces.json`, none for `auth/`. Entries are keyed by port and hold `cwd, config_files, pid, port, startTime, state, activeConnections, shutdownStartedAt, shutdownDelay` (`workspace-cache.js:68-78`). Stale entries are cleaned only when a hub starts (`server.js:186-187`), so a client must check that the pid is alive and probe `/api/health`.
- **`config_source` is the path as given on the command line**, so it can be relative to the hub's cwd. Observed: `"config_source": "scratch/tui-spike/fixture.json"` (assigned at `src/utils/config.js:246-249`, exposed at `src/MCPConnection.js:818`). Clients must resolve it against the workspace entry's `cwd`.
- **Pinned workspace files.** With `MCP_HUB_WORKSPACE_SHA256` set, the hub requires exactly two config paths and verifies the second file's SHA-256 (`src/utils/config.js:191-202`). Any hub-side writer must treat that file as read-only, as the plugin already does (`config_manager.lua:170-177`).
- **Server status model** (`src/MCPConnection.js:38-44`): `connected | connecting | disconnected | unauthorized | disabled`. `getServerInfo` returns `status, error, uptime, lastStarted, authorizationUrl, serverInfo, config_source, capabilities{tools,resources,resourceTemplates,prompts}` (`MCPConnection.js:799-820`). There is no pid, no exit code, no "stopped by user" vs "crashed" distinction, and no stderr.
- **Error detail is poor.** stderr is logged as a `warn` whose message is `"<name> stderr: …"` with `data: {}` (`MCPConnection.js:839-847`), and the server's `error` is the generic transport error. Observed for a server that prints `boom: missing API key` and exits 3: `error = "MCP error -32000: Connection closed"`. The real cause exists only in an untagged log line.
- **Logs.** Entries are `{type, message, data, timestamp, code?}`, redacted before broadcast (`src/utils/logger.js:121-156`). The in-memory history is a single 200-entry ring shared by all servers and replayed only on SSE connect (`logger.js:60`, `src/server.js:436-444`). There is no query endpoint. Many server-scoped lines carry `data.server` (e.g. `MCPHub.js:83-87`), but stderr and transport lines do not.
- **Tool filters** (`enabled_tools`/`disabled_tools`) are applied in place without restarting the server when only those fields change (`src/MCPHub.js:217-231`). `GET /api/servers` returns filtered-out tools by default, so UIs can toggle them back on (`src/server.js:715`).
- **OAuth.** `POST /api/servers/authorize` calls `open()` **on the hub's machine** and returns `{authorizationUrl}` (`src/MCPConnection.js:761-781`). Manual completion exists via `POST /api/oauth/manual_callback` (`src/server.js:990-1003`). Success broadcasts `servers_updated` (`server.js:978-981`).
- **Descriptions can be misattributed.** A configured server whose *name* matches a registry id gets that registry entry's description (`src/MCPConnection.js:66-78`). Observed: a local echo server named `everything` was described as "Official MCP reference and test server…". This is cosmetic, but a TUI should not present that text as authoritative.
- **Marketplace.** The registry (`https://ravitemer.github.io/mcp-registry/registry.json`, `src/marketplace.js:108`) already carries `installations[]` with config templates and parameters (`marketplace.js:120-140`), so "install" is "add server with a prefilled template".
- **Global env.** mcphub.nvim passes resolved `global_env` through `MCP_HUB_ENV` (`lua/mcphub/hub.lua:293-299`, `src/utils/env-resolver.js:24-34`). A hub spawned by the TUI will not have it, so servers that rely on it behave differently. This matters for D1 coexistence.
- **The stdio bridge never starts a hub** and reads the token once (`src/utils/stdio-bridge.js:25-36`, README "Never starts a duplicate hub"). For Claude Desktop/Cursor users the hub must therefore already be running, which is the strongest argument for D6's service install.
- **Packaging.** All dependencies are devDependencies bundled by esbuild into one 2.0 MB `dist/cli.js` (`scripts/build.js`, `package.json` `files`). The Nix flake builds with `buildNpmPackage` and a pinned `npmDepsHash` (`flake.nix`). **Any `package-lock.json` change requires updating that hash**, or the "Nix prefetch-npm-deps & build" CI job fails. CI runs on Ubuntu, macOS and Windows with Node 22 and 24 (`.github/workflows/ci.yml:20-28`).
- **User demand.** Issue #106 asks for `mcp-hub serve` without Neovim; issue #121 asks for unix sockets.

### 2.3 How mcphub.nvim uses the hub (compatibility surface)

Endpoints used: `health`, `servers/start`, `servers/stop?disable=true`, `servers/tools|resources|prompts`, `servers/authorize`, `oauth/manual_callback`, `refresh`, `hard-restart`, `marketplace`, `events` (`lua/mcphub/hub.lua:672-1958`). Auth uses curl `--header @<port>.header`, so the file is re-read on every request (`hub.lua:17-21`, `:40`). The plugin matches an existing hub by root dir and config file list (`hub.lua:147-155`). Nothing proposed below changes any of these.

### 2.4 Spikes run (kept in `scratch/tui-spike/`, to be deleted or moved in Phase 2)

1. **Real hub probe.** I ran `node src/utils/cli.js --port 39111 --config scratch/tui-spike/fixture.json --watch` with a healthy stdio server (`echo`), a failing one (prints to stderr, exits 3) and a disabled one, then drove it with curl.
   Observed:
   - Statuses `connected`, `disconnected` + `"MCP error -32000: Connection closed"`, and `disabled`.
   - The stderr line had `data:{}`.
   - The tool call `echo` returned `hihi`.
   - `stop?disable=true`, `start` and `restart` each emitted `servers_updated`.
   - `hard-restart` produced `restarting → stopping → EOF` and removed both header files, and `workspaces.json` became `{}`.
2. **Ink 8 cost.** A three-pane layout with 40 servers and a 5,000-line log ring, using a 20-line visible window, re-rendered **≈ 9.6 ms per update** across 500 synchronous updates (ink-testing-library, Node 22). That is well inside a 33 ms frame, and real Ink also throttles renders. A minimal Ink + React app bundles to **≈ 400 KB minified (≈ 139 KB gzip)** and cold-starts in **≈ 130–160 ms**, the same as `mcp-hub --version` today (≈ 130 ms). Bundling Ink needs one esbuild alias that stubs `react-devtools-core`.

---

## 3. Decisions

Criteria from the brief, in priority order: **C1** simplicity, **C2** no ecosystem fork, **C3** security, **C4** solo maintainability, **C5** distribution, **C6** extensibility.

### D1. How the TUI relates to the hub

**Options**
- **A. Pure client**: `mcp-hub ui` talks only to `/api/*` + SSE, like mcphub.nvim.
- **B. Embedded**: `mcp-hub --tui` runs the hub in-process and draws the UI on the same stdout.
- **C. Both**: a daemon plus a client, where the client may *spawn* the daemon.

| | C1 simple | C2 no fork | C3 security | C4 maint. | C5 dist. | C6 extensible |
|---|---|---|---|---|---|---|
| A pure client | ◐ needs a running hub | ✅ one hub behaviour | ✅ uses the same tokens | ✅ | ✅ | ✅ the client layer is the product |
| B embedded | ✅ one command | ❌ a second lifecycle; nvim and stdio bridges cannot share a TUI-owned hub that dies with the terminal | ◐ hub logs on stdout fight the UI | ❌ | ✅ | ❌ |
| C client that can spawn | ✅ | ✅ | ✅ | ◐ spawn and lifecycle code | ✅ | ✅ |

**Recommendation: C, built as A first.** The TUI is always an HTTP/SSE client. From M4 it can also start a detached hub. Lifecycle rules:

1. **Discovery.** Read `workspaces.json` (with the legacy fallback), keep entries whose pid is alive, and probe `GET /api/health` with the port's management header.
   - One healthy hub: attach.
   - Several: show the **hub picker**, preselecting the last-used port (remembered in `<state>/mcp-hub/ui.json`) and then the one whose `cwd` matches the current directory.
   - None: show the "no hub" empty state with the exact command to run (M1), or a **Start** action (M4).
   - `--port N` skips discovery.
2. **Spawning (M4).** Spawn `mcp-hub serve` detached, with stdio going to the existing log file, and pass:
   - default port `37373`;
   - default config `~/.config/mcphub/servers.json` as an absolute path, created as `{ "mcpServers": {} }` after a confirm;
   - `--watch`, and **no `--auto-shutdown`**, because Claude Desktop and Cursor bridges need the hub to outlive the TUI.

   The defaults match mcphub.nvim's, so Neovim attaches to the same hub instead of starting a second one. This needs verification; see R3.
3. **Quit.** `q` leaves the hub running and the exit message says so ("hub keeps running on :37373 — `mcp-hub ui` to come back, `Q` inside the UI stops it"). `Q` stops the hub after a confirm.
4. **Tokens.** Read `<port>.header` at connect time and again after any 401 or reconnect. Hold it in memory only. Never log it, put it in an error message, or write it anywhere. Apply `readBearer`'s checks, skipping the mode bits on Windows as the hub does.
5. **Hub restarts underneath.**
   - `hub_state: restarting` dims the list and disables actions.
   - `restarted` re-fetches `/api/servers`.
   - Stream EOF or a connection error moves to **Reconnecting…** with backoff (250 ms → 4 s) that re-reads `workspaces.json` and the header file on each try. The new process has new tokens, and possibly a new pid on the same port.
   - After 30 s, show "hub is gone" with a Start action (M4) or the command to start it (M1).
6. **Auto-shutdown interplay.** An attached TUI is an SSE client, so it keeps an nvim-spawned `--auto-shutdown` hub alive while open (`src/utils/sse-manager.js:79-120`). That is desirable, and the help screen documents it.

**What would change my mind:** if most target users run exactly one client per machine and never use Neovim or a bridge, B's single process becomes attractive. In that case I would still implement A first and add `mcp-hub ui --foreground` later as a thin wrapper.

### D2. Repository layout

**Options:** (a) same repo, same package; (b) same repo as npm workspaces (`packages/hub`, `packages/client`, `packages/tui`); (c) separate repo `mcp-hub-tui`.

| | Releases | CI | API drift | Discovery/install | Contributor friction |
|---|---|---|---|---|---|
| (a) same package | ✅ one version, one tag | ✅ the existing matrix | ✅ an API change and its client change land in one PR; integration tests run against the real hub | ✅ `npm i -g mcp-hub` → `mcp-hub ui` | ✅ |
| (b) workspaces | ◐ several versions or lockstep | ◐ | ✅ | ◐ two packages | ◐ workspace tooling; the Nix `buildNpmPackage` setup gets harder |
| (c) separate repo | ✅ independent cadence | ❌ duplicate CI; cross-repo contract tests | ❌ a third compatibility matrix on top of hub ↔ nvim | ❌ a second install step | ◐ |

**Recommendation: (a).**
- Add `src/client/` (TypeScript, no UI imports: auth file, HTTP, SSE parser, reconnect, a typed reducer-style store) and `src/tui/` (TSX).
- `scripts/build.js` gains a second entry that emits `dist/tui.js`, which `cli.js` loads with `await import()` only for `ui`. `--stdio` and server start-up therefore never load React. Add `dist/tui.js` to `files`.
- Extract `src/client` into a published package (b) only when a second consumer actually exists, such as a VS Code extension.

With D3's choice there is no toolchain reason to split. If D3 had been Go, I would still recommend the same repo, with a `tui/` Go module and `tui/vX` tags, to keep API and client changes in one PR.

**What would change my mind:** a second frontend (web or VS Code) starting at the same time as the TUI would justify (b) from day one.

### D3. Language and TUI framework

Versions checked on 2026-12-20 against npm, crates.io and the Go module proxy:
- **Ink 8.0.0** (2026-10-03; `engines.node >=22`; peer `react >=19.3`)
- **Bubble Tea v2.4.1** (`charm.land/bubbletea/v2`, 2026-12-16), with Lip Gloss v2.1.1 and Bubbles v2.2.2
- **Ratatui 0.30.2** (2026-06-19)
- **OpenTUI `@opentui/core` 0.9.19** (2026-12-18; `engines: bun >=1.3.14, node >=26.4`; native Zig core)
- **Textual 8.2.8** (Python)

| | UX ceiling | Distribution | Code sharing with hub | Solo maint. (JS/Lua) | Contributor appeal | Testability |
|---|---|---|---|---|---|---|
| **TS + Ink 8** | ◐+ Flexbox layout (Yoga), focus management, `useInput`. **No mouse.** Scrolling is manual (`overflow` + `contentOffsetY`), and lists need windowing. The spike shows the performance is fine. | ✅ **free**: already inside the npm package users install; Nix, Windows, Homebrew-via-npm unchanged | ✅ same language; the client layer is reusable by VS Code or web | ✅ | ✅ React-in-terminal is widely known | ✅ `ink-testing-library` `lastFrame()` goldens (4.0.0 is old but small; fallback is to render to a fake stdout ourselves) |
| **Go + Bubble Tea v2** | ✅ best-in-class for this genre: `bubbles` list with fuzzy filter, viewport, `key.Binding` + `help` (hint bar for free), full mouse, keyboard enhancements | ◐ a static binary is great on its own, but the hub still needs Node, so it is a **second artifact** for every user. Needs goreleaser → Homebrew tap, Scoop or winget, Nix derivation, *plus* npm platform packages esbuild-style if it should arrive via `npm i -g mcp-hub` | ❌ API types duplicated (or generated from a schema we would have to write) | ◐ a new language and toolchain | ✅ | ✅ `teatest` + `x/exp/golden` |
| **Rust + Ratatui** | ✅ fastest; immediate mode means more glue for forms and lists | ◐ as Go; `cargo install` is slow for users | ❌ | ❌ steepest curve | ◐ | ✅ `TestBackend` buffer asserts |
| **OpenTUI** | ✅ very capable; powers OpenCode | ❌ **requires Bun or Node ≥ 26.4**, incompatible with the hub's Node ≥ 22 floor; 0.x API; native Zig binaries | ✅ TS | ◐ | ◐ | ◐ |
| **Python + Textual** | ✅ | ❌ adds a Python runtime | ❌ | ◐ | ✅ | ✅ snapshot testing |

**Should the TUI be what makes mcp-hub installable without Node?** No, not yet. A Go TUI does not remove Node, because the hub is still Node. The thing that would remove Node is a single-executable hub (Node SEA or Bun compile), which is orthogonal to the TUI choice. It should be evaluated separately, and an Ink TUI would ride along inside such a binary automatically.

**Recommendation: TypeScript + Ink 8.**
- It wins on C2 (one language and one package with the hub), C4 (your fluency), C5 (zero extra install step on every platform, Nix included) and C6 (the client layer is directly reusable by VS Code or web).
- It costs on C1: no mouse, and I write a small windowed `List`/`Viewport`/`HelpBar` component set myself, about 400 lines. The spike indicates performance is not a problem. Claude Code and Gemini CLI are large, keyboard-driven Ink applications in production, which is evidence the ceiling is high enough for this genre.
- Use TypeScript for `src/client` and `src/tui` only, built by the existing esbuild (it transpiles TS and TSX natively), with `tsc --noEmit` added to `npm run lint`. The existing JS hub is untouched.

**What would change my mind**, decided in a 1-day spike at the start of M1:
- The real Ink app, streaming 200 log lines per second into the log pane, exceeds a 33 ms render or visibly flickers in Windows Terminal or macOS Terminal.
- Or you decide mouse support is a must-have.

In either case, switch to **Go + Bubble Tea v2** in a `tui/` module in this repo. Ship it via goreleaser (Homebrew, Scoop, Nix) and npm optional-dependency platform packages, and keep the `src/client` contract tests as the API spec.

### D4. Hub API gaps

Legend: **S** = existing endpoint is sufficient. **Δ** = additive change proposed. **nvim** = also simplifies mcphub.nvim.

| TUI feature | Served today by | Gap | Proposed additive change | Milestone | nvim |
|---|---|---|---|---|---|
| Discover hubs | `workspaces.json`, `GET /api/workspaces`, `GET /api/health` | No version or launch args in the entry; stale entries | Add `version`, `argv` (flags and absolute config paths only, no env) and `watch`/`autoShutdown` to the workspace entry; add `config_files` (absolute), `pid`, `startedAt` to `/api/health` | M1 (health), M4 (argv) | ✅ respawn logic |
| Live server list and status | `GET /api/servers`, SSE `servers_updated`, `hub_state` | None for the basics | — (S) | M1 | |
| Why did it fail? | `error` field | Real cause only in an untagged stderr log line (§2.2) | Tag stderr lines `code: "SERVER_STDERR"`, `data.server`; keep a per-server stderr ring (last 50 lines, redacted) and expose `stderr_tail` (last 20) in `getServerInfo`; add `exitCode` if the SDK transport exposes it (spike) | **M1** | ✅ |
| Start/stop, enable/disable | `POST /api/servers/start`, `stop?disable=true` | Session-scoped only; lost on `/api/restart` (F2) | `persist: true` in the body writes `disabled` to the server's source file through the config writer below. If the file is read-only, fall back to the session override and return `persisted: false, reason` | M3 | ✅ replaces `update_server_config({disabled})` |
| Per-server logs | SSE `log` + `log_history` (200 shared) | No server tag on all lines; no query | Add `server` to all MCPConnection log calls; `GET /api/logs?server=&level=&limit=` over the ring; per-server stderr ring above | M1 (tag), M2 (query) | ✅ |
| Server status, uptime, error detail | `getServerInfo` | No pid, no last-error time, no crashed vs stopped | Add `pid` (stdio), `lastError: {message, code, at}`, `stoppedBy: "user"\|"error"\|null` | M2 | ✅ |
| Config provenance | `config_source` per server | Relative paths; no writability; no list of files | `GET /api/config` → `{files:[{path (absolute), exists, writable, readOnlyReason: "pinned-workspace"\|"permissions"\|null, format: "mcpServers"\|"servers", hasComments, sha256, servers:[…]}], watch}`; resolve `config_source` to absolute | M3 | ✅ |
| Read one server's config | none (nvim reads the file) | No raw-config read | `GET /api/servers/config?server_name=` → the server object as written in its source file (placeholders unresolved) plus `{config_source, sha256}` | M3 | ✅ |
| Add / edit / rename server | none | Hub cannot write config (F1) | `PUT /api/servers/config` `{server_name, config, config_source?, base_sha256?}`, details below | M3 | ✅ removes `write_config_file` |
| Remove server | none | same | `DELETE /api/servers/config` `{server_name, base_sha256?}` | M3 | ✅ |
| Tool/resource/prompt enable-disable | none (nvim writes `disabled_tools` etc.) | same | `PATCH /api/servers/config` `{server_name, patch:{disabled_tools:[…]}}` (shallow merge; `null` deletes a key). The hub already hot-applies filter-only changes (`MCPHub.js:217-231`) | M3 | ✅ |
| Marketplace browse | `GET /api/marketplace`, `POST /api/marketplace/details` | None for browse | — (S) | M4 | |
| Marketplace install | none | Same as add | Client renders `installations[].config` + `parameters` into a form, then `PUT /api/servers/config`. No new endpoint. | M4 | ✅ |
| OAuth from a terminal | `POST /api/servers/authorize`, `POST /api/oauth/manual_callback` | `authorize` always tries `open()` on the hub host | Accept `{open_browser: false}` and just return `authorizationUrl`. The TUI opens the browser itself when local, or shows and copies the URL for SSH, then offers "paste redirect URL" via `manual_callback` | M2 | ✅ |
| Hub reload / stop | `POST /api/restart`, `POST /api/hard-restart` | No plain "stop" | `POST /api/shutdown`, the same as hard-restart without the "restarting" semantics | M4 | |
| Detect `stopped` | `hub_state` | `stopped` never delivered (F5) | Document that EOF means stopped. Optionally broadcast `stopping` with `{reason}` | M1 (docs) | |
| Run tool / read resource / get prompt | `POST /api/servers/tools\|resources\|prompts` | None | — (S); use `request_options.timeout` | M2 | |
| Start without flags | — | `--port`/`--config` required (F4) | `mcp-hub serve` (and bare `mcp-hub` with flags) default to `37373` + `~/.config/mcphub/servers.json`. Existing invocations unchanged. | M4 | |

**Config writer semantics** (the one substantive new hub module, `src/utils/config-writer.js`, M3):
- **Target file.** Use the server's `config_source`. A new server goes to the first writable file, or to `config_source` if given.
- **Refusals.**
  - The pinned workspace file is refused with `409 CONFIG_READ_ONLY`.
  - If `base_sha256` is given and differs from the current file, the write is refused with `409 CONFIG_CONFLICT`. This optimistic concurrency stops the TUI and Neovim from clobbering each other.
- **What is preserved.** The `servers` vs `mcpServers` key, unknown top-level keys (`nativeMCPServers`), unknown per-server keys (`autoApprove`, `custom_instructions`), key order, 2-space indent, and file mode.
- **Write and apply.** Write atomically (tmp + rename). Then call `configManager.loadConfig()` + `mcpHub.handleConfigUpdated()` directly, so the change applies with or without `--watch`. The watcher's follow-up reload diffs as "no significant changes", so nothing applies twice.
- **JSON5 files with comments** would lose their comments. Default: write anyway, as nvim already does, keeping one `<file>.bak`, and the TUI warns once. This is open question Q3.
- **Security.** Raw configs can contain literal secrets. Responses are already `Cache-Control: no-store` (`local-access.js:75-77`) and behind the management token. The writer must never log config values; it logs only `{server, file, fields}`.

### D5. UX specification

Design principles:
1. The main screen shows everything that matters, so most sessions never leave it.
2. Every action is one key and appears in the hint bar for the focused pane.
3. Destructive actions confirm; reversible ones don't.
4. The UI never shows a token.

Visual identity: a single accent colour (teal) and status glyphs `●` connected, `◌` connecting (spinner), `✗` failed, `○` disabled, `⚿` needs sign-in. `--ascii` replaces the glyphs with `+ ~ x - !`. Colour obeys `NO_COLOR`.

#### Main screen (M1)

```
 mcp-hub ui  ·  127.0.0.1:37373  ·  v5.2.0  ·  ● ready                     3 servers  ●1 ✗1 ○1
┌ Servers ───────────────────────┐┌ broken ─────────────────────────────────────────────────────┐
│ ● everything    1 tool  4m12s  ││ ✗ failed to start                                stdio       │
│▶✗ broken        failed         ││                                                               │
│ ○ off           disabled*      ││ Error   MCP error -32000: Connection closed                  │
│                                ││ stderr  boom: missing API key                                 │
│                                ││         (exited before handshake)                             │
│                                ││ Source  ~/.config/mcphub/servers.json                         │
│                                ││ Started —                                                     │
│                                ││                                                               │
│                                ││  s start   l logs   r retry                                   │
├ Logs · all · info+ ────────────┴┴───────────────────────────────────────────────────────────────┤
│ 13:57:05 WARN  broken   boom: missing API key                                                   │
│ 13:57:05 ERROR broken   Failed to connect to "broken" MCP server: Connection closed             │
│ 13:57:05 INFO  hub      1/3 servers started successfully                                         │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
 j/k move  space enable/disable  s start/stop  enter details  / filter  L logs  ? help  q quit
 * disabled for this session only (until hub reload)
```

- The left pane is focusable and filterable. The right pane is a context summary of the selected server. The bottom pane is live logs, following the selected server when `f` (follow selection) is on, which is the default.
- At widths below 100 columns the detail pane collapses and `enter` opens it full-screen.

#### Server detail (M2), entered with `enter`; tabs `1`–`5`

```
 ← everything  ● connected  up 4m12s  stdio  echo 0.0.1                  ~/.config/mcphub/servers.json
 [1 Overview]  2 Tools (1)  3 Resources (0)  4 Prompts (0)  5 Logs
┌ Tools ─────────────────────────────┐┌ echo ───────────────────────────────────────────────────┐
│▶✓ echo    Echo text back           ││ Echo text back                                          │
│                                    ││                                                          │
│                                    ││ text   string   required                                 │
│                                    ││ times  number                                            │
│                                    ││                                                          │
│                                    ││ annotations: readOnlyHint ✓                              │
└────────────────────────────────────┘└──────────────────────────────────────────────────────────┘
 enter call  space enable/disable tool  / filter  y copy name  esc back  ? help
```

#### Tool call form and result (M2)

```
┌ Call everything › echo ─────────────────────────────────────────────────────────┐
│ text *   [hi________________________________]  string                            │
│ times    [2_______]                            number                            │
│ mode     ( ) fast  (•) safe                    enum                              │
│ options  {…}  press e to edit as JSON in $EDITOR                                 │
│                                                                                  │
│ timeout  60s                                          [ Run  ctrl+r ]           │
└──────────────────────────────────────────────────────────────────────────────────┘
 tab next field  shift+tab prev  ctrl+r run  ctrl+e edit all as JSON  esc cancel
```

- Fields are generated from `inputSchema`:
  - `string`, `number` and `integer` become text inputs with validation.
  - `boolean` is a toggle.
  - `enum` is a radio list.
  - Arrays of primitives are comma-separated inputs.
  - Objects, nested arrays and `oneOf` fall back to JSON in `$EDITOR`.
- `*` marks required fields. Validation errors appear inline.
- Tools annotated `destructiveHint: true` get a confirm.

```
┌ Result · everything › echo · 41 ms ──────────────────────────────── isError: false ┐
│ [text]  hihi                                                                       │
│ [image] image/png 12.4 KB   o open                                                 │
│ [resource] file:///tmp/x.txt  enter view                                           │
└────────────────────────────────────────────────────────────────────────────────────┘
 y copy text  J toggle raw JSON  r run again  esc back
```

#### Logs (M1 pane, M2 full screen with `L`)

```
 Logs · server: broken ▾ · level: info+ ▾ · following                         2,431 lines
 13:57:05.045 WARN  broken     boom: missing API key
 13:57:05.049 ERROR broken     Failed to connect to "broken" MCP server: Connection closed
 ...
 / search  S server filter  v level  F follow on/off  g/G top/bottom  y copy line  esc back
```

The ring buffer holds 5,000 lines client-side and renders only the visible window.

#### Add/edit server (M3)

`a` opens a short form: name, then type (stdio/http), then command+args or url, then env/headers as key=value rows, then target file. The target file is chosen from `GET /api/config`; read-only files are greyed out with their reason. `e` instead opens the single server's JSON in `$EDITOR`, roughly lazygit's model:

```
// ~/.config/mcphub/servers.json › "broken"   (save & close to apply, empty file to cancel)
{
  "command": "node",
  "args": ["server.js"],
  "env": { "API_KEY": "${env:MY_API_KEY}" }
}
```

On save the TUI does `PUT` with `base_sha256`. On `409 CONFIG_CONFLICT` it shows a diff of the change and offers "re-open on top of latest" or "discard". Validation errors reopen the editor with the message prepended as a comment.

#### Marketplace (M4), `M`

```
┌ Marketplace · 257 servers · / github ─────────┐┌ GitHub ───────────────────────── ★ 21k ┐
│▶GitHub              Official  dev-tools        ││ Official GitHub MCP server.            │
│ GitLab              community dev-tools        ││ Installs: [1 Remote (OAuth)] 2 Docker  │
│ Linear              Official  productivity     ││ Params: GITHUB_TOKEN (secret)          │
└────────────────────────────────────────────────┘└────────────────────────────────────────┘
 enter details  i install  o open repo  / search  c category  t tags  esc back
```

`i` takes the chosen installation's template, prompts for each parameter, shows the final JSON for confirmation, and adds the server (PUT). Secret parameters default to `${env:NAME}` references rather than literal values, and the TUI says so.

#### OAuth sign-in (M2)

```
┌ Sign in to linear ─────────────────────────────────────────────────────────────┐
│ This server needs you to sign in.                                              │
│                                                                                │
│ o  open in browser on this machine                                             │
│ y  copy sign-in URL       (https://mcp.linear.app/authorize?client_id=…)       │
│ p  paste redirect URL     (use when the browser is on another machine / SSH)   │
│                                                                                │
│ Waiting for the hub to receive the callback…  ◌                                │
└────────────────────────────────────────────────────────────────────────────────┘
```

The dialog closes automatically on the `servers_updated` that flips the server to `connected`. On a terminal without a display (SSH session, no `$DISPLAY` on Linux), `o` is hidden and `p` is the default.

#### Hub picker (M1)

```
┌ Choose a hub ──────────────────────────────────────────────────────────────────┐
│▶:37373  ● ready   v5.1.0  ~/                     servers.json             2 clients │
│ :40122  ● ready   v5.1.0  ~/code/acme           servers.json + .mcphub/…   1 client  │
│ :38001  ? no access (auth file missing)  ~/code/old                                   │
└─────────────────────────────────────────────────────────────────────────────────┘
 enter attach  r rescan  n start new hub (M4)  q quit
```

#### Keybindings

Global (shown in `?`):

| Key | Action | Notes |
|---|---|---|
| `?` | help overlay (all keys for the current view) | `esc`/`?` closes |
| `q` | quit UI (hub keeps running) | in a sub-view `q` = back |
| `ctrl+c` | quit immediately | |
| `esc` | back / close dialog / clear filter | |
| `tab` / `shift+tab` | next / previous pane | |
| `1`–`5` | detail tabs | |
| `j`/`k`, `↓`/`↑` | move | `g`/`G` top/bottom, `ctrl+d`/`ctrl+u` half page |
| `/` | filter current list (fuzzy) | `enter` keeps the filter, `esc` clears it |
| `L` | full-screen logs | |
| `M` | marketplace (M4) | |
| `H` | hub picker | |
| `R` | reload hub config (`/api/restart`) | confirm, since it drops session toggles and restarts all servers |
| `Q` | stop hub (M4) | confirm |
| `:` | command palette (M5) | lists every action by name |

Servers pane:

| Key | Action | Confirm? | Undo |
|---|---|---|---|
| `enter` | open details | | |
| `space` | enable/disable (M1 session; M3 persisted) | no | press again |
| `s` | start/stop (without disabling) | no | press again |
| `r` | restart server (stop + start) | no | — |
| `o` | sign in (when `⚿`) | | |
| `a` | add server (M3) | | `u` |
| `e` | edit in `$EDITOR` (M3) | shows a diff when the server is running | `u` |
| `d` | delete server (M3) | **yes**, names the server and file | `u` within the session |
| `u` | undo last config change made in this session (M3) | no | `ctrl+r` redo |
| `y` | copy server name | | |
| `f` | toggle "logs follow selection" | | |

Tools / Resources / Prompts tabs: `enter` call/read/get, `space` enable/disable item (M3), `y` copy name, `/` filter.

#### States

| Situation | What the user sees | Keys offered |
|---|---|---|
| Hub not running | Centered card: "No mcp-hub is running." Shows the exact command (`mcp-hub serve` or the full `--port/--config` form until M4) | M4: `s` start with defaults, `p` pick port/config; `q` |
| Auth file missing | "Hub on :37373 is running (pid 974) but its access file is missing. It may run as another user or with a different XDG_STATE_HOME." | `r` retry, `H` other hub |
| Auth file insecure or unreadable | The exact check that failed (owner, permissions, format), never the contents | `r` |
| 401 after token rotation | Silent: re-read the header once and retry. If that fails, the row above | |
| Hub starting (`HUB_STARTING` 503) | Header `◌ starting`, list skeleton | |
| Hub restarting | Header `◌ restarting`; list dimmed; actions show "wait for restart" | |
| Hub gone (EOF) | Banner "Lost connection to hub — reconnecting (3)…", then "Hub stopped" | `s` (M4), `H`, `q` |
| Server crashed or failed | Red `✗` row; detail shows error, stderr tail and last start time | `r` retry, `l` logs, `e` edit |
| OAuth required | `⚿ sign in` row; detail shows a "Press o to sign in" callout | `o` |
| Config invalid on reload | Yellow banner: "Config reload failed: <message>. Servers keep their last good config." (from `log` code `CONFIG_RELOAD_ERROR`) | `e` opens the file at the error line |
| Config file read-only | Edit actions greyed, with the reason ("reviewed workspace file", "no write permission") | |
| Empty config | "No servers yet. Press `a` to add one or `M` to browse the marketplace." | `a`, `M` |
| Tool call in flight | Spinner with elapsed time; `esc` detaches (the call continues in the hub), the result is queued | |

### D6. Beyond Neovim

Ranked by value ÷ effort:

1. **Defaults and `mcp-hub serve`.** Very high value, tiny effort (§D4 last row). This closes #106. Without it, nothing else is zero-config.
2. **`mcp-hub connect <client>`.** High value, medium effort. It writes or merges the stdio-bridge snippet into the client's config: `claude-desktop`, `claude-code` (`claude mcp add`), `cursor`, `vscode`, `codex`, `windsurf`. It shows a diff and asks before writing, and supports `--print`. Users currently hand-edit JSON from the README.
3. **Service install** (`mcp-hub service install|uninstall|status`). High value, medium effort: launchd on macOS and a systemd user unit on Linux. Windows starts as print-only instructions or a Task Scheduler entry. This matters because bridges never start a hub (§2.2).
4. **Scriptable CLI with `--json`** (`mcp-hub status`, `servers ls|start|stop|enable|disable`, `logs -f [--server]`, `tools call srv tool --args '{}'`). Medium value, low effort once `src/client` exists. It doubles as a test harness.
5. **README onboarding rewrite**: "Use without Neovim" first: install, `mcp-hub ui`, add a server, `mcp-hub connect claude-desktop`. Medium value, low effort; do it with each milestone.

### D7. Plan

The milestone sizes are rough solo-maintainer estimates.

#### M0 — pre-implementation spikes (≤ 1 day, throwaway)

1. A real Ink skeleton streaming 200 log lines per second while navigating. Measure render time and check flicker in Windows Terminal, macOS Terminal and kitty. Decides D3.
2. Coexistence: start a hub the way M4 would (`37373`, absolute default config, `--watch`), then open Neovim with default mcphub.nvim settings and confirm it attaches rather than spawning a second hub. Retires R3.
3. Check whether `StdioClientTransport` exposes `pid` and the exit code in `@modelcontextprotocol/sdk` 1.32 (for `stderr_tail`/`exitCode`).

#### M1 — attach, see, toggle, read logs (≈ 1 week)

**Scope**
- `mcp-hub ui [--port N] [--ascii]`.
- Hub discovery, auth and picker.
- Server list with live status over SSE.
- Detail summary with error and stderr tail.
- `space` enable/disable (session, labelled), `s` start/stop, `r` restart server, `R` reload hub (confirm).
- Logs pane with server filter and follow.
- `/` filter, `?` help, hint bar.
- Reconnect after hub restart or EOF.
- "No hub" empty state with the command to run.

**Hub changes**
- `src/MCPConnection.js`: stderr lines become `logger.log('warn', msg, {server}, 'SERVER_STDERR')`; tag transport and lifecycle lines with `data.server`; keep a per-connection stderr ring (50) and add `stderr_tail` to `getServerInfo`.
- `src/server.js`: `/api/health` adds `pid`, `startedAt`, `config_files` (absolute).
- `docs/API.md`: the new fields; document EOF = stopped.

**New files**
- `src/client/`: `auth.ts`, `discovery.ts`, `http.ts`, `sse.ts`, `store.ts`, `types.ts`.
- `src/tui/`: `app.tsx`, `views/servers.tsx`, `views/logs.tsx`, `views/help.tsx`, `views/picker.tsx`, `components/{List,Viewport,HintBar,Dialog}.tsx`, `keys.ts`.
- `src/utils/cli.js`: the `ui` subcommand with a dynamic import.
- `scripts/build.js`: second entry.

**Tooling**
- devDeps `ink`, `react`, `typescript`, `@types/react`, `ink-testing-library`.
- Update `flake.nix` `npmDepsHash`.
- `tsconfig.json` for `src/client` and `src/tui`; `npm run lint` runs `eslint` + `tsc --noEmit`.

**Tests**
- Unit: `tests/client/*.test.ts` for the SSE parser (chunk splits, multi-line data), the auth checks (owner, mode, regex, Windows skip), discovery (legacy path, dead pid, health fail), and reducer transitions for every event type.
- Golden: `tests/tui/*.test.tsx` at 100×30 with `NO_COLOR`, one snapshot per state in the D5 table that M1 covers.
- Integration: `tests/tui.integration.test.ts` starts the real hub (see the testing strategy).
- Hub: extend `MCPConnection.test.js` for `SERVER_STDERR` and `stderr_tail`.

**Done when** (every item checked by running it):
- [ ] `npm test` and `npm run lint` pass; `npm run build` produces `dist/cli.js` and `dist/tui.js`; `node dist/cli.js --stdio --help` does not load `dist/tui.js` (checked with `NODE_DEBUG=module` or a load-trace test).
- [ ] With `scratch/fixture.json` (healthy, failing, disabled) running on a random port, `node dist/cli.js ui --port $P` shows `● everything`, `✗ broken`, `○ off` within 1 s.
- [ ] Selecting `broken` shows `boom: missing API key` as its stderr tail.
- [ ] `space` on `off` turns it `●` within 2 s without restarting the TUI, and `curl …/api/servers` agrees; `space` again returns to `○`.
- [ ] Logs pane, filtered to `broken`, shows only broken's lines.
- [ ] `curl -X POST …/api/restart`: the TUI shows `restarting`, then a fresh list, with no manual action.
- [ ] Kill the hub and restart it on the same port: the TUI reconnects with the new token (header file re-read) within 5 s.
- [ ] With two hubs running, `mcp-hub ui` shows the picker.
- [ ] `?` lists every key that the hint bar shows.
- [ ] `grep -r "Bearer" ~/.local/state/mcp-hub/logs` finds nothing new, and the TUI writes no files except `ui.json`.
- [ ] Windows CI job runs the unit and golden tests.

#### M2 — capabilities, logs, OAuth (≈ 1–1.5 weeks)

**Scope:** detail tabs; tools/resources/prompts browser; schema-driven call form and result view; resource read; prompt get; full-screen logs with search and level; OAuth dialog.

**API:** `GET /api/logs`; `{open_browser:false}` on authorize; `pid`, `lastError`, `stoppedBy` in server info.

**Tests:** form generation from a fixture JSON-schema corpus (all primitive types, enum, required, nested → JSON fallback); call round-trip against the echo server in integration; OAuth against a local fake authorization server (the existing `oauth-*` tests have fixtures to reuse).

**Done when:**
- [ ] Calling `echo` with `{text:"hi",times:2}` from the form shows `hihi`.
- [ ] A tool with an object parameter opens `$EDITOR` (set to a script in tests).
- [ ] The OAuth fixture server goes `⚿` → `●` via the `p` paste path.

#### M3 — config editing, one source of truth (≈ 1.5 weeks)

**Scope:** `src/utils/config-writer.js`; `GET /api/config`, `GET|PUT|PATCH|DELETE /api/servers/config`; `persist` on start/stop; TUI add, edit (`$EDITOR`), delete, tool filters and undo. Session-scoped toggles become persisted by default for writable files.

**Tests:**
- Writer property tests: round-trip preserves unknown keys and the `servers` key; conflict detection; pinned file refused; atomic write survives a crash mid-write (simulated by tmp present).
- Hub applies the change without `--watch`.
- With `--watch`, no double apply.

**Done when:**
- [ ] Adding a server in the TUI writes the file, and the server connects without `--watch`.
- [ ] mcphub.nvim, opened on the same file, shows the change.
- [ ] Editing the file in Neovim while the TUI's `$EDITOR` is open gives a conflict prompt.

**mcphub.nvim:** an optional follow-up PR switches `update_server_config` to the API when `hub.version >= 5.2`, keeping file writes as a fallback for older hubs.

#### M4 — lifecycle and marketplace (≈ 1 week)

**Scope:** defaults plus `mcp-hub serve`; TUI spawns a detached hub; `POST /api/shutdown`; `argv` in the workspace entry; marketplace browse and install.

**Done when:**
- [ ] On a clean `$HOME`, `mcp-hub ui` → `s` creates `~/.config/mcphub/servers.json`, starts a hub, and shows the empty state.
- [ ] Quitting leaves the hub running.
- [ ] Installing "filesystem" from the marketplace connects it.

#### M5 — beyond the TUI and packaging (≈ 1–2 weeks)

**Scope:** `mcp-hub connect <client>`, scriptable `--json` CLI, `mcp-hub service`, command palette, README "without Neovim" quick start, Homebrew formula (wraps npm; optional).

#### Risks

| Risk | Likelihood | Retire it by |
|---|---|---|
| R1 Ink performance or flicker on some terminals | low–med | M0 spike #1; fallback is Go + Bubble Tea v2 |
| R2 `ink-testing-library` 4.0.0 (2024) falls behind Ink 8 | med | It already works with Ink 8 (spike). Fallback: a 50-line in-repo renderer with a fake `stdout` |
| R3 TUI-spawned and nvim-spawned hubs duplicate or fight over port 37373 | med | M0 spike #2; pass identical absolute config paths; the picker shows both if it happens |
| R4 Concurrent config writes (TUI, nvim, user's editor) | med | `base_sha256` concurrency on every write; M3 tests |
| R5 JSON5 comments lost on write | high for JSON5 users | `.bak` + one-time warning (Q3) |
| R6 Hub spawned without nvim's `MCP_HUB_ENV` behaves differently | med | Document; M4 option `--env-file`; a server-detail hint when `${…}` resolution fails |
| R7 Bundle size or start-up regressions for `--stdio` users | low | Separate `dist/tui.js`; CI check that `--stdio` does not import it |
| R8 Windows key handling (`esc` latency, `ctrl` combos) | med | Windows in the golden-test CI matrix; avoid `alt` bindings |
| R9 TS in a JS repo adds friction | low | TS only in new dirs; esbuild transpiles; `tsc --noEmit` only |
| R10 Nix job breaks on lockfile change | certain | Update `npmDepsHash` in the same commit (`nix shell nixpkgs#prefetch-npm-deps -c prefetch-npm-deps package-lock.json`) |

#### Testing strategy

- **Client and state layer** (vitest, pure). The SSE parser is fed byte-chunked fixtures recorded from a real hub (§2.4). The store is a reducer `(state, event) → state`, tested for every `hub_state` and `subscription_event` type plus EOF and 401. The auth reader is tested against temp files with wrong owner or mode (POSIX only), oversized content and bad formats. The tests assert that error messages never contain the token.
- **Rendered-frame goldens.** `ink-testing-library` renders at a fixed 100×30, `NO_COLOR=1`, deterministic clock and spinner frame. `expect(lastFrame()).toMatchFileSnapshot('__frames__/<state>.txt')`. Each state row of the D5 table gets a frame, and key sequences are driven through `stdin.write`. Goldens are reviewed as text in PRs.
- **Integration against a real hub.** A test helper:
  1. picks a free port (`net.createServer().listen(0)`, because the hub rejects port 0, `cli.js:101`);
  2. sets `XDG_STATE_HOME`/`XDG_DATA_HOME` to temp dirs;
  3. writes the fixture config (healthy echo server, failing server, disabled server);
  4. spawns `node src/utils/cli.js --port P --config F --watch` and waits for the header file plus `/api/health` `ready`.

  Tests drive `src/client` directly (start/stop/restart/hard-restart/token rotation). One end-to-end test renders the TUI against the hub and asserts frames after key presses. This reuses the pattern of CI's existing "Loopback auth, origin, and shutdown smoke test" job.
- **Manual checklist per milestone.** The "done when" lists above are run by hand on macOS and Linux, and on Windows where possible. The commands used and output seen are recorded in the PR.

---

## 4. Open questions for you

1. **Q1. Bare `mcp-hub` with no arguments** in an interactive terminal: launch the TUI (lazygit-style, one command) or keep erroring and require `mcp-hub ui`? I lean towards launching the TUI. It is additive, because that invocation fails today.
2. **Q2. Shared defaults with Neovim.** Should a TUI-spawned hub use the same port and config (`37373`, `~/.config/mcphub/servers.json`) so that Neovim and the TUI share one hub? I recommend yes.
3. **Q3. JSON5 and commented config files.** Rewrite them on edit (as mcphub.nvim does today) with a `.bak` and a warning, or refuse to edit them from the TUI?
4. **Q4. M1 enable/disable.** Is session-scoped (clearly labelled) acceptable for M1, with persistence arriving in M3? The alternative is pulling the config writer into M1, which roughly doubles M1.
5. **Q5. TypeScript.** Are you happy with TypeScript limited to the new `src/client` and `src/tui` dirs, or should the new code be JS with JSDoc like the rest of the hub?
6. **Q6. mcphub.nvim adoption.** Do you want the plugin to move to the config API (M3 follow-up)? If yes, the API must round-trip plugin-only keys (`nativeMCPServers`, `autoApprove`, `custom_instructions`), which the proposed writer already preserves.
7. **Q7. Branch naming for Phase 2.** This design is on `claude/project-thread-fu7f19`. Tell me if you want implementation on a neutral branch name such as `tui-m1` instead.
