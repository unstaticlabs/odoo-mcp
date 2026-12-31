# Authentication and credential operations

The MCP supports direct request credentials, environment credentials for stdio, and OAuth enrollment for hosted clients. All three require an active governed Odoo Agent and resolve to the same `OdooPrincipal` and capability registry. Human API keys are rejected.

Odoo remains authoritative for identity, ACLs, record rules, field access, company scope, public methods, workflow state, and irreversible-action policy. The MCP never treats tool visibility or model output as permission.

## Configured targets

Every submitted public origin/database must match an operator-configured target. The target maps the public canonical origin used in record links to a private origin used for VPS-local traffic.

Single target:

```dotenv
ODOO_PUBLIC_ORIGIN=https://odoo.example.com
ODOO_INTERNAL_ORIGIN=http://odoo:8069
ODOO_DATABASE=production
```

Multiple targets:

```dotenv
ODOO_TARGETS_JSON=[{"id":"primary","publicOrigin":"https://odoo.example.com","internalOrigin":"http://odoo:8069","databases":["production"]}]
```

Public origins must be HTTPS. Loopback HTTP can be enabled only for development with `MCP_ALLOW_LOCAL_HTTP_ODOO=true`. Internal origins may use HTTP on the trusted Compose network. Credentials, paths, queries, and fragments are rejected, and redirects are never followed.

## Direct HTTP

Send all three headers on each MCP request:

```text
X-Odoo-Url: https://odoo.example.com
X-Odoo-Database: production
X-Odoo-Api-Key: <key>
```

Do not put the Odoo key in `Authorization`; that header is reserved for MCP OAuth. Direct keys are request-local and are not persisted by the MCP.

Create the Agent and its credential in Odoo **My Agents**. The key authenticates
the Agent, not its owner. Odoo continuously intersects the Agent's delegated
access with the owner's current authority and the platform safety policy.

## stdio

Set `ODOO_URL`, `ODOO_DATABASE`, and `ODOO_API_KEY` in the local client process. `ODOO_URL` and the database must still match configured targets. The stdio transport exposes the default profile.

## OAuth enrollment

Enable the Better Auth provider and mounted SQLite vault:

```dotenv
MCP_OAUTH_ENABLED=true
MCP_OAUTH_DATABASE=/data/oauth.sqlite
BETTER_AUTH_SECRET_FILE=/run/secrets/better_auth_secret
MCP_CREDENTIAL_ENCRYPTION_KEY_FILE=/run/secrets/credential_encryption_key
MCP_OAUTH_TRUSTED_ORIGINS=https://chatgpt.com,https://claude.ai
MCP_OAUTH_ALLOWED_CLIENT_HOSTS=chatgpt.com,claude.ai
```

The vault parent directory must be private to the service identity. Startup
enforces mode `0700` on that directory and mode `0600` on the SQLite database,
WAL, and shared-memory files, and fails closed if those modes cannot be verified.

Generate independent secrets:

```bash
openssl rand -base64 48 > secrets/better_auth_secret
printf 'base64:' > secrets/credential_encryption_key
openssl rand -base64 32 >> secrets/credential_encryption_key
chmod 600 secrets/better_auth_secret secrets/credential_encryption_key
```

The credential-encryption value must decode to exactly 32 bytes. Enrollment:

1. receives the configured Odoo URL/database/key tuple;
2. validates the target mapping;
3. calls `usl.agent.current_identity` and requires an active Agent credential;
4. loads authenticated API documentation and persists the encrypted access snapshot;
5. encrypts the API key with AES-256-GCM;
6. stores the enrollment in the SQLite volume;
7. continues the authorization-code/PKCE flow.

### Allowed OAuth clients

`MCP_OAUTH_ALLOWED_CLIENT_HOSTS` lists the hosts whose OAuth clients can
connect. It is a comma-separated list of exact hostnames, without a scheme,
a port, a path, or a wildcard. A subdomain needs its own entry. When the
setting is absent or empty, the list is `chatgpt.com,claude.ai`. When you set
it, your list replaces the default, so repeat the default hosts that you use.

| Client | What the server checks |
|---|---|
| Client ID that is a URL | The host of the client ID and the host of the redirect URI |
| Any other client ID | The host of the redirect URI |
| Redirect to `http://localhost`, `http://127.0.0.1`, or `http://[::1]`, on any port | Always allowed for the redirect ([RFC 8252, section 7.3](https://www.rfc-editor.org/rfc/rfc8252#section-7.3)); a client ID that is a URL still needs a listed host |

The default hosts come from the public documentation of
[ChatGPT](https://developers.openai.com/apps-sdk/build/auth) and
[Claude](https://claude.com/docs/connectors/building/authentication). Claude
Code uses a client ID on `claude.ai` and a loopback redirect.

The server refuses another client when the user opens the authorization link.
The page shows the refused host and the name of this setting, and the server
writes the event `auth.client.refused` without the host. The check applies to
new authorizations only: a client that already has a grant can refresh its
token until the grant ends or the user opens `/oauth/revoke`.

Before you deploy this check to an existing server, list the clients that
connected before, and add each host that you know:

```sql
SELECT clientId, name, redirectUris FROM oauthClient;
```

The consent page shows the client name, the host of the client ID, the host
that receives the access, and the Odoo Agent. The client chooses its own name,
so decide by the hosts. **Deny** sends `access_denied` to the client.

The server exposes only the authorization server endpoints that clients and
these pages need. All other paths below `/api/auth/` return HTTP 404.

### Enrollment in the Odoo browser session

Set `MCP_OAUTH_ODOO_HANDOFF=true` to replace the manual API key form with a
page in Odoo. The setting needs exactly one configured Odoo target with exactly
one database, and an Odoo release whose `usl_access_control` module serves
`/usl/agent-access/connect` and `/usl/agent-access/token`. In the Odoo
distribution, set `ODOO_MCP_OAUTH_ODOO_HANDOFF=true` and set
`ODOO_MCP_PUBLIC_ORIGIN` to this MCP server's public origin. The Odoo repository's
local compose passes the switch to both services; a GitOps stack sets it
separately: `USL_MCP_OAUTH_ODOO_HANDOFF` and `USL_MCP_PUBLIC_ORIGIN` on the Odoo
service, `MCP_OAUTH_ODOO_HANDOFF` on the MCP service. Turn Odoo on first and the
MCP last. Odoo uses the fixed `/oauth/enroll/callback` path on that origin. With
the switch off, the client uses manual enrollment. When too many handoffs wait
at once, `/oauth/enroll` shows the manual form instead of an error.

1. `/oauth/enroll` checks the signature of the authorization query. It stores
   a pending handoff and redirects the browser to Odoo with a `state`, an S256
   `code_challenge`, the callback URL, and the name of the OAuth client.
2. Odoo signs the user in, asks for a fresh identity check, and shows the
   Agents that the user owns. The user selects an Agent or creates one.
3. Odoo redirects the browser to `/oauth/enroll/callback` with a one-time code.
4. The MCP sends the code and its `code_verifier` to Odoo on the internal
   origin. Odoo creates the Agent credential at this moment and returns the
   key in the response body.
5. The MCP validates the key, encrypts it in the vault, and signs the internal
   user in. Odoo already showed the client and the Agent, so the MCP accepts
   consent on the server and redirects the browser straight to the client's
   `redirect_uri`, without a second "Authorize Odoo MCP" page. If that step
   fails, the browser lands on the consent page instead. The manual form keeps
   the consent page. These are steps 3 to 7 of the list above.

The name that Odoo shows for the client is the registered name followed by the
client's host, for example `Name (host)`, because a client chooses its own
name.

The API key does not go through the browser, a URL, or a log. No shared secret
exists between the two services: the code is useless without the verifier, and
only the MCP process holds the verifier. The pending handoff is bound to the
browser by an `HttpOnly` cookie, works one time, and expires with the signed
authorization query (10 minutes at most). The vault stores a hash of the state
and of the cookie value, and the encrypted verifier.

The manual form stays available at `/oauth/enroll/manual`. The Odoo page links
to it, and the MCP shows the same link after a cancel or a failure. Use it for
a client whose browser cannot sign in to Odoo.

A failure after step 4 leaves an unused credential on the Agent in Odoo. Its
name shows the client and the date. Revoke it in **My Agents**.

Direct HTTP performs the same two-request setup only on a credential's first use in the process. OAuth hydrates a complete snapshot from its persistent volume after a process restart and revalidates it out of band; stdio performs discovery once during startup. Run `node dist/auth/cli.js prepare` after migration to prewarm every active OAuth enrollment before replacing the service. Warm requests do not revalidate identity before listing or invoking tools. Odoo still authenticates the Agent credential and enforces current authority on every actual Odoo request.

Default access-token life is one hour. Rotating refresh tokens last 180 days. An enrollment has a hard one-year ceiling and must then reconnect. `/oauth/revoke` removes the enrollment and associated access, refresh, and consent grants. Tokens fail immediately after the enrollment is removed or its configured target disappears.

### When every hosted tool fails

Check the token endpoint as well as `/readyz`. Readiness proves that the service
and vault started; it does not prove that a hosted client can refresh its token.
On 2026-10-24, issue [#189](https://github.com/unstaticlabs/odoo-mcp/issues/189)
was reproduced as OpenAI refresh requests returning HTTP 400 while direct MCP
calls and a still-valid OAuth access token worked. A private vault snapshot
reproduced `invalid_client` because the client's metadata endpoint returned
HTTP 404. The advertised signing-key endpoint also returned HTTP 404.

The token boundary now classifies failed metadata/key fetches for an existing,
enabled client as HTTP 503 `temporarily_unavailable`, with `Retry-After`, a safe
`correlation_id`, `stage`, and `outcome: not_applied`. A token exchange cannot
dispatch an Odoo business mutation. Other token failures retain their OAuth
status/code and receive safe diagnostics; an unexpected server failure has
`outcome: unknown`. Content-free `auth.token.failed` events distinguish client
discovery, signing-key retrieval, and token validation. They never include
tokens, assertions, client URLs, arguments, or record contents.

A missing document for an unknown client remains `invalid_client`. No stale
metadata, invented signing keys, authentication downgrade, grant extension, or
automatic business-call replay is permitted. A client dependency outage still
requires the provider to restore its documents; the diagnostic hotfix alone
does not establish recovery. After restoration, verify an actual hosted tool
call before claiming the connector works. Reconcile unknown-outcome writes
against current records before replaying them.

Run schema initialization/migrations and prewarm active enrollments before rollout:

```bash
npm run build
npm run oauth:prepare
```

Create a consistent SQLite backup to a new absolute path:

```bash
npm run oauth:backup -- /backups/odoo-mcp-oauth-2026-08-30.sqlite
```

The backup command creates or repairs the destination with mode `0600`. Keep
the containing backup directory restricted and owned by the backup service
identity.

Back up the secret files separately. Restoring the database without the same credential-encryption key makes enrolled API keys unreadable. Changing the Better Auth secret invalidates existing token material.

No grants from the previous deployment architecture are imported. Each hosted client reconnects once after migration. The human authorizes the hosted client, while the enrolled Agent performs the Odoo work and owns its audit trail.

## Operational handling

- Use a dedicated governed Agent with the minimum appropriate application access and companies.
- Grant broad read/write access only when the workflow requires it; irreversible authority is a separate Odoo permission.
- Rotate safely with **Create replacement**, reconnect the enrollment, confirm the new key's last use, then revoke the old key.
- Do not log or pass secret values through shell history, issue descriptions, evaluation fixtures, or MCP arguments.
- Return `401` for invalid/missing MCP authentication and let Odoo return record/method permission failures through structured tool errors.
