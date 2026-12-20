# External agent access (MCP over HTTP)

External agents and chatbots (Gemini CLI, Claude Code/Desktop, GitHub Copilot,
Cursor, and any other MCP-capable client) reach the live Workshop Web OS through a
single HTTP endpoint:

```
POST https://<your-host>/mcp
Authorization: Bearer <agent token>
```

The endpoint speaks MCP Streamable HTTP (JSON-RPC 2.0, stateless; protocol
revisions 2025-06-18, 2025-03-26 and 2024-11-05) and is implemented in
`backend/mcp_api.py`. It is the remote counterpart of the local stdio server
`scripts/workshop_mcp.py`: both drive the same browser bridge
(`backend/bridge.py`).

## 1. Create an agent token

Open the Workshop Web UI, Home tab, section **External Agents & MCP Access**:

- Enter a token name (for example `chatgpt`, `gemini`, `claude`, `copilot`) and
  decide whether it gets the `control` scope.
- Scopes:
  - `read` - `ui_list_sessions`, `ui_get_state`, `ui_list_plugins`.
  - `control` - everything that changes the UI (`ui_open_plugin`, `ui_open_file`,
    `ui_call_plugin`, `solidcraft_call`, `ui_notify`, ...).
- The token is shown exactly once. Copy it into the agent configuration.
- Revoke a token at any time; revocation takes effect immediately.

Tokens live in `<data-dir>/agent-tokens.yaml`, stored as SHA-256 hashes only
(never plaintext), together with name, scopes, creation time and last use.
The same section also manages **session names** (see section 4).

## 2. Expose `/mcp` through Nginx Proxy Manager

Two equivalent URLs work out of the box:

- `https://workshop.moers.webredirect.org/mcp`
- `https://workshop-mcp.moers.webredirect.org/` (gateway path `/mcp`)

Do **not** put `/mcp` behind the NPM Access List (HTTP Basic Auth): MCP clients
authenticate with their bearer token and cannot answer an interactive login
challenge. Keep the rest of the UI behind the Access List as before.

### Option A (recommended): dedicated subdomain

1. Point `workshop-mcp.moers.webredirect.org` at the same server (dynamic DNS /
   wildcard record).
2. NPM -> Hosts -> Proxy Hosts -> Add Proxy Host:
   - Domain: `workshop-mcp.moers.webredirect.org`
   - Scheme `http`, forward host = the Docker bridge IP of your host (for
     example `172.18.0.1`), forward port `4401` (agent gateway) - the gateway
     forwards `/mcp` to the Web UI backend.
   - Websockets support: ON.
   - Access List: **none**.
   - SSL: Let's Encrypt certificate, Force SSL, HTTP/2, HSTS.
   - Advanced:

     ```nginx
     proxy_buffering off;
     proxy_read_timeout 3600s;
     proxy_send_timeout 3600s;
     ```

### Option B: path on the existing host

In the existing Proxy Host add a **Custom Location**:

- Location: `/mcp`
- Scheme `http`, same forward host, forward port `4401`
- Advanced config of the location:

  ```nginx
  auth_basic off;
  proxy_buffering off;
  proxy_read_timeout 3600s;
  proxy_send_timeout 3600s;
  ```

Caveat: the Access List is configured on the host, so after this change verify
with `curl` that `/` still asks for the Basic Auth login while `/mcp` does not.

### Verification

```bash
# No token -> 401 from the MCP layer (WWW-Authenticate: Bearer)
curl -si -X POST https://workshop-mcp.moers.webredirect.org/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'

# With token -> initialize result
curl -s -X POST https://workshop-mcp.moers.webredirect.org/mcp \
  -H "Authorization: Bearer wsk_..." \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

## 3. Client configuration

Any client that supports HTTP MCP with custom headers works. The token can be
sent as `Authorization: Bearer <token>`, `X-API-Key: <token>`, or - for clients
that only have username/password fields - HTTP Basic with the token as the
password (username is ignored).

### Web chats

Two kinds of web chat products exist:

1. **Header-less connectors (capability URL):** the token is part of the URL
   (a revocable capability URL). Works for products that accept "no
   authentication" remote MCP servers:

   ```
   https://workshop.moers.webredirect.org/mcp/wsk_<id>_<secret>
   ```

   Treat this URL like a password; revoke and re-create the token if it leaks.

2. **OAuth connectors (Gemini custom apps):** Google's Gemini app connects
   third-party MCP servers as **Custom Apps** (Settings -> Connected Apps ->
   Add a custom app, in the Gemini web app at gemini.google.com - also in a
   mobile browser; the native app can only use them afterwards). The server
   must support OAuth 2.1 with Dynamic Client Registration, so:

   - paste the **plain** URL `https://workshop.moers.webredirect.org/mcp`
     (no token in the URL - Gemini runs the OAuth flow),
   - Gemini fetches `/mcp/.well-known/oauth-authorization-server`,
     registers itself at `/mcp/register`, and opens `/mcp/authorize`,
   - approve the consent page with your **Workshop agent password** - the
     issued access token is a normal agent token (appears in the UI token
     list, revocable like any other),
   - in a chat type `@` and pick the app; name a session in your request
     (e.g. "open index.yaml in session workshop-desktop").

   Requirements per Google: personal Google Account, 18+, English, History
   on, currently US-only rollout - if "Add a custom app" is missing under
   Settings -> Connected Apps, the account does not have the feature yet.

   Gemini Developer Mode (gemini.google.com/devmode) can debug and validate
   the custom app connection.

### Claude Code / Claude Desktop / Cursor (`.mcp.json` / `mcp.json`)

```json
{
  "mcpServers": {
    "workshop": {
      "type": "http",
      "url": "https://workshop-mcp.moers.webredirect.org/mcp",
      "headers": { "Authorization": "Bearer wsk_..." }
    }
  }
}
```

### Gemini CLI (`~/.gemini/settings.json`)

```json
{
  "mcpServers": {
    "workshop": {
      "httpUrl": "https://workshop-mcp.moers.webredirect.org/mcp",
      "headers": { "Authorization": "Bearer wsk_..." }
    }
  }
}
```

### GitHub Copilot / VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "workshop": {
      "type": "http",
      "url": "https://workshop-mcp.moers.webredirect.org/mcp",
      "headers": { "Authorization": "Bearer wsk_..." }
    }
  }
}
```

### ChatGPT / Gemini web chat

Cloud chat products generally only accept remote MCP connectors with OAuth
(no custom bearer header fields), so a plain token URL usually cannot be
registered there directly. Options in order of effort:

1. Use an MCP-capable client (CLI/IDE) - works with bearer tokens today.
2. Front `/mcp` with an OAuth-capable proxy (for example `oauth2-proxy` or
   Cloudflare Access) if your ChatGPT/Gemini edition supports custom
   connectors with OAuth.
3. Ask for an OpenAPI facade (Action / Extension) as an additional surface -
   it can reuse the same token store.

## 4. Sessions and targeting

Every open Web UI tab registers as a bridge session. In the Home tab's
**This device session** box you can give it a name (for example
`werkstatt-desktop`, `tablet`, `office-laptop`); the name and client id persist
in the browser's `localStorage`, so the session keeps its identity per device
across restarts and reconnects.

MCP tools that target the UI take an optional `session` argument and resolve
the target in this order:

1. the `session` argument - the session name exactly as the user referred to
   it in their request (that is what the agent should pass),
2. the token's **default session** (set when creating the token in the UI; per
   token, e.g. `chatgpt` -> `office-laptop`),
3. the most recently active session.

Use `ui_list_sessions` to discover session names; the UI itself lists
connected sessions in the same Home section.

If no browser session is connected, control tools return a tool error (`isError:
true`) explaining that a session is required; `ui_list_sessions` and
`ui_list_plugins` still work.

## 5. Security notes

- The token is the only gate on `/mcp`: always use HTTPS and keep tokens in the
  agent configuration, never in URLs or logs.
- Give each agent its own token with the smallest scope it needs; revoke
  instead of sharing.
- `control` tokens can drive the UI, open files and run plugin actions - treat
  them like an operator session.
- Everything else (`/api/*`, the UI) stays behind the NPM Access List. The
  loopback-only bridge endpoints (`/api/bridge/call`, ...) are not exposed by
  `/mcp`; external agents only get the curated tool list above.
- Rate limiting in NPM (`limit_req`) per subdomain is recommended.
