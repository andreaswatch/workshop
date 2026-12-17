#!/usr/bin/env python3
"""MCP server allowing Antigravity or OpenCode to inspect and control the live Workshop Web OS UI.

Connects over loopback HTTP to the local Workshop Web UI backend (default http://127.0.0.1:8090)
and exposes tools to inspect open panels, switch plugins, open files from workshop-data,
invoke plugin actions (Workshop Navigator, Files/Editor, SolidCraft 3D CAD, drop-in plugins),
and capture SolidCraft viewport screenshots.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

try:
    from mcp.server.mcpserver import MCPServer as _MCPServerCls
except ImportError:
    from mcp.server.fastmcp import FastMCP as _MCPServerCls  # type: ignore[no-redef]

WORKSHOP_UI_URL = os.environ.get("WORKSHOP_UI_URL", "http://127.0.0.1:8090").rstrip("/")

mcp = _MCPServerCls(
    "workshop-ui",
    instructions=(
        "Controls the user's live Workshop Web OS browser session. "
        "Call ui_get_state first to see which plugins, panels, and files are currently open, "
        "then use ui_open_plugin, ui_open_file, ui_call_plugin, or solidcraft_call to drive the UI live."
    ),
)


def _http_json(method: str, path: str, body: dict[str, Any] | None = None, timeout: float = 25.0) -> Any:
    url = f"{WORKSHOP_UI_URL}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(detail)
            detail = parsed.get("detail") or parsed.get("error") or detail
        except Exception:
            pass
        raise RuntimeError(f"Workshop UI bridge HTTP {exc.code}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(
            f"Cannot reach Workshop Web UI backend at {WORKSHOP_UI_URL} ({exc.reason}). "
            "Ensure workshop-web is running."
        ) from exc


def _bridge_call(
    method: str,
    params: dict[str, Any] | None = None,
    client_id: str | None = None,
    timeout: float = 20.0,
) -> dict[str, Any]:
    return _http_json(
        "POST",
        "/api/bridge/call",
        {
            "method": method,
            "params": params or {},
            "client_id": client_id,
            "timeout": timeout,
        },
        timeout=timeout + 5.0,
    )


@mcp.tool()
def ui_list_clients() -> dict[str, Any]:
    """List all connected Workshop Web OS browser sessions (desktop and mobile) with their latest state."""
    return _http_json("GET", "/api/bridge/clients")


@mcp.tool()
def ui_get_state(client_id: str | None = None) -> dict[str, Any]:
    """Return the live UI state of the active browser session: device mode, active plugin, active file, open Dockview panels, and available plugin actions."""
    qs = f"?client_id={urllib.parse.quote(client_id)}" if client_id else ""
    return _http_json("GET", f"/api/bridge/state{qs}")


@mcp.tool()
def ui_list_plugins() -> dict[str, Any]:
    """List all installed Workshop Web OS plugins (built-in and drop-in) with their file extensions and agent actions."""
    return _http_json("GET", "/api/plugins")


@mcp.tool()
def ui_open_plugin(
    plugin_id: str,
    params: dict[str, Any] | None = None,
    position: str | None = None,
    client_id: str | None = None,
) -> dict[str, Any]:
    """Open or focus a plugin in the live browser UI.

    Args:
        plugin_id: Plugin identifier (e.g. 'workshop', 'solidcraft', or a drop-in plugin ID; 'files' aliases to 'workshop').
        params: Optional initial parameters passed to the plugin.
        position: Optional desktop Dockview placement ('active', 'right', 'left', 'bottom').
        client_id: Optional target browser client_id (defaults to the most recently active client).
    """
    return _bridge_call(
        "ui.open_plugin",
        {"plugin_id": plugin_id, "params": params or {}, "position": position},
        client_id=client_id,
    )


@mcp.tool()
def ui_open_file(
    path: str,
    plugin_id: str | None = None,
    client_id: str | None = None,
) -> dict[str, Any]:
    """Open a file from workshop-data in its registered plugin (e.g. .sc in SolidCraft, .yaml/.md/code in Workshop).

    Args:
        path: Path relative to workshop-data (e.g. 'projects/P-004-cnc-controller/CNC_Speed_Console_ESP32OnPCB.sc').
        plugin_id: Optional explicit plugin override (defaults to file extension routing).
        client_id: Optional target browser client_id.
    """
    return _bridge_call(
        "ui.open_file",
        {"path": path, "plugin_id": plugin_id},
        client_id=client_id,
    )


@mcp.tool()
def ui_focus_panel(panel_id: str, client_id: str | None = None) -> dict[str, Any]:
    """Focus an existing panel/tab by panel_id."""
    return _bridge_call("ui.focus_panel", {"panel_id": panel_id}, client_id=client_id)


@mcp.tool()
def ui_close_panel(panel_id: str, client_id: str | None = None) -> dict[str, Any]:
    """Close an open panel/tab by panel_id."""
    return _bridge_call("ui.close_panel", {"panel_id": panel_id}, client_id=client_id)


@mcp.tool()
def ui_call_plugin(
    plugin_id: str,
    action: str,
    params: dict[str, Any] | None = None,
    client_id: str | None = None,
) -> dict[str, Any]:
    """Invoke a named action registered by a plugin.

    Examples:
      - plugin_id='workshop', action='set_section', params={'section': 'machines'}
      - plugin_id='workshop', action='open_project', params={'id': 'P-004'}
      - plugin_id='workshop', action='open_item', params={'id': 'M-001'}
      - plugin_id='workshop', action='open_file', params={'path': 'index.yaml'}
      - plugin_id='solidcraft', action='execute', params={'command': 'solid.box', 'params': {'length': 30, 'width': 20, 'height': 10}}
    """
    return _bridge_call(
        "plugin.call",
        {"plugin_id": plugin_id, "action": action, "params": params or {}},
        client_id=client_id,
        timeout=30.0,
    )


@mcp.tool()
def solidcraft_call(
    action: str,
    params: dict[str, Any] | None = None,
    client_id: str | None = None,
) -> dict[str, Any]:
    """Drive the embedded SolidCraft 3D CAD Web plugin live in the user's browser.

    Supported actions:
      - open_file: {path} — load a .sc or .sc.json design from workshop-data
      - save_file: {path?} — export current design and write back to workshop-data
      - execute: {command, params?} — run any SolidCraft CAD engine command
      - request: {method, params?} — run any SolidCraft Browser API control method
      - batch: {steps} — run an atomic engine.batch sequence
      - inspect: {measure?: true} — inspect active document and measurements
      - commands: {} — list all available CAD commands and schemas
      - screenshot: {} — capture current viewport frame
    """
    return _bridge_call(
        "plugin.call",
        {"plugin_id": "solidcraft", "action": action, "params": params or {}},
        client_id=client_id,
        timeout=35.0,
    )


@mcp.tool()
def ui_swap_sidebars(client_id: str | None = None) -> dict[str, Any]:
    """Swap the left and right sidebar docks (e.g. Workshop Explorer <-> Antigravity/OpenCode) in the live UI."""
    return _bridge_call("ui.swap_sidebars", {}, client_id=client_id)


@mcp.tool()
def ui_move_sidebar(
    sidebar_id: str,
    side: str,
    swap: bool = False,
    client_id: str | None = None,
) -> dict[str, Any]:
    """Move a sidebar to the left or right dock.

    Args:
        sidebar_id: 'explorer' (Workshop), 'ai' (Antigravity), or 'opencode' (OpenCode).
        side: 'left' or 'right'.
        swap: If true, swap with the sidebar on the opposite side instead of docking together as tabs.
        client_id: Optional target browser client_id.
    """
    return _bridge_call(
        "ui.move_sidebar",
        {"sidebar_id": sidebar_id, "side": side, "swap": swap},
        client_id=client_id,
    )


@mcp.tool()
def ui_notify(
    message: str,
    level: str = "info",
    client_id: str | None = None,
) -> dict[str, Any]:
    """Show a non-blocking toast notification inside the Workshop Web OS UI.

    Args:
        message: Notification message text.
        level: One of 'info', 'success', 'warning', 'error'.
        client_id: Optional target browser client_id.
    """
    return _bridge_call(
        "ui.notify",
        {"message": message, "level": level},
        client_id=client_id,
    )


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
