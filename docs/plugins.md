# Workshop Web OS Plugin & MCP Bridge Guide

Workshop Web OS v2 separates the **Workspace Shell** (Desktop Dockview layout, Mobile single-view navigation, persistent Antigravity and OpenCode AI sidebars, sandboxed Virtual File System, and live MCP Control Bridge) from individual **Plugins**.

Even the core views (`workshop`, `files`, `solidcraft`) are structured as plugins.

Sidebars and editor tabs are strictly separated: the activity rails only toggle **sidebars** (Workshop Explorer, Antigravity, OpenCode), and each rail manages only the sidebars docked on its own side. **Editor tabs** (SolidCraft, drop-in plugins, workshop editor panels) are never launched from the rail; they open from a sidebar (selecting a file or item), from the Plugins modal, or from an agent via `ui_open_plugin` / `ui_open_file`.

## 1. Adding a Drop-In Plugin

Create a folder under either:

- `plugins/<plugin-id>/` (public / shared plugins inside the `workshop` repository), or
- `data/plugins/<plugin-id>/` (private plugins inside `workshop-data`, never committed to the public repo).

Include a `manifest.json` and your static web assets (e.g., `index.html`, JS, WASM):

```json
{
  "id": "kicanvas",
  "name": "KiCanvas PCB Viewer",
  "shortName": "PCB",
  "description": "Interactive viewer for KiCad schematics and PCBs.",
  "icon": "cpu",
  "kind": "iframe",
  "entry": "index.html",
  "coopIsolated": false,
  "order": 40,
  "fileExtensions": [".kicad_pcb", ".kicad_sch"],
  "permissions": ["fs:read"],
  "agentActions": [
    { "name": "focus_net", "description": "Highlight a named electrical net" }
  ]
}
```

Restarting is **not** required: `/api/plugins` discovers new manifests automatically. Any file whose extension matches `fileExtensions` opens automatically in your plugin from both the Workshop Navigator and the AI sidebar (`ui_open_file`).

### Host SDK Protocol (`postMessage` JSON-RPC 2.0)

Drop-in iframe plugins talk to the Workshop Shell using JSON-RPC 2.0 over `window.parent.postMessage`:

| Method (Plugin -> Host) | Parameters | Description |
| :--- | :--- | :--- |
| `workshop.fs.tree` | `{ path?, depth? }` | List directory tree inside `workshop-data/`, or the Workshop OS repo when `path` starts with `@os/` |
| `workshop.fs.read` | `{ path }` | Read a file (`content`, `etag`, `mime`, `binary`, `root`) |
| `workshop.fs.write` | `{ path, content, expected_etag? }` | Atomically write a file inside `workshop-data/` or the Workshop OS repo (`@os/...`) |
| `workshop.openFile` | `{ path, pluginId? }` | Open a sibling file in its registered plugin |
| `workshop.openPlugin` | `{ pluginId, params?, position? }` | Open or split another plugin panel |
| `workshop.notify` | `{ message, level? }` | Show a toast notification |
| `workshop.setContext` | `{ title?, filePath?, summary? }` | Publish active context to the AI sidebar |

When an agent calls `ui_call_plugin(plugin_id, action, params)`, the shell sends `{ jsonrpc: "2.0", id, method: action, params }` to the iframe and awaits `{ jsonrpc: "2.0", id, result }` (or `error`).

### Workshop OS files (`@os/` prefix)

The `/api/fs/*` endpoints serve two sandboxed roots: unprefixed paths resolve inside `workshop-data/`, while paths prefixed with `@os/` (e.g. `@os/backend/fs_api.py`, tree root `@os`) resolve inside the Workshop OS repository itself with the same read/write/mkdir/move/delete/upload semantics and ETag protection. The explorer exposes this as the third **OS** tree mode next to *Workshop* and *Files*; agents can use e.g. `ui_call_plugin("workshop", "open_file", {"path": "@os/backend/fs_api.py"})` or `reveal_dir` with an `@os/...` path. Moves across the two roots are rejected, `.git`/`.venv`/`node_modules`/`__pycache__`/`.pytest_cache` are forbidden segments, and when the data directory lives inside the repo (default `./data`) it is excluded from the OS root. Git status/diff/commit remain scoped to workshop-data. Note: editing OS files through the browser writes live code — after changing backend or frontend source, rebuild/restart as usual (`/api/restart`, or rebuild `web/dist`).

## 2. Connecting Agents to Control the Live UI

Any AI agent can drive the live UI, either through MCP or the loopback HTTP bridge. Register `scripts/workshop_mcp.py` (a stdio MCP server) in whatever MCP-capable client you use and point `WORKSHOP_UI_URL` at the local Web UI (default `http://127.0.0.1:8090`).

### Example: Antigravity (`agy --hub`)

Add to `~/.gemini/config/mcp_config.json` on the host running `agy --hub`:

```json
{
  "mcpServers": {
    "workshop-ui": {
      "command": "/path/to/workshop/.venv/bin/python",
      "args": ["/path/to/workshop/scripts/workshop_mcp.py"],
      "env": {
        "WORKSHOP_UI_URL": "http://127.0.0.1:8090"
      }
    }
  }
}
```

### Example: OpenCode

Add the same MCP server to `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "mcp": {
    "workshop-ui": {
      "type": "local",
      "command": ["/path/to/workshop/.venv/bin/python", "/path/to/workshop/scripts/workshop_mcp.py"],
      "environment": { "WORKSHOP_UI_URL": "http://127.0.0.1:8090" },
      "enabled": true
    }
  }
}
```

Other MCP clients (Gemini CLI, Claude, etc.) use the same command/args/env; only the config file location differs.

### Without MCP: Loopback HTTP Bridge

If an agent cannot speak MCP, it can call the same backend endpoints with plain HTTP (loopback-only, run on the Workshop OS host):

```bash
curl -s http://127.0.0.1:8090/api/bridge/clients
curl -s http://127.0.0.1:8090/api/bridge/state
curl -s -X POST http://127.0.0.1:8090/api/bridge/call \
  -H 'Content-Type: application/json' \
  -d '{"method":"plugin.call","params":{"plugin_id":"solidcraft","action":"inspect"}}'
```

Methods: `ui.open_plugin`, `ui.open_file`, `ui.focus_panel`, `ui.close_panel`, `plugin.call`, `ui.move_sidebar`, `ui.notify`.

### Exposed MCP Tools

- `ui_get_state()` / `ui_list_clients()` / `ui_list_plugins()` — Inspect open tabs, active plugin/file, and connected desktop/mobile clients.
- `ui_open_plugin(plugin_id, params?, position?)` — Open or split any plugin (`right`, `left`, `bottom`).
- `ui_open_file(path, plugin_id?)` — Open any file from `workshop-data/` in its matching plugin.
- `ui_call_plugin(plugin_id, action, params?)` — Drive any plugin (`workshop`, `files`, `solidcraft`, or drop-in plugins).
- `solidcraft_call(action, params?)` — Live SolidCraft 3D CAD automation (`open_file`, `insert_file`, `save_file`, `execute`, `batch`, `inspect`, `commands`, `screenshot`).
- `ui_notify(message, level?)` — Show a toast notification in the browser.
- `fs_read` / `fs_write` / `fs_tree` / `fs_search` / `fs_mkdir` / `fs_move` / `fs_delete` — Sandboxed file access to workshop-data and, with `@os/` paths, the Workshop OS repo; plus `git_status` / `git_diff` / `git_commit` in the private data repo.
- `run_command(command, cwd?, timeout?)` — Shell on the host (use `scripts/restart_services.sh`, never `systemctl --user restart`).
- `inventory_get()` / `machine_telemetry(machine_id?)` / `cad_list_files()` — Workshop inventory, live Moonraker telemetry, CAD file index.

## 3. SolidCraft Web Server Storage & CAD Import

The built-in `solidcraft` plugin embeds `/solidcraft/index.html` same-origin so both `window.solidcraft` (`document.import`, `document.export`, `document.saved`, `execute`, `inspect`, `ui.documents`, `ui.screenshot`) and SolidCraft Web's WASM file-drop VFS pipeline are available. JSON designs (`.sc.json` / JSON `.sc`) load and save directly via `document.import` / `document.export` against `/api/fs/*`, while `.step`, `.stp`, `.igs`, `.iges`, `.stl`, `.glb`, `.gltf`, `.3mf`, `.obj`, and binary `.sc` containers are streamed from `/api/fs/read?raw=true` into SolidCraft Web's native WASM importer.

## 4. Freely Movable Sidebars

The Workshop Explorer, Antigravity and OpenCode sidebars can each dock on the **left or right**. Drag a sidebar header onto the drop zone of the opposite side to dock it there (as tabs alongside existing sidebars), click the move icon in its header, right-click a header for a placement menu, or use the buttons in the activity rail of the side the sidebar is docked on. Layout and widths persist in `localStorage` (`workshop_sidebar_layout_v1`). Sidebars are never unmounted when moved, so both agent iframes keep their sessions. MCP: `ui_move_sidebar(sidebar_id, side)`, where `sidebar_id` is `explorer`, `ai`, or `opencode`.

## 5. Shared Sessions Across Devices

OpenCode owns sessions and projects in the server process, not on the device: a "project" is a working directory, and every client attached to the same server sees the same projects and sessions (stored in `~/.local/share/opencode/opencode.db`). The Workshop OS gateway already runs one shared `opencode serve`, so all devices using the Web UI sidebar share everything.

To join the same server from a terminal on another device, attach instead of starting a local instance:

```bash
# Dedicated OpenCode listener (gateway --opencode-port, default 4402)
opencode attach http://<workshop-host>:4402 --dir /home/andreas/dev/workshop
```

- Starting plain `opencode` (or `--standalone`) on a device creates an independent server with its own database - sessions will not be shared.
- In the browser UI, each device remembers its own last project/session in `localStorage` (`opencode.global.dat`); open the same project once on every device to see the same session list. The home screen only lists *recent* projects of that browser, while all server projects are available.
- Use `--dir` with the same project directory everywhere to see the same session list; `-c` continues the last session, `-s <sessionID>` a specific one.
- The `/__opencode/` prefix on the main gateway port only serves the browser web app; CLI `attach` needs the dedicated listener.
- Pass `-u opencode -p <password>` (or `OPENCODE_SERVER_PASSWORD`) when the gateway enforces auth.
- Migrate existing sessions between machines with `opencode export <sessionID>` / `opencode import <file>`, or move them between projects with `POST /api/session/{id}/move`.

## 6. text-to-cad Viewer (`/ttc`)

The `text-to-cad` drop-in plugin embeds the viewer of the local **cad** engine as an alternative to SolidCraft. The engine refuses to be framed by another origin (`frame-ancestors 'self'`), so the Workshop backend proxies it same-origin (`backend/cad_proxy.py`):

- `/ttc/...` - the viewer page and its assets, proxied from the engine root with the engine's page token added.
- `/api/v1/...` - the viewer's API.
- `/<document-uuid>` - a document page the viewer navigated to.

The engine is discovered from the cad state folder (`CAD_STATE_DIR`, default `~/.local/state/cad`: token in `engines/token`, port from the engine record or 3245; `CAD_ENGINE_URL` overrides the base URL). Like the rest of the Web UI's file API, the proxy is reachable wherever the Web UI is (bind address, reverse-proxy auth): the engine can read the whole local filesystem and build documents by running scripts, so keep the Web UI itself access-controlled. Start the engine with `cad server start`.

## 7. Terminal Plugin

The built-in `terminal` plugin opens a real OS shell in an editor tab (`backend/terminal.py`, frontend `web/src/plugins/terminal/TerminalPlugin.tsx`). Each browser session gets its own PTY-backed interactive shell, so prompts, colours, Ctrl-C and job control behave like a local terminal; the tab stays alive in the background like any other editor tab.

- **WebSocket:** `/api/terminal/ws?cols=100&rows=30&cwd=<optional path>`. The default working directory is the workshop data directory; `cwd` may be absolute or relative to it.
- **Protocol:** JSON text frames. Client sends `{"type": "input", "data": "..."}`, `{"type": "resize", "cols": 120, "rows": 30}` or `{"type": "ping"}`; the server answers with `{"type": "output", "data": "..."}`, `{"type": "exit", "code": 0}` or `{"type": "pong"}`.
- **Agent control:** `ui_call_plugin("terminal", "run", {"command": "git status"})` types a command; `send` writes raw input, `read` returns the last N lines (`{"lines": 200}`), `clear` wipes the screen and `restart` starts a fresh shell.
- **Touch screens:** one-finger swipes scroll the buffer with momentum (arrow keys are sent in full-screen TUIs such as vim or less). On coarse-pointer devices an accessory key bar adds Esc, Tab, arrows, Home/End, PgUp/PgDn, Ctrl/Alt modifiers (sticky for the next typed character), ^C/^D/^Z and a clipboard paste button. Soft-keyboard autocorrect, autocapitalization and spellcheck are disabled for the terminal input.

Because this exposes a full shell on the Workshop OS host, keep the Web UI itself access-controlled (same rule as the CAD engine proxy above).
