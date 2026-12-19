# Test MCP server protected by Pontive

A minimal MCP server built on `@pontive/server/resource-server`
(pontive-spec 44 §11) with one tool, `whoami`, which returns the verified
Pontive principal. Use it to check the whole path end to end: an MCP client's
first call gets a `401` naming this server's protected resource metadata; the
client finds the Pontive instance there, registers itself (CIMD or DCR), signs
the user in, asks for a token for this API with `resource`, and calls the tool.

## 1. Set up the instance (dashboard)

1. **Products → APIs → Create**
   - Identifier: `http://localhost:3333/mcp` (exactly what the server is
     reached at; for Claude, the public https URL, see below).
   - Scope: `demo:read`.
   - Allow connected apps on it, its `third_party` setting: MCP clients such
     as Claude are connected apps, which a user brings and which act as them.
2. **Agents → Settings**
   - Admission: CIMD **Open** (or allow-list the client's URL); DCR **On** for
     clients that only register dynamically (MCP Inspector).
   - Profile → APIs: add the API above, all scopes.
3. Note the instance's auth domain (**Domains**), e.g.
   `https://acme.auth.us.pontive-dev.com`.

A Free-plan instance allows one active connected app per month.

## 2. Run it

```sh
npm install
PONTIVE_ISSUER=https://acme.auth.us.pontive-dev.com npm start
```

| Variable | |
| --- | --- |
| `PONTIVE_ISSUER` | The auth domain; a comma-separated list when the instance has a custom auth domain too. |
| `MCP_RESOURCE` | The API identifier. Default `http://localhost:$PORT/mcp`. |
| `PORT` | Default 3333. |

Check it is up without a token:

```sh
curl -s http://localhost:3333/.well-known/oauth-protected-resource/mcp
curl -si -X POST http://localhost:3333/mcp | grep -i www-authenticate
```

## 3. Connect a client

**MCP Inspector**

```sh
npx @modelcontextprotocol/inspector
```

Transport *Streamable HTTP*, URL `http://localhost:3333/mcp`, **Connect**. The
Inspector follows the `401`, registers, and opens the instance's sign-in page.
After consent, run **Tools → whoami**: it shows your `user_` id, the client id,
the scopes and, with an organization, `org_id`, roles and permissions.

**Claude (custom connector)** needs a public https URL. Expose the server with
a tunnel (for example `cloudflared tunnel --url http://localhost:3333`),
register the API with that URL plus `/mcp` as its identifier, start the server
with `MCP_RESOURCE=https://<tunnel host>/mcp`, and add that URL as a custom
connector in Claude.

## What to look for

- The consent screen names the client (its host for CIMD, "Unverified client"
  for DCR) and lists `demo:read` under the API's name.
- The token's `aud` is the API identifier, not the client.
- Logs → the app appears with origin CIMD or DCR under Applications.
