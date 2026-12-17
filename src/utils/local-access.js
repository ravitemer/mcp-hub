import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, lstatSync, writeFileSync, renameSync, unlinkSync, readFileSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { homedir } from "node:os";

function directory() {
  const base = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  if (!isAbsolute(base)) throw new Error("Absolute state directory required");
  return join(base, "mcp-hub", "auth");
}

export function clientHeaderPath(port) {
  return join(directory(), port + ".mcp.header");
}

export function readBearer(file) {
  if (!isAbsolute(file)) throw new Error("Use an absolute header path");
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 4096 || (process.getuid &&
      (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error("Expected a private, user-owned header file");
  }
  const match = /^Authorization: (Bearer [a-zA-Z0-9._~+/-]+=*)\r?\n?$/.exec(readFileSync(file, "utf8"));
  if (!match) throw new Error("Invalid bearer header");
  return match[1];
}

function publishHeader(target, value) {
  const tmp = target + "." + randomBytes(12).toString("hex");
  writeFileSync(tmp, "Authorization: " + value + "\n", { flag: "wx", mode: 0o600 });
  try { renameSync(tmp, target); } catch (error) {
    try { unlinkSync(tmp); } catch { /* already removed */ }
    throw error;
  }
}

function newToken() {
  return Buffer.from("Bearer " + randomBytes(32).toString("hex"));
}

// Separate the MCP transport from the editor's management API. Both files
// belong to this listener and are replaced on each new process start.
export function localAccess(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("A valid local port is required");
  }
  const management = newToken();
  const client = newToken();
  const authorities = new Set(["localhost:" + port, "127.0.0.1:" + port]);
  let files = [];
  function revoke() {
    for (const file of files) {
      try { unlinkSync(file); } catch { /* already removed */ }
    }
    files = [];
  }
  return {
    publish() {
      const dir = directory();
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || (process.getuid &&
          (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
        throw new Error("Local authentication requires a private, user-owned directory");
      }
      const mcp = clientHeaderPath(port);
      const editor = join(dir, port + ".header");
      publishHeader(mcp, client);
      files = [mcp];
      try { publishHeader(editor, management); } catch (error) { revoke(); throw error; }
      files.push(editor);
    },
    revoke,
    check(req, res, next) {
      res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" });
      const { host, origin, authorization } = req.headers;
      if (!authorities.has(host) || (origin !== undefined && origin !== "http://" + host)) {
        return res.sendStatus(403);
      }
      if (req.method === "GET" && req.path === "/api/oauth/callback") return next();
      const isMcp =
        (req.path === "/mcp" && (req.method === "GET" || req.method === "POST" || req.method === "DELETE")) ||
        (req.method === "POST" && req.path === "/messages");
      if (!isMcp && !req.path.startsWith("/api/")) return res.sendStatus(401);
      const expected = isMcp ? client : management;
      const supplied = Buffer.from(authorization || "");
      if (files.length !== 2 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return res.set("WWW-Authenticate", "Bearer").sendStatus(401);
      }
      return next();
    },
  };
}
