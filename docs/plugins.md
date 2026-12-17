# Workshop Web OS Plugin & MCP Bridge Guide

Workshop Web OS v2 separates the **Workspace Shell** (Desktop Dockview layout, Mobile single-view navigation, persistent Antigravity and OpenCode AI sidebars, sandboxed Virtual File System, and live MCP Control Bridge) from individual **Plugins**.

Even the core views (`workshop`, `files`, `solidcraft`) are structured as plugins.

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
| `workshop.fs.tree` | `{ path?, depth? }` | List directory tree inside `workshop-data/` |
| `workshop.fs.read` | `{ path }` | Read a file (`content`, `etag`, `mime`, `binary`) |
| `workshop.fs.write` | `{ path, content, expected_etag? }` | Atomically write a file inside `workshop-data/` |
| `workshop.openFile` | `{ path, pluginId? }` | Open a sibling file in its registered plugin |
| `workshop.openPlugin` | `{ pluginId, params?, position? }` | Open or split another plugin panel |
| `workshop.notify` | `{ message, level? }` | Show a toast notification |
| `workshop.setContext` | `{ title?, filePath?, summary? }` | Publish active context to the AI sidebar |

When an agent calls `ui_call_plugin(plugin_id, action, params)`, the shell sends `{ jsonrpc: "2.0", id, method: action, params }` to the iframe and awaits `{ jsonrpc: "2.0", id, result }` (or `error`).

## 2. Connecting Agents to Control the Live UI

### Antigravity (`agy --hub`)

Register `scripts/workshop_mcp.py` in `~/.gemini/config/mcp_config.json` on the host running `agy --hub`:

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

### OpenCode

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

### Exposed MCP Tools

- `ui_get_state()` / `ui_list_clients()` / `ui_list_plugins()` — Inspect open tabs, active plugin/file, and connected desktop/mobile clients.
- `ui_open_plugin(plugin_id, params?, position?)` — Open or split any plugin (`right`, `left`, `bottom`).
- `ui_open_file(path, plugin_id?)` — Open any file from `workshop-data/` in its matching plugin.
- `ui_call_plugin(plugin_id, action, params?)` — Drive any plugin (`workshop`, `files`, `solidcraft`, or drop-in plugins).
- `solidcraft_call(action, params?)` — Live SolidCraft 3D CAD automation (`open_file`, `insert_file`, `save_file`, `execute`, `batch`, `inspect`, `commands`, `screenshot`).
- `ui_notify(message, level?)` — Show a toast notification in the browser.

## 3. SolidCraft Web Server Storage & CAD Import

The built-in `solidcraft` plugin embeds `/solidcraft/index.html` same-origin so both `window.solidcraft` (`document.import`, `document.export`, `document.saved`, `execute`, `inspect`, `ui.documents`, `ui.screenshot`) and SolidCraft Web's WASM file-drop VFS pipeline are available. JSON designs (`.sc.json` / JSON `.sc`) load and save directly via `document.import` / `document.export` against `/api/fs/*`, while `.step`, `.stp`, `.igs`, `.iges`, `.stl`, `.glb`, `.gltf`, `.3mf`, `.obj`, and binary `.sc` containers are streamed from `/api/fs/read?raw=true` into SolidCraft Web's native WASM importer.

## 4. Freely Swappable Sidebars

The Workshop Explorer, Antigravity and OpenCode sidebars can each dock on the **left or right**. Drag a sidebar header onto the drop zone of the opposite side to swap or dock together (tabs), click the swap icon in its header (Shift+click docks together), right-click a header for a placement menu, or use the buttons in the activity rail. Layout and widths persist in `localStorage` (`workshop_sidebar_layout_v1`). Sidebars are never unmounted when moved, so both agent iframes keep their sessions. MCP: `ui_swap_sidebars()` and `ui_move_sidebar(sidebar_id, side, swap?)`, where `sidebar_id` is `explorer`, `ai`, or `opencode`.
