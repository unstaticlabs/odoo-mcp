/**
 * Hosts that the hosted ChatGPT and Claude connectors use for their client ID
 * and their redirect URI, as documented by their providers on 2026-12-24:
 * https://developers.openai.com/apps-sdk/build/auth and
 * https://claude.com/docs/connectors/building/authentication
 */
export const DEFAULT_OAUTH_CLIENT_HOSTS = ["chatgpt.com", "claude.ai"] as const;

// RFC 8252 section 7.3, plus `localhost`, which Claude Code uses.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function shownLocation(url: URL): string {
  return url.protocol === "https:" ? url.hostname : `${url.protocol}//${url.hostname}`;
}

export function isLoopbackRedirect(redirectUri: string): boolean {
  const url = parseUrl(redirectUri);
  return url?.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/** An authorization code can go only to a listed HTTPS host or to this computer. */
export function isAllowedRedirect(redirectUri: string, allowedHosts: readonly string[]): boolean {
  if (isLoopbackRedirect(redirectUri)) return true;
  const url = parseUrl(redirectUri);
  return url?.protocol === "https:" && allowedHosts.includes(url.hostname);
}

/**
 * The first client location that the operator did not allow, or null. A
 * client ID that is not a URL has no host, so its redirect URI decides.
 */
export function refusedClientLocation(
  parameters: URLSearchParams,
  allowedHosts: readonly string[]
): string | null {
  for (const clientId of parameters.getAll("client_id")) {
    const url = parseUrl(clientId);
    if (url && (url.protocol !== "https:" || !allowedHosts.includes(url.hostname))) {
      return shownLocation(url);
    }
  }
  for (const redirectUri of parameters.getAll("redirect_uri")) {
    const url = parseUrl(redirectUri);
    // The authorization server reports a value that is not a URL.
    if (url && !isAllowedRedirect(redirectUri, allowedHosts)) return shownLocation(url);
  }
  return null;
}

/**
 * The authorization server endpoints that hosted clients and our own pages
 * use. The library serves more, for example account creation and client
 * management. This server calls those in-process only.
 */
const PUBLIC_AUTH_PATHS = new Set([
  "/api/auth/error",
  "/api/auth/jwks",
  "/api/auth/oauth2/authorize",
  "/api/auth/oauth2/consent",
  "/api/auth/oauth2/continue",
  "/api/auth/oauth2/end-session",
  "/api/auth/oauth2/introspect",
  "/api/auth/oauth2/register",
  "/api/auth/oauth2/revoke",
  "/api/auth/oauth2/token",
  "/api/auth/oauth2/userinfo"
]);

/** Pass the path of the exact request that the authorization server gets. */
export function isPublicAuthPath(pathname: string): boolean {
  return PUBLIC_AUTH_PATHS.has(pathname)
    || pathname.startsWith("/.well-known/")
    || pathname.startsWith("/api/auth/.well-known/");
}
