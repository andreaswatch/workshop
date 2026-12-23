# Containerized Open WebUI + Agents (`agy` & `opencode`) + Workshop OS

This stack runs **Open WebUI**, **Open Terminal** (with both official `agy` and `opencode` v2 CLIs installed inside the container), and **Workshop Web OS** together in Docker Compose sharing your `workshop-data` volume.

```text
Docker Compose network
├─ open-webui     (:3080 -> 8080)  Full chat UI, folders, history, forks, image uploads, ACP
├─ open-terminal  (internal :8000) Containerized `agy acp` + `opencode acp` + /home/user/workshop-data
└─ workshop-web   (:8095 -> 8090)  Workshop Explorer, YAML views, SolidCraft 3D, /mcp server
```

## 1. Start the stack

```bash
cp -n .env.example .env   # optional: customize secrets & WORKSHOP_OPENWEBUI_URL
docker compose up -d --build
```

> **Switching 100% off host systemd services (optional):**  
> Once you are ready to retire the host units, run:
> ```bash
> systemctl --user disable --now workshop-web.service workshop-agents.service
> ```
> Then set `WORKSHOP_CONTAINER_PORT=8090` in `.env` and run `docker compose up -d`.

## 2. Sign in to your subscriptions once (inside the container)

Your credentials stay inside the persistent `open-terminal-home` Docker volume (`/home/user`) and survive image rebuilds:

```bash
# Google Antigravity subscription login
docker compose exec -it open-terminal agy

# OpenCode subscription / provider login
docker compose exec -it open-terminal opencode auth login
```

## 3. Expose Open WebUI via Nginx Proxy Manager (for HTTPS / mobile)

Because Open WebUI is a root-mounted SvelteKit app and browsers block `http://` iframes inside `https://` pages:

1. In **Nginx Proxy Manager**, add a Proxy Host (e.g. `ai.moers.webredirect.org`):
   - Forward IP / Port: `<docker-host-ip>` : `3080`
   - **Websockets Support:** `ON`
   - **SSL:** select your `*.moers.webredirect.org` wildcard / Let's Encrypt cert, **Force SSL** `ON`
   - *(Optional)* Apply your NPM Basic Auth Access List if you want double auth in front of Open WebUI's own login.
2. Open Workshop OS → **Open WebUI** tab, paste `https://ai.moers.webredirect.org` into the toolbar URL field, and click **Apply URL** (or set `WORKSHOP_OPENWEBUI_URL=https://ai.moers.webredirect.org` in `.env`).

*(On plain HTTP in LAN, `http://<server-ip>:3080` embeds automatically without NPM.)*

## 4. Connect Open Terminal & Workshop MCP inside Open WebUI

1. Open Open WebUI and create your local admin account on first launch.
2. **Connect containerized agents (`agy` & `opencode`):**
   - Go to **Admin Panel → Settings → Integrations → Open Terminal** → click **+**.
   - **URL:** `http://open-terminal:8000`
   - **Auth:** `Bearer` → paste `OPEN_TERMINAL_API_KEY` (default: `workshop-open-terminal-key`).
   - Enable the toggle and click **Save**.
   - In any saved chat (or Folder Workspace pointed at `/home/user/workshop-data/projects/P-004-...`), pick the **Machine** in the chat bar — `antigravity/...` and `opencode/...` models now appear directly in the model selector.
3. **Connect Workshop OS MCP tools (inventory, telemetry, CAD):**
   - Create a token in Workshop OS (**Home → External Agent Access (MCP)**).
   - In Open WebUI: **Admin Panel → Settings → Integrations → Tools / External Tool Servers** → **+ Add Connection**.
   - **Type:** `MCP (Streamable HTTP)`
   - **URL:** `http://workshop-web:8090/mcp`
   - **Auth:** `Bearer` → paste your Workshop MCP token → **Save**.
