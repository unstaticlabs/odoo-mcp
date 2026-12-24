import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOAuthService, oauthClientLabel } from "../../src/auth/oauth.js";
import { createHttpApp } from "../../src/http.js";
import { loadRuntimeConfig } from "../../src/runtime/config.js";
import { createRuntimeServices } from "../../src/runtime/server.js";

const ORIGIN = "http://127.0.0.1:3000";
const closeCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const close of closeCallbacks.splice(0).reverse()) await close();
});

function configuration(extra: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "odoo-mcp-client-policy-"));
  closeCallbacks.push(() => rmSync(directory, { recursive: true, force: true }));
  return loadRuntimeConfig({
    ODOO_PUBLIC_ORIGIN: "https://odoo.example",
    ODOO_DATABASE: "usl",
    MCP_PUBLIC_ORIGIN: ORIGIN,
    MCP_ALLOWED_HOSTS: "127.0.0.1",
    MCP_OAUTH_ENABLED: "true",
    MCP_OAUTH_DATABASE: join(directory, "oauth.sqlite"),
    BETTER_AUTH_SECRET: "a-development-secret-that-is-long-enough-for-tests",
    MCP_CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    ...extra
  });
}

/** An OAuth service with one connected Agent and its browser session. */
async function signedInService(extra: Record<string, string> = {}) {
  const config = configuration(extra);
  const services = createRuntimeServices(config);
  const service = createOAuthService(config, services, {
    fetchClientMetadataResource: async (input) => Response.json({
      client_id: String(input),
      client_name: "Hosted connector",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"]
    })
  })!;
  closeCallbacks.push(async () => {
    await services.accessCache.close();
    service.close();
    await services.observability.close();
  });
  await service.ready;
  const enrollmentId = "client-policy-enrollment";
  service.vault.upsert({
    enrollmentId, targetId: "default", publicOrigin: "https://odoo.example", database: "usl",
    apiKey: "synthetic-key", odooUserId: 1, displayName: "Accounting <Agent>"
  });
  const email = service.vault.internalEmail(enrollmentId);
  const signup = await service.authFetch(new Request(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Agent", email, password: "Synthetic-only-password-123!" })
  }));
  expect(signup.status).toBe(200);
  service.vault.attachUser(enrollmentId, service.vault.userIdForEmail(email)!);
  const cookie = signup.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");

  const addClient = (clientId: string, name: string, redirectUri: string) => service.vault.database.prepare(`INSERT INTO oauthClient
    (id, clientId, name, tokenEndpointAuthMethod, redirectUris, grantTypes)
    VALUES (?, ?, ?, 'none', ?, '["authorization_code","refresh_token"]')`)
    .run(clientId, clientId, name, JSON.stringify([redirectUri]));
  const parameters = (clientId: string, redirectUri: string) => new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: "odoo", state: "client-state",
    code_challenge: createHash("sha256").update("client-verifier").digest("base64url"), code_challenge_method: "S256"
  });
  const authorize = (clientId: string, redirectUri: string) => service.authFetch(new Request(
    `${ORIGIN}/api/auth/oauth2/authorize?${parameters(clientId, redirectUri)}`, { headers: { Cookie: cookie } }
  ));
  const consentPage = (location: string, sentCookie = cookie) => service.consentFetch(new Request(
    new URL(location, ORIGIN), { headers: { Cookie: sentCookie } }
  ));
  const decide = (location: string, accept: boolean) => service.authFetch(new Request(`${ORIGIN}/api/auth/oauth2/consent`, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ accept, oauth_query: new URL(location, ORIGIN).search.slice(1) })
  }));
  return { service, cookie, addClient, parameters, authorize, consentPage, decide };
}

describe("OAuth consent page", () => {
  it("names the client, the destination, and the Agent as text", async () => {
    const flow = await signedInService();
    flow.addClient("hosted", "<img src=x> Client\u202e", "https://claude.ai/api/mcp/auth_callback");
    const authorization = await flow.authorize("hosted", "https://claude.ai/api/mcp/auth_callback");
    const location = authorization.headers.get("Location")!;
    expect(new URL(location, ORIGIN).pathname).toBe("/oauth/consent");

    const response = await flow.consentPage(location);
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain("<dd>&#60;img src=x&#62; Client</dd>");
    expect(body).toContain("<dt>Access goes to</dt><dd>claude.ai</dd>");
    expect(body).toContain("<dt>Odoo Agent</dt><dd>Accounting &#60;Agent&#62;</dd>");
    expect(body).toContain("<dd>odoo.example</dd>");
    expect(body).toContain('id="deny"');
    expect(body).toContain("data.url || data.redirect_uri || data.redirectUri");
    expect(body).toContain("new URL(candidate, location.origin)");
    expect(body).not.toContain("location.assign(data.redirect_uri)");
  });

  it("tells the client about a denial and issues no code", async () => {
    const flow = await signedInService();
    flow.addClient("hosted", "Client", "https://claude.ai/api/mcp/auth_callback");
    const location = (await flow.authorize("hosted", "https://claude.ai/api/mcp/auth_callback")).headers.get("Location")!;

    const response = await flow.decide(location, false);
    const destination = new URL((await response.json() as { url: string }).url);
    expect(destination.hostname).toBe("claude.ai");
    expect(destination.searchParams.get("error")).toBe("access_denied");
    expect(destination.searchParams.has("code")).toBe(false);
  });

  it("offers no decision for an unsigned request or without a connected Agent", async () => {
    const flow = await signedInService();
    flow.addClient("hosted", "Client", "https://claude.ai/api/mcp/auth_callback");
    const location = (await flow.authorize("hosted", "https://claude.ai/api/mcp/auth_callback")).headers.get("Location")!;

    for (const [target, cookie, status] of [
      ["/oauth/consent", flow.cookie, 400],
      [location.replace("claude.ai", "chatgpt.com"), flow.cookie, 400],
      [location, "", 401]
    ] as const) {
      const response = await flow.consentPage(target, cookie);
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain('id="allow"');
    }
  });

  it("removes characters that hide or reorder a client name", () => {
    expect(oauthClientLabel(null, "Cla\u200bude\u202e")).toBe("Claude");
  });
});

describe("OAuth client hosts", () => {
  it("connects a hosted client that publishes its metadata on an allowed host", async () => {
    const flow = await signedInService();
    const response = await flow.authorize(
      "https://claude.ai/oauth/mcp-oauth-client-metadata", "https://claude.ai/api/mcp/auth_callback"
    );
    const location = response.headers.get("Location")!;
    expect(new URL(location, ORIGIN).pathname).toBe("/oauth/consent");
    expect(await (await flow.consentPage(location)).text()).toContain("<dt>Client host</dt><dd>claude.ai</dd>");
    const accepted = await (await flow.decide(location, true)).json() as { url: string };
    expect(new URL(accepted.url).searchParams.get("code")).toBeTruthy();
  });

  it("warns that a loopback client runs on this computer", async () => {
    const flow = await signedInService();
    flow.addClient("native", "Local client", "http://127.0.0.1/callback");
    const location = (await flow.authorize("native", "http://127.0.0.1:43123/callback")).headers.get("Location")!;
    expect(await (await flow.consentPage(location)).text()).toContain("127.0.0.1 (an application on this computer)");
  });

  it.each([
    ["redirect host", "other", "https://other.example/callback", "other.example"],
    ["client ID host", "https://other.example/client.json", "https://claude.ai/api/mcp/auth_callback", "other.example"],
    ["subdomain", "other", "https://x.claude.ai/callback", "x.claude.ai"],
    ["private scheme", "other", "otherapp://callback", "otherapp://callback"]
  ])("refuses an unlisted %s with the setting name", async (_label, clientId, redirectUri, shown) => {
    const flow = await signedInService();
    flow.addClient(clientId, "Claude", redirectUri);
    const form = flow.service.authFetch(new Request(`${ORIGIN}/api/auth/oauth2/authorize`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: flow.cookie, "Content-Type": "application/x-www-form-urlencoded" },
      body: flow.parameters(clientId, redirectUri)
    }));
    for (const response of [await flow.authorize(clientId, redirectUri), await form]) {
      expect(response.status).toBe(403);
      const body = await response.text();
      expect(body).toContain(`<strong>${shown}</strong>`);
      expect(body).toContain("MCP_OAUTH_ALLOWED_CLIENT_HOSTS");
    }
  });

  it("reads the allowed hosts from the configuration", async () => {
    expect(configuration().oauth!.allowedClientHosts).toEqual(["chatgpt.com", "claude.ai"]);
    expect(configuration({ MCP_OAUTH_ALLOWED_CLIENT_HOSTS: " Other.example,claude.ai " }).oauth!.allowedClientHosts)
      .toEqual(["other.example", "claude.ai"]);
    for (const invalid of ["https://claude.ai", "claude.ai/path", "claude.ai:8443"]) {
      expect(() => configuration({ MCP_OAUTH_ALLOWED_CLIENT_HOSTS: invalid })).toThrow("hostnames only");
    }
    const flow = await signedInService({ MCP_OAUTH_ALLOWED_CLIENT_HOSTS: "other.example" });
    flow.addClient("other", "Other", "https://other.example/callback");
    expect((await flow.authorize("other", "https://other.example/callback")).status).toBe(302);
  });
});

describe("public authorization server endpoints", () => {
  it("serves only the endpoints that clients need, for every spelling of a path", async () => {
    const config = configuration();
    const app = createHttpApp(config, createRuntimeServices(config));
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    closeCallbacks.push(async () => {
      await (app.locals.closeRuntime as () => Promise<void>)();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    // `fetch` normalizes a path before it sends it, so use a raw request.
    const status = (method: string, path: string) => new Promise<number>((resolve, reject) => {
      const outgoing = httpRequest({
        host: "127.0.0.1", port: (server.address() as AddressInfo).port, method, path,
        headers: { "Content-Type": "application/json" }
      }, (response) => { response.resume(); resolve(response.statusCode!); });
      outgoing.on("error", reject);
      outgoing.end(method === "POST"
        ? JSON.stringify({ name: "x", email: "x@example.com", password: "Synthetic-only-password-123!" })
        : undefined);
    });
    for (const path of [
      "/api/auth/sign-up/email", "/api/auth/./sign-up/email", "/api/auth/%2e/sign-up/email",
      "/api/auth/sign-up/email/", "/api/auth/x/../sign-up/email", "/api/auth//sign-up/email",
      "/api/auth/sign-in/email", "/api/auth/oauth2/create-client", "/api/auth/update-user"
    ]) expect(await status("POST", path), path).toBe(404);
    expect(await status("GET", "/.well-known/oauth-protected-resource")).toBe(200);
    expect(await status("GET", "/.well-known/oauth-authorization-server/api/auth")).toBe(200);
    expect(await status("GET", "/api/auth/jwks")).toBe(200);
    expect(await status("POST", "/api/auth/oauth2/token")).not.toBe(404);
  });

  it("refuses client creation from a login session", async () => {
    const flow = await signedInService();
    const response = await flow.service.authFetch(new Request(`${ORIGIN}/api/auth/oauth2/create-client`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: flow.cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://claude.ai/callback"] })
    }));
    expect(response.status).toBe(401);
  });
});
