# Remote access behind Nginx Proxy Manager (NPM) Basic Auth

Goal: HTTPS hostnames with one standard NPM Basic Auth login (Access List) for the
Workshop Inventory Web UI, the embedded Antigravity UI (`agy --hub`) and the OpenCode UI.

```
Browser ──HTTPS + Basic Auth──> NPM (workshop.example.com)
                                 └─> <docker-bridge>:4401 (agent_gateway.py --no-auth)
                                      ├─ top-level / and /api/* ──> 127.0.0.1:8090 (web_ui.py)
                                      └─ /__open, iframe, assets, RPC, WS ──> 127.0.0.1:4400 (agy --hub)

Browser ──HTTPS + Basic Auth──> NPM (opencode.example.com)
                                 └─> <docker-bridge>:4402 (agent_gateway.py --no-auth)
                                      └─ /, /api/*, WS ──> 127.0.0.1:4499 (opencode serve)
```

The Workshop UI and Antigravity share the exact same origin, so the browser reuses one Basic
Auth session for the iframe, API calls and WebSockets. OpenCode needs its own listener because
its web app uses absolute `/api/*` and `/assets/*` paths; it can share the same Access List.

## 1. Services on the host

1. **Agent gateway (`scripts/agent_gateway.py`):**
   Bind `--no-auth` **only** to the Docker bridge IP reachable by the NPM container (for
   example `172.18.0.1`), never `0.0.0.0`:

   ```bash
   python3 scripts/agent_gateway.py --host 172.18.0.1 --port 4401 \
       --hub-port 4400 --webui-port 8090 --no-auth
   ```

   The gateway also starts `opencode serve` on loopback `4499` and exposes it on
   `<host>:4402`. It injects a stable Basic auth password into upstream requests, so the
   browser only needs the shared gateway/NPM login.

2. **Workshop Web UI (`scripts/web_ui.py`):**
   Point `--agents-url` and `--opencode-url` to the public HTTPS URLs so the sidebars use
   the authenticated endpoints:

   ```bash
   python3 scripts/web_ui.py --host 0.0.0.0 --port 8090 \
       --agents-url https://workshop.example.com \
       --opencode-url https://opencode.example.com/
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
- **Advanced** (disable response buffering and extend read timeout for long streaming turns):

  ```nginx
  proxy_buffering off;
  proxy_read_timeout 3600s;
  proxy_send_timeout 3600s;
  ```

## 3. NPM Proxy Host (`opencode.example.com`)

Create a second Proxy Host with the same Access List and SSL settings, forwarding to the
OpenCode listener:

- **Details:**
  - Scheme: `http`
  - Forward Hostname / IP: `<docker-bridge-ip>` (e.g. `172.18.0.1`)
  - Forward Port: `4402`
  - **Websockets Support:** ON
  - **Block Common Exploits:** ON
  - **Access List:** same NPM Basic Auth Access List as the Workshop host
- **Advanced:** use the same `proxy_buffering off` and long timeouts as above.

## 4. Verification

- `curl -I https://workshop.example.com/` without credentials returns `401 Unauthorized`.
- Signing in once loads the Workshop Inventory UI; the **Antigravity** sidebar opens without a
  second password prompt, and the **OpenCode** sidebar loads from `opencode.example.com`.
- `curl -I http://<lan-ip>:4401/` and `:4402` from another LAN machine fail (gateway is bound
  only to the Docker bridge).
