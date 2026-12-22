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
`scripts/workshop_mcp.py`: both expose the same full local-agent capability set -
the live browser bridge (`backend/bridge.py`), the sandboxed VFS & Git core of
`backend/fs_api.py`, host command execution (`backend/exec_api.py`), and the
workshop inventory/telemetry loaders (`backend/inventory.py`).

## Tool set

| Group | Tools | Scope |
| :--- | :--- | :--- |
| Live UI control | `ui_list_sessions`, `ui_get_state`, `ui_list_plugins`, `ui_open_plugin`, `ui_open_file`, `ui_focus_panel`, `ui_close_panel`, `ui_call_plugin`, `solidcraft_call`, `ui_move_sidebar`, `ui_notify` | read / control |
| Files & Git | `fs_read`, `fs_write`, `fs_tree`, `fs_search`, `fs_mkdir`, `fs_move`, `fs_delete`, `git_status`, `git_diff`, `git_commit` | files |
| Host shell | `run_command` | shell |
| Workshop knowledge | `inventory_get`, `machine_telemetry`, `cad_list_files` | read |

File paths are relative to workshop-data (`index.yaml`, `specs/...`,
`projects/...`) or prefixed `@os/` for the Workshop OS repository (`backend/`,
`web/`, `scripts/`, `docs/`). Only the `ui_*` and `solidcraft_call` tools need a
connected browser session; everything else works headless.

## 1. Create an agent token

Open the Workshop Web UI, Home tab, section **External Agents & MCP Access**:

- Enter a token name (for example `chatgpt`, `gemini`, `claude`, `copilot`) and
  pick the scopes it gets (`read` is always included).
- Scopes:
  - `read` - `ui_list_sessions`, `ui_get_state`, `ui_list_plugins`,
    `inventory_get`, `machine_telemetry`, `cad_list_files`.
  - `control` - everything that changes the UI (`ui_open_plugin`,
    `ui_open_file`, `ui_call_plugin`, `solidcraft_call`, `ui_notify`, ...).
  - `files` - sandboxed file access (read/write/tree/search/move/delete) in
    workshop-data **and** the Workshop OS repo, plus `git_status` /
    `git_diff` / `git_commit` in the private data repo.
  - `shell` - `run_command`: execute shell commands on the Workshop OS host
    with the same rights a local coding agent has. Treat such a token like an
    operator login; only grant it to agents you fully trust.
- The token is shown exactly once. Copy it into the agent configuration.
- Revoke a token at any time; revocation takes effect immediately.
- **Existing tokens can be extended or reduced afterwards** without re-issuing
  the secret: in the Home tab's token list, click a scope badge (`+ control`,
  `+ files`, `+ shell`) to grant or remove that scope (API:
  `POST /api/tokens/{id}/scopes` with `{"scopes": ["read", ...]}`). Use this to
  upgrade tokens that were created before a capability update.

OAuth clients (Gemini custom apps) request scopes as a space- or comma-separated
`scope` parameter during the authorization flow (`read control files shell`).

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

If no browser session is connected, the `ui_*` and `solidcraft_call` tools return
a tool error (`isError: true`) explaining that a session is required; all other
tools (files, Git, shell, inventory, telemetry) work without a browser session.

## 5. Security notes

- The token is the only gate on `/mcp`: always use HTTPS and keep tokens in the
  agent configuration, never in URLs or logs.
- Give each agent its own token with the smallest scope it needs; revoke
  instead of sharing.
- `control` tokens can drive the UI, `files` tokens can read and modify
  workshop-data and the Workshop OS repo - treat them like an operator session.
- `shell` tokens can run arbitrary commands on the host as the Workshop Web OS
  service user. Grant `shell` only to agents you fully trust, and prefer
  `files`/`control` where they suffice.
- Everything else (`/api/*`, the UI, the loopback terminal) stays behind the NPM
  Access List. External agents only get the tools above through `/mcp`, all
  sandboxed or scope-checked; the raw loopback endpoints
  (`/api/bridge/call`, `/api/fs/*`, `/api/exec`, ...) are not exposed publicly.
- Rate limiting in NPM (`limit_req`) per subdomain is recommended.
