# Workshop Spec System (OpenSpec Style)

This workspace manages workshop machines, accessories, tooling, and projects in a text-based, zero-database YAML layout split across two Git repositories:

- **Workspace root (`.`, public repo):** Tooling, Web UI (`scripts/`), examples (`examples/data/`), and documentation.
- **`data/` (private repo, gitignored in root):** Personal **Source of Truth** containing `index.yaml`, `specs/`, and `projects/`.

## Language Rule

- **All repository files** (YAML specs, Markdown docs, project notes, comments, keys/values, and scripts) in both repositories **MUST be written in English**, regardless of the language used in chat or voice conversations with the user.

## Directory Layout & Reference IDs (under `data/`)

- `data/index.yaml` — Central registry of all assigned reference IDs:
  - **`M-xxx`** — Machines (`data/specs/machines/M-xxx-<slug>.yaml`)
  - **`A-xxx`** — Accessories, build plates, spare hotends, tooling (`data/specs/accessories/<domain>.yaml`)
  - **`F-xxx`** — Furniture, workbenches, cabinets & fixtures (`data/specs/furniture/<domain>.yaml`)
  - **`R-xxx`** — Rooms, floorplans, utilities & zones (`data/specs/rooms/R-xxx-<slug>.yaml`)
  - **`P-xxx`** — Projects (`data/projects/P-xxx-<slug>/project.yaml` & `tasks.md`)
  - **`W-xxx`** — Maintenance logs (`data/maintenance/W-xxx-<slug>.md` or inline in machine specs)

## Directives for AI Assistants

These directives apply to every AI agent working in this workspace (OpenCode, Antigravity, Gemini, Claude, or any other), regardless of vendor or tool names.

1. **Direct File Access:** Read and update `data/index.yaml`, `data/specs/`, and `data/projects/` directly with your file tools (read / edit / write). Always keep `data/index.yaml` synchronized when adding or renaming IDs.
2. **Preserve Repository Separation:** Keep personal inventory data, LAN IPs, order details, and projects strictly inside `data/` (the private repo). Never commit personal data or private IPs to the public root repository.
3. **Preserve Reference Integrity:** Assign sequential unique IDs (`M-002`, `A-006`, `P-001`, ...) and link projects via `machine_refs` and `accessory_refs`.
4. **On-Demand Live Telemetry:** For Moonraker-enabled machines (configured with `network.ip` and `network.moonraker_api` in `data/specs/machines/*.yaml`), run `python3 scripts/snapmaker_live.py` whenever live filament, nozzle, or print status is needed. If the machine is powered off, fall back to `last_live_snapshot` in its machine YAML spec.
5. **Use the Live Workshop OS Bridge:** When the task involves the running Web UI or its plugins (SolidCraft 3D CAD, Workshop Navigator, drop-in plugins), drive the live session through the bridge described below instead of only editing files on disk.
6. **Open CAD Documents in the Viewer, No Loopback Links:** The user reaches the Workshop Web UI remotely, and the text-to-cad viewer runs there as the `text-to-cad` plugin. Never hand out `127.0.0.1` / `localhost` links (e.g. from `cad` run output). After a `cad` run, give the user a clickable chat link that opens the document in the viewer: `[<model name>](#ws-open?plugin=text-to-cad&path=%2F<document-uuid>&title=<model name>)`. The Workshop shell intercepts `#ws-open` links in the agent sidebar, focuses an existing viewer tab for the same document, or opens a new one. The same works through the bridge: `ui.open_plugin` with `plugin_id: "text-to-cad"` and params `{path: "/<document-uuid>", title: "<model name>"}`.

## Operational Notes (all agents)

- **Always rebuild and commit `web/dist/` after frontend changes.** Because `web/dist/` is tracked in Git and the UI's **Check for Updates** (`POST /api/update` → `git pull --ff-only`) + **Restart Server** (`POST /api/restart`) buttons deploy directly from the repo without running Node, every change under `web/src/` must be followed by `npm run build` inside `web/` with the updated `web/dist/` committed (and pushed when requested/appropriate for deployment).
- **Never restart the services interactively.** `systemctl --user restart workshop-web.service workshop-agents.service` blocks for a long time (stopping `workshop-agents` waits on the agy-hub / opencode subprocess tree, 120+ tasks) and hangs agent tool calls. Always use `scripts/restart_services.sh [web|agents|all]` (detached, fire-and-forget) and then poll `systemctl --user is-active workshop-web.service` and the process uptimes via `ps -eo etime,cmd | rg web_ui` until they are fresh.

## Workshop Web OS Capabilities (All Agents)

This workspace also runs the **Workshop Web OS**: a FastAPI backend (`scripts/web_ui.py`, default `http://127.0.0.1:8090`) serving a browser shell with a plugin architecture and a live bridge that lets any AI agent inspect and control the running UI. See [docs/plugins.md](./docs/plugins.md) for plugin manifests and the postMessage host SDK.

### Access Path 1: MCP Server (preferred when available)

`scripts/workshop_mcp.py` is a stdio MCP server that exposes the same full local-agent capability set over loopback HTTP. Register it in any MCP-capable agent and set `WORKSHOP_UI_URL` (default `http://127.0.0.1:8090`):

- `ui_get_state` / `ui_list_clients` / `ui_list_plugins` - inspect open panels, active plugin/file, connected clients.
- `ui_open_plugin(plugin_id, params?, position?)` - open or split a plugin (`right`, `left`, `bottom`).
- `ui_open_file(path, plugin_id?)` - open a file from `data/` in its matching plugin.
- `ui_call_plugin(plugin_id, action, params?)` - invoke a plugin action.
- `solidcraft_call(action, params?)` - drive SolidCraft 3D CAD directly.
- `ui_move_sidebar` / `ui_notify` - arrange sidebars, show toasts.
- `fs_read` / `fs_write` / `fs_tree` / `fs_search` / `fs_mkdir` / `fs_move` / `fs_delete` - sandboxed file access to `data/` and, with `@os/`-prefixed paths, the Workshop OS repo (offset/limit slicing, ETag concurrency guard).
- `git_status` / `git_diff` / `git_commit` - Git in the private `data/` repository (commit only when the user asks).
- `run_command(command, cwd?, timeout?)` - run a shell command on the host (same rights as a local agent; never `systemctl --user restart`, use `scripts/restart_services.sh`).
- `inventory_get` / `machine_telemetry` / `cad_list_files` - workshop inventory, live Moonraker telemetry, CAD file index.

For external agents and chatbots that cannot run a local stdio server, the Web UI also serves the same tools over MCP Streamable HTTP at `POST /mcp`, authenticated with per-agent bearer tokens (`read` / `control` / `files` / `shell` scopes) managed in the Home tab. Setup and client configs: [docs/external-agents.md](./docs/external-agents.md).

### Access Path 2: Loopback HTTP Bridge (works from any shell)

If your session has no MCP tools, call the same backend endpoints directly (loopback-only, so run on the Workshop OS host):

```bash
# Connected browser sessions and their live state
curl -s http://127.0.0.1:8090/api/bridge/clients
curl -s http://127.0.0.1:8090/api/bridge/state

# Generic RPC: {"method": ..., "params": {...}, "client_id": null, "timeout": 20}
curl -s -X POST http://127.0.0.1:8090/api/bridge/call \
  -H 'Content-Type: application/json' \
  -d '{"method":"plugin.call","params":{"plugin_id":"solidcraft","action":"inspect"}}'
```

Bridge methods: `ui.open_plugin`, `ui.open_file`, `ui.focus_panel`, `ui.close_panel`, `plugin.call`, `ui.move_sidebar`, `ui.notify`.

### Driving SolidCraft 3D (WASM CAD)

The `solidcraft` plugin embeds SolidCraft Web (WASM) in the browser. Use `plugin.call` with `plugin_id: "solidcraft"` and one of these actions:

| Action | Params | Purpose |
| :--- | :--- | :--- |
| `open_file` | `{path}` | Load a `.sc` / `.sc.json` design or import STEP/STL/GLB/3MF/OBJ from `data/` |
| `insert_file` | `{path}` | Insert a CAD file into the active design |
| `save_file` | `{path?}` | Export the document and write it to `data/` |
| `execute` | `{command, params?}` | Run a CAD engine command (e.g. `solid.box`) |
| `request` | `{method, params?}` | Raw SolidCraft browser API request |
| `batch` | `{steps}` | Atomic batch of CAD commands |
| `inspect` | `{measure?}` | Inspect the active document (bodies, sketches, parameters) |
| `commands` | `{}` | Discover available CAD commands and schemas |
| `screenshot` | `{}` | Capture the current 3D viewport as PNG |

Notes: the bridge is loopback-only; a browser session with the Web UI open must be connected (otherwise the API returns 503); call `ui_get_state` / `inspect` before acting so you know what is open.
