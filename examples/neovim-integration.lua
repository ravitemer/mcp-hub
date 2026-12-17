-- Minimal zero-dependency Neovim (>= 0.10) integration example for MCP Hub 5.1.0+
-- Uses built-in vim.system + curl with the rotating <port>.header bearer file (no plenary.nvim required).
-- For the full plugin (UI, workspace review, CodeCompanion/Avante/CopilotChat), use ravitemer/mcphub.nvim.

local M = {}

local function editor_header_path(port)
    local state_home = vim.env.XDG_STATE_HOME
    if not state_home or state_home == "" then
        state_home = vim.fs.joinpath(vim.fn.expand("~"), ".local", "state")
    end
    return vim.fs.joinpath(state_home, "mcp-hub", "auth", tostring(port) .. ".header")
end

--- Send an authenticated JSON request to the local mcp-hub management API.
---@param port number
---@param method string
---@param path string
---@param body? table
---@return table|nil, string|nil
function M.api_request(port, method, path, body)
    local header_file = editor_header_path(port)
    if vim.fn.filereadable(header_file) ~= 1 then
        return nil, "Auth header not found (is mcp-hub running on port " .. tostring(port) .. "?)"
    end

    local args = {
        "curl",
        "-sS",
        "-X",
        method,
        "--header",
        "@" .. header_file,
        "-H",
        "Content-Type: application/json",
    }
    local stdin
    if body ~= nil then
        stdin = vim.json.encode(body)
        vim.list_extend(args, { "--data-binary", "@-" })
    end
    table.insert(args, string.format("http://127.0.0.1:%d/api/%s", port, path))

    local res = vim.system(args, { text = true, stdin = stdin, timeout = 10000 }):wait()
    if res.code ~= 0 then
        return nil, (res.stderr ~= "" and res.stderr or ("curl exited with code " .. tostring(res.code)))
    end

    local ok, decoded = pcall(vim.json.decode, res.stdout)
    if not ok then
        return nil, "Invalid JSON response"
    end
    return decoded, nil
end

--- Quick health check example: :lua print(vim.inspect(require("neovim-integration").health(37373)))
function M.health(port)
    return M.api_request(port or 37373, "GET", "health")
end

--- Example tool invocation: call_tool(37373, "github", "get_me", {})
function M.call_tool(port, server_name, tool, arguments)
    return M.api_request(port or 37373, "POST", "servers/tools", {
        server_name = server_name,
        tool = tool,
        arguments = arguments or {},
    })
end

return M
