// Parse the original query for both flows so repeated fields cannot be collapsed.
export function callbackParams(url) {
  const params = Object.create(null);
  for (const [key, value] of url.searchParams) {
    if (Object.hasOwn(params, key)) return null;
    params[key] = value;
  }
  return params;
}

export async function finishAuthorization(hub, params, manualUrl) {
  if (!params) return "invalid";
  const { code, server_name, state, error } = params;
  const valid = value => typeof value === "string" && value.length > 0;
  if (!valid(server_name) || !valid(state)) return "invalid";
  if (error === undefined ? !valid(code) : (!valid(error) || code !== undefined)) return "invalid";
  const connection = hub?.getConnection(server_name);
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
