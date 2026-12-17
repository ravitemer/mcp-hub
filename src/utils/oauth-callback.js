import http from "node:http";

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  "Content-Type": "text/plain; charset=utf-8",
};

export function oauthMessage(result) {
  if (result === "ok") return "Authorization successful.";
  if (result === "expired") return "Authorization expired. Try again from MCPHub.";
  if (result === "cancelled") return "Authorization cancelled. Try again from MCPHub.";
  return "Authorization failed. Start authorization again from MCPHub.";
}

// Parse the original query for both flows so repeated fields cannot be collapsed.
export function callbackParams(url) {
  const params = Object.create(null);
  for (const [key, value] of url.searchParams) {
    if (Object.hasOwn(params, key)) return null;
    params[key] = value;
  }
  return params;
}

export function findConnectionByState(hub, state) {
  if (typeof state !== "string" || state.length === 0 || !hub?.connections) return null;
  for (const connection of hub.connections.values()) {
    if (connection?.authProvider?.matchesState?.(state)) {
      return connection;
    }
  }
  return null;
}

export async function finishAuthorization(hub, params, manualUrl) {
  if (!params) return "invalid";
  const { code, server_name, state, error } = params;
  const valid = value => typeof value === "string" && value.length > 0;
  if (!valid(state)) return "invalid";
  if (error === undefined ? !valid(code) : (!valid(error) || code !== undefined)) return "invalid";
  // When server_name is supplied, bind strictly to that server; when omitted (e.g. fixed redirectUri
  // allowlists without query params), locate the single connection holding this pending state.
  const connection = valid(server_name)
    ? hub?.getConnection?.(server_name)
    : findConnectionByState(hub, state);
  const provider = connection?.authProvider;
  if (!provider) return "invalid";
  if (manualUrl) {
    const expected = new URL(provider.redirectUrl);
    if (manualUrl.origin !== expected.origin || manualUrl.pathname !== expected.pathname ||
        manualUrl.username || manualUrl.password || manualUrl.hash) return "invalid";
  }
  const status = provider.consumeState(state);
  if (status !== "valid" && status !== "expired") return "invalid";
  // A consumed request must never remain available for a second attempt.
  connection.authorizationUrl = null;
  if (status === "valid" && !error) {
    try {
      await connection.handleAuthCallback(code);
      return "ok";
    } catch {
      // Let the editor offer a new request after a failed exchange too.
    }
  }
  if (connection.authProvider === provider) {
    try {
      await connection.reconnect();
    } catch {
      // Connection failed to re-establish fresh auth challenge; still report outcome
    }
  }
  if (status === "expired") return "expired";
  return error === "access_denied" ? "cancelled" : "failed";
}

/**
 * Start a short-lived loopback-only HTTP listener for a server with a custom
 * localhost/127.0.0.1 OAuth redirectUri on a different port than the hub.
 */
export async function startCustomCallbackListener({
  redirectUrl,
  serverName,
  onCallback,
  timeoutMs = 10 * 60 * 1000,
}) {
  const expected = new URL(redirectUrl);
  if (expected.protocol !== "http:" || (expected.hostname !== "127.0.0.1" && expected.hostname !== "localhost")) {
    throw new Error("Custom OAuth callback listener only supports http://127.0.0.1 or http://localhost");
  }
  const port = Number(expected.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Custom OAuth redirectUri must specify a valid port");
  }
  const authorities = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);

  let closed = false;
  let timer = null;
  let server = null;

  const close = () => new Promise((resolve) => {
    if (closed) return resolve();
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!server) return resolve();
    const s = server;
    server = null;
    s.close(() => resolve());
    s.closeIdleConnections?.();
  });

  server = http.createServer(async (req, res) => {
    const { host, origin } = req.headers;
    if (!authorities.has(host) || (origin !== undefined && origin !== `http://${host}`)) {
      res.writeHead(403, SECURITY_HEADERS);
      res.end("Forbidden");
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, SECURITY_HEADERS);
      res.end("Method Not Allowed");
      return;
    }
    let requestUrl;
    try {
      requestUrl = new URL(req.url || "/", `http://${host}`);
    } catch {
      res.writeHead(400, SECURITY_HEADERS);
      res.end("Bad Request");
      return;
    }
    if (requestUrl.pathname !== expected.pathname) {
      res.writeHead(404, SECURITY_HEADERS);
      res.end("Not Found");
      return;
    }
    // Attach server_name if the fixed redirectUri didn't carry one
    if (!requestUrl.searchParams.has("server_name") && serverName) {
      requestUrl.searchParams.set("server_name", serverName);
    }
    let result = "failed";
    try {
      result = await onCallback(requestUrl);
    } catch {
      result = "failed";
    }
    res.writeHead(result === "ok" ? 200 : 400, SECURITY_HEADERS);
    res.end(oauthMessage(result) + (result === "ok" ? " You may close this window." : ""));
    if (result !== "invalid") {
      void close();
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      resolve();
    });
  });

  timer = setTimeout(() => {
    void close();
  }, timeoutMs);
  timer.unref?.();

  return { port, close };
}
