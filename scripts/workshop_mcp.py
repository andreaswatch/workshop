#!/usr/bin/env python3
"""MCP server allowing Antigravity, OpenCode or any MCP client to inspect and control
the live Workshop Web OS UI and workspace.

Connects over loopback HTTP to the local Workshop Web UI backend (default http://127.0.0.1:8090)
and exposes the full local-agent capability set:
- live UI control (open plugins/files, plugin actions, SolidCraft CAD, screenshots),
- sandboxed file access to workshop-data and the Workshop OS repo (fs_* tools),
- Git status/diff/commit in the private data repository,
- host command execution (run_command), and
- workshop inventory, CAD file index and live Moonraker telemetry.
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
        "Full access to the user's Workshop Web OS, equivalent to a local coding agent. "
        "Call ui_get_state / ui_list_sessions first to see the live browser sessions, then use "
        "ui_open_plugin, ui_open_file, ui_call_plugin, or solidcraft_call to drive the UI live. "
        "Use the fs_* tools for workshop-data ('index.yaml', 'specs/...', 'projects/...') and "
        "@os/-prefixed paths for the Workshop OS repo; keep data/index.yaml synchronized when "
        "adding registry IDs. git_status/git_diff/git_commit operate on the private data repo "
        "(commit only when the user asks). run_command executes shell commands on the host - "
        "never restart services with systemctl (it blocks); use scripts/restart_services.sh. "
        "inventory_get, machine_telemetry and cad_list_files provide workshop knowledge."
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
    """List all connected Workshop Web OS browser sessions (named per device) with their latest state."""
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
        client_id: Optional target browser session by client_id or session name (defaults to the most recently active session).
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
        client_id: Optional target browser session by client_id or session name.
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
def ui_move_sidebar(
    sidebar_id: str,
    side: str,
    client_id: str | None = None,
) -> dict[str, Any]:
    """Move a sidebar to the left or right dock.

    Args:
        sidebar_id: 'explorer' (Workshop), 'ai' (Antigravity), or 'opencode' (OpenCode).
        side: 'left' or 'right'.
        client_id: Optional target browser session by client_id or session name.
    """
    return _bridge_call(
        "ui.move_sidebar",
        {"sidebar_id": sidebar_id, "side": side},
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
        client_id: Optional target browser session by client_id or session name.
    """
    return _bridge_call(
        "ui.notify",
        {"message": message, "level": level},
        client_id=client_id,
    )


@mcp.tool()
def inventory_get() -> dict[str, Any]:
    """Full workshop inventory from data/index.yaml merged with all spec files: machines, accessories, furniture, rooms, and projects (with tasks.md and file lists)."""
    return _http_json("GET", "/api/inventory")


@mcp.tool()
def machine_telemetry(machine_id: str | None = None) -> dict[str, Any]:
    """Live Moonraker telemetry (printer state, active file, toolheads, filament) for the configured 3D printer.

    Args:
        machine_id: Optional machine ID (e.g. 'M-001'); default: first Moonraker-enabled machine.
    """
    qs = f"?id={urllib.parse.quote(machine_id)}" if machine_id else ""
    return _http_json("GET", f"/api/snapmaker-live{qs}", timeout=10.0)


@mcp.tool()
def cad_list_files() -> dict[str, Any]:
    """List SolidCraft CAD and mesh files (.sc, .step, .stl, .glb, .3mf, .obj, ...) under workshop-data projects."""
    return _http_json("GET", "/api/cad-files")


@mcp.tool()
def fs_read(path: str, offset: int | None = None, limit: int | None = None) -> dict[str, Any]:
    """Read a file (text or metadata for binary) from workshop-data or the Workshop OS repo.

    Args:
        path: Wire path: data-relative (e.g. 'index.yaml', 'specs/machines/M-001.yaml') or '@os/'-prefixed (e.g. '@os/scripts/web_ui.py').
        offset: Optional first line to return (1-based) for large files.
        limit: Optional number of lines to return.
    """
    qs = f"?path={urllib.parse.quote(path)}"
    if offset is not None:
        qs += f"&offset={int(offset)}"
    if limit is not None:
        qs += f"&limit={int(limit)}"
    return _http_json("GET", f"/api/fs/read{qs}")


@mcp.tool()
def fs_write(
    path: str,
    content: str,
    expected_etag: str | None = None,
    create_parents: bool = True,
) -> dict[str, Any]:
    """Write a file atomically inside the sandbox (creates parent directories).

    Args:
        path: Wire path: data-relative or '@os/'-prefixed for the Workshop OS repo.
        content: Full file content (UTF-8 text).
        expected_etag: Optional concurrency guard from a previous fs_read.
        create_parents: Create missing parent directories (default True).
    """
    return _http_json(
        "PUT",
        "/api/fs/write",
        {
            "path": path,
            "content": content,
            "expected_etag": expected_etag,
            "create_parents": create_parents,
        },
    )


@mcp.tool()
def fs_tree(path: str = "", depth: int = 4, include_hidden: bool = False) -> dict[str, Any]:
    """Directory tree (depth-limited) of workshop-data or, with '@os/', the Workshop OS repo.

    Args:
        path: Optional directory wire path; default: workshop-data root.
        depth: Tree depth (1-10, default 4).
        include_hidden: Include hidden files (default False).
    """
    qs = (
        f"?path={urllib.parse.quote(path)}&depth={int(depth)}"
        f"&include_hidden={'true' if include_hidden else 'false'}"
    )
    return _http_json("GET", f"/api/fs/tree{qs}")


@mcp.tool()
def fs_search(
    pattern: str,
    path: str = "",
    include: str = "",
    max_results: int = 100,
) -> dict[str, Any]:
    """Grep-style regex content search across sandboxed files; returns path, line number and line text.

    Args:
        pattern: Regular expression to match per line.
        path: Optional directory/file wire path; default: workshop-data root.
        include: Optional comma-separated filename globs (e.g. '*.yaml,*.md').
        max_results: Cap on returned matches (1-500, default 100).
    """
    qs = (
        f"?pattern={urllib.parse.quote(pattern)}&path={urllib.parse.quote(path)}"
        f"&include={urllib.parse.quote(include)}&max_results={int(max_results)}"
    )
    return _http_json("GET", f"/api/fs/search{qs}", timeout=40.0)


@mcp.tool()
def fs_mkdir(path: str) -> dict[str, Any]:
    """Create a directory (including parents).

    Args:
        path: Wire path of the new directory.
    """
    return _http_json("POST", "/api/fs/mkdir", {"path": path})


@mcp.tool()
def fs_move(src: str, dst: str) -> dict[str, Any]:
    """Move or rename a file or directory within the same root (data or OS).

    Args:
        src: Source wire path.
        dst: Destination wire path (must not exist yet).
    """
    return _http_json("POST", "/api/fs/move", {"src": src, "dst": dst})


@mcp.tool()
def fs_delete(path: str) -> dict[str, Any]:
    """Delete a file or directory (recursively) inside the sandbox.

    Args:
        path: Wire path to delete.
    """
    return _http_json("DELETE", f"/api/fs/delete?path={urllib.parse.quote(path)}")


@mcp.tool()
def git_status() -> dict[str, Any]:
    """Git status of the private workshop-data repository (branch and changed paths)."""
    return _http_json("GET", "/api/fs/git/status")


@mcp.tool()
def git_diff(path: str | None = None) -> dict[str, Any]:
    """Uncommitted diff of the workshop-data repository, optionally limited to one path.

    Args:
        path: Optional path relative to workshop-data.
    """
    qs = f"?path={urllib.parse.quote(path)}" if path else ""
    return _http_json("GET", f"/api/fs/git/diff{qs}", timeout=30.0)


@mcp.tool()
def git_commit(message: str, paths: list[str] | None = None) -> dict[str, Any]:
    """Stage and commit in the workshop-data repository. Commit only when the user asks.

    Args:
        message: Commit message.
        paths: Optional paths to stage; default: all changes.
    """
    return _http_json(
        "POST",
        "/api/fs/git/commit",
        {"message": message, "paths": paths},
        timeout=30.0,
    )


@mcp.tool()
def run_command(command: str, cwd: str | None = None, timeout: float = 60.0) -> dict[str, Any]:
    """Run a shell command on the Workshop OS host with bash (same access as a local agent).

    Default cwd is the Workshop OS repo root; pass cwd='data' for the private data repo
    or an '@os/' path. Caution: never restart services with systemctl --user restart
    (it blocks the agent); use scripts/restart_services.sh [web|agents|all] instead.

    Args:
        command: Shell command line to execute.
        cwd: Optional working directory (wire path or 'data'); default: Workshop OS repo root.
        timeout: Seconds until the command is killed (default 60, max 600).
    """
    return _http_json(
        "POST",
        "/api/exec",
        {"command": command, "cwd": cwd, "timeout": timeout},
        timeout=min(float(timeout), 600.0) + 15.0,
    )


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
