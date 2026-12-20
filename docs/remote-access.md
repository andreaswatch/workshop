# Remote access behind Nginx Proxy Manager (NPM) Basic Auth

Goal: one HTTPS hostname and one standard NPM Basic Auth login (Access List) for the
Workshop Inventory Web UI, the embedded Antigravity UI (`agy --hub`) and the OpenCode UI.

For giving external agents and chatbots (Gemini CLI, Claude, Copilot, ...) access via
MCP bearer tokens, see [external-agents.md](./external-agents.md).

```
Browser ──HTTPS + Basic Auth──> NPM (workshop.example.com)
                                 └─> <docker-bridge>:4401 (agent_gateway.py --no-auth)
                                      ├─ top-level / and /api/* ──> 127.0.0.1:8090 (web_ui.py)
                                      ├─ /__open, iframe, assets, RPC, WS ──> 127.0.0.1:4400 (agy --hub)
                                      └─ /__opencode/, /api/*, WS ──> 127.0.0.1:4499 (opencode serve)
```

All three UIs share the exact same origin, so the browser reuses one Basic Auth session for
the iframes, API calls and WebSockets. The gateway rewrites the OpenCode shell so its assets,
`/api/*` calls and WebSockets all live under the `/__opencode/` prefix and are routed to the
loopback OpenCode server; no second proxy host is required.

## 1. Services on the host

1. **Agent gateway (`scripts/agent_gateway.py`):**
   Bind `--no-auth` **only** to the Docker bridge IP reachable by the NPM container (for
   example `172.18.0.1`), never `0.0.0.0`:

   ```bash
   python3 scripts/agent_gateway.py --host 172.18.0.1 --port 4401 \
       --hub-port 4400 --webui-port 8090 --no-auth
   ```

   The gateway also starts `opencode serve` on loopback `4499` and serves it under `/__opencode/`
   on the same port. It injects a stable Basic auth password into upstream requests, so the
   browser only needs the shared gateway/NPM login.

2. **Workshop Web UI (`scripts/web_ui.py`):**
   Point `--agents-url` to the public HTTPS URL so the Antigravity sidebar uses the
   authenticated endpoint. OpenCode defaults to same-origin `/__opencode/`; override it only
   when using the optional dedicated listener:

   ```bash
   python3 scripts/web_ui.py --host 0.0.0.0 --port 8090 \
       --agents-url https://workshop.example.com
   ```

## 2. NPM Proxy Host (`workshop.example.com`)

- **Details:**
  - Scheme: `http`
  - Forward Hostname / IP: `<docker-bridge-ip>` (e.g. `172.18.0.1`)
  - Forward Port: `4401`
  - **Websockets Support:** ON
  - **Block Common Exploits:** ON
  - **Access List:** select your NPM Basic Auth Access List
- **SSL:**
  - Select your Let's Encrypt certificate, enable **Force SSL**, **HTTP/2 Support**, and **HSTS**
- **Advanced** (websocket-safe Connection header, scoped buffering, extended timeouts):

  NPM's generated `proxy_set_header Connection $http_connection` forwards an
  **empty** Connection header for HTTP/2 clients (h2 has no Connection header),
  which implies keep-alive to the one-shot agent gateway. Always paste the
  websocket map instead, and keep `proxy_buffering off` **only** where agent
  turns stream: with buffering off on every location, completed `/api/*`
  responses could stall on the shared HTTP/2 connection behind long-poll and
  SSE streams, leaving browser fetches pending forever (observed as the plugin
  list never finishing loading on remote laptops).

  ```nginx
  map $http_upgrade $ws_connection_workshop {
      default upgrade;
      ''      close;
  }

  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection $ws_connection_workshop;
  proxy_http_version 1.1;

  proxy_read_timeout 3600s;
  proxy_send_timeout 3600s;

  # Stream agent turns unbuffered, but buffer normal API responses so each
  # HTTP/2 response is emitted as one complete write.
  location / {
    proxy_buffering off;
  }
  location /api/ {
    proxy_buffering on;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Scheme $scheme;
    proxy_set_header X-Forwarded-Proto  $scheme;
    proxy_set_header X-Forwarded-For    $proxy_add_x_forwarded_for;
    proxy_set_header X-Real-IP          $remote_addr;
    proxy_pass http://172.18.0.1:4401;
  }
  ```

  Note: NPM regenerates the vhost file from its database whenever the proxy
  host is saved, so keep this snippet in the **Advanced** field of the NPM UI.

## 3. Verification

- `curl -I https://workshop.example.com/` without credentials returns `401 Unauthorized`.
- Signing in once loads the Workshop Inventory UI; both the **Antigravity** and **OpenCode**
  sidebars open without a second password prompt.
- `curl -I https://workshop.example.com/__opencode/` returns the OpenCode HTML shell.
- `curl -I http://<lan-ip>:4401/` from another LAN machine fails (gateway is bound only to the
  Docker bridge).
