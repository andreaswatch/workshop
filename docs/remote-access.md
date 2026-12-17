# Remote access behind Nginx Proxy Manager (NPM) Basic Auth

Goal: one HTTPS hostname and one standard NPM Basic Auth login (Access List) for both the
Workshop Inventory Web UI **and** the embedded Antigravity agent UI (`agy --hub`), with
same-origin iframe embedding and WebSocket/streaming support.

```
Browser ──HTTPS + Basic Auth──> NPM (workshop.example.com)
                                 └─> <docker-bridge>:4401 (agent_gateway.py --no-auth)
                                      ├─ top-level / and /api/* ──> 127.0.0.1:8090 (web_ui.py)
                                      └─ /__open, iframe, assets, RPC, WS ──> 127.0.0.1:4400 (agy --hub)
```

Because both UIs share the exact same origin (`https://workshop.example.com`), the browser
reuses the single Basic Auth session automatically for the embedded iframe, API calls, and
WebSockets without triggering a second prompt or cross-origin subframe auth block.

## 1. Services on the host

1. **Agent gateway (`scripts/agent_gateway.py`):**
   Bind `--no-auth` **only** to the Docker bridge IP reachable by the NPM container (for
   example `172.18.0.1`), never `0.0.0.0`:

   ```bash
   python3 scripts/agent_gateway.py --host 172.18.0.1 --port 4401 \
       --hub-port 4400 --webui-port 8090 --no-auth
   ```

2. **Workshop Web UI (`scripts/web_ui.py`):**
   Point `--agents-url` to the public HTTPS URL so opening the UI either via NPM or on LAN
   uses the authenticated endpoint:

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
- **Advanced** (disable response buffering and extend read timeout for long streaming turns):

  ```nginx
  proxy_buffering off;
  proxy_read_timeout 3600s;
  proxy_send_timeout 3600s;
  ```

## 3. Verification

- `curl -I https://workshop.example.com/` without credentials returns `401 Unauthorized`.
- Signing in once in the browser loads the Workshop Inventory UI; switching to the **Agents**
  tab loads the embedded Antigravity UI without a second password prompt.
- `curl -I http://<lan-ip>:4401/` from another LAN machine fails (gateway is bound only to the
  Docker bridge).
