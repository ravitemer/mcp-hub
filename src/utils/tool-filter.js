/**
 * Server-side capability filtering helpers for `enabled_tools` (allowlist)
 * and `disabled_tools` (denylist), supporting exact names and `*`/`?` globs.
 *
 * Precedence:
 * 1. If `enabled_tools` is configured (array), a tool must match at least one pattern.
 * 2. If `disabled_tools` is configured (array), matching tools are always denied
 *    (denylist overrides allowlist).
 */

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compilePattern(pattern) {
  // Collapse consecutive wildcards to avoid quadratic backtracking on crafted patterns.
  const collapsed = pattern.replace(/\*+/g, "*");
  const regexBody = collapsed
    .split(/(\*|\?)/)
    .map((part) => {
      if (part === "*") return ".*";
      if (part === "?") return ".";
      return escapeRegex(part);
    })
    .join("");
  return new RegExp(`^${regexBody}$`);
}

export function matchesToolPattern(name, pattern) {
  if (typeof name !== "string" || typeof pattern !== "string" || pattern.length === 0) {
    return false;
  }
  if (!pattern.includes("*") && !pattern.includes("?")) {
    return name === pattern;
  }
  return compilePattern(pattern).test(name);
}

export function matchesAnyPattern(name, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) {
    return false;
  }
  return patterns.some((pattern) => matchesToolPattern(name, pattern));
}

export function isToolAllowed(toolName, serverConfig) {
  if (typeof toolName !== "string" || toolName.length === 0) {
    return false;
  }
  if (!serverConfig || typeof serverConfig !== "object") {
    return true;
  }
  if (Array.isArray(serverConfig.enabled_tools)) {
    if (!matchesAnyPattern(toolName, serverConfig.enabled_tools)) {
      return false;
    }
  }
  if (Array.isArray(serverConfig.disabled_tools)) {
    if (matchesAnyPattern(toolName, serverConfig.disabled_tools)) {
      return false;
    }
  }
  return true;
}

export function filterTools(tools, serverConfig) {
  if (!Array.isArray(tools)) return [];
  return tools.filter((tool) => isToolAllowed(tool?.name, serverConfig));
}
