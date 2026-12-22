"""MCP Streamable HTTP endpoint for external agents.

Speaks JSON-RPC 2.0 over ``POST /mcp`` (MCP revisions 2025-06-18 / 2025-03-26 /
2024-11-05, stateless) and exposes the full local-agent capability set to remote
MCP clients (Gemini/ChatGPT web, Claude, Copilot, ...):

- UI control through the live Workshop browser bridge (``ui_*``, ``solidcraft_call``),
- sandboxed file access to workshop-data and the Workshop OS repo (``fs_*``),
- data-repo Git operations (``git_status`` / ``git_diff`` / ``git_commit``),
- host command execution (``run_command``), and
- workshop inventory, CAD file index and live printer telemetry (read-only).

Authentication is a per-agent bearer token managed in the Web UI; tokens carry the
scopes ``read`` (inspect sessions/plugins/inventory), ``control`` (drive the UI),
``files`` (read/write sandboxed files and Git) and ``shell`` (run commands on the
host, exactly like a local agent).
"""

from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from backend.bridge import BridgeHub
from backend.exec_api import resolve_command_cwd, run_command_core
from backend.fs_api import (
    fs_delete_core,
    fs_mkdir_core,
    fs_move_core,
    fs_read_core,
    fs_search_core,
    fs_tree_core,
    fs_write_core,
    git_commit_core,
    git_diff_core,
    git_status_core,
)
from backend.inventory import build_inventory_payload, list_cad_files, query_snapmaker_live
from backend.plugins import public_plugin_list
from backend.tokens import SCOPE_CONTROL, SCOPE_FILES, SCOPE_READ, SCOPE_SHELL, TokenStore

SUPPORTED_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")
SERVER_INFO = {"name": "workshop-ui", "version": "2.1.0"}
INSTRUCTIONS = (
    "Full access to the user's Workshop Web OS, equivalent to what a local coding agent "
    "(opencode/Antigravity) can do. Capabilities: (1) drive the live browser UI through "
    "ui_* tools and solidcraft_call - the user refers to a browser session by its name "
    "(for example 'werkstatt-desktop' or 'tablet'); when the user names a session, pass "
    "exactly that name as the tool's session argument, else the token's default session, "
    "else the most recently active session (ui_list_sessions discovers names; a connected "
    "browser session is required only for the ui_* / solidcraft tools). (2) Read and write "
    "files with the fs_* tools: paths are relative to workshop-data (index.yaml, specs/, "
    "projects/, maintenance/, ...) or prefixed '@os/' for the Workshop OS repository "
    "(backend/, web/, scripts/, docs/). Keep data/index.yaml synchronized when adding "
    "IDs (M-xxx, A-xxx, F-xxx, R-xxx, P-xxx, W-xxx); assign sequential unique IDs. (3) Git "
    "in workshop-data via git_status/git_diff/git_commit - commit only when the user asks. "
    "(4) run_command executes a shell command on the host (scope 'shell'): the default "
    "cwd is the Workshop OS repo root; use 'data/' for the private data repo. Never "
    "restart services with systemctl (it blocks); use scripts/restart_services.sh instead. "
    "(5) Read-only helpers: inventory_get (machines/accessories/furniture/rooms/projects), "
    "machine_telemetry (live Moonraker printer state), cad_list_files (CAD/mesh index). "
    "Scopes: read = inspect, control = change the UI, files = fs_*/git_* tools, "
    "shell = run_command."
)

_SESSION_PROP = {
    "type": "string",
    "description": "Browser session by its name (or client_id), exactly as the user referred to it; default: the token's default session, else the most recently active session.",
}

_PATH_PROP = {
    "type": "string",
    "description": "Wire path: relative to workshop-data (e.g. 'index.yaml', 'specs/machines/M-001-snapmaker.yaml') or '@os/'-prefixed for the Workshop OS repo (e.g. '@os/scripts/web_ui.py').",
}


def _tool(
    name: str,
    description: str,
    properties: dict[str, Any] | None = None,
    required: tuple[str, ...] = (),
    scope: str = SCOPE_READ,
) -> dict[str, Any]:
    return {
        "name": name,
        "description": description,
        "inputSchema": {
            "type": "object",
            "properties": properties or {},
            "required": list(required),
        },
        "_scope": scope,
    }


TOOLS: list[dict[str, Any]] = [
    # ---- live UI control (browser bridge) -----------------------------------
    _tool(
        "ui_list_sessions",
        "List all connected Workshop Web OS browser sessions with their name, device, "
        "client_id and latest UI state.",
    ),
    _tool(
        "ui_get_state",
        "Return the live UI state of a browser session: device mode, active plugin, active "
        "file, open panels and sidebar layout.",
        {"session": _SESSION_PROP},
    ),
    _tool(
        "ui_list_plugins",
        "List installed Workshop plugins (built-in and drop-in) with file extensions and "
        "agent actions.",
    ),
    _tool(
        "ui_open_plugin",
        "Open or focus a plugin in the live browser UI.",
        {
            "plugin_id": {"type": "string", "description": "Plugin id, e.g. 'workshop', 'solidcraft' ('files' aliases to 'workshop')."},
            "params": {"type": "object", "description": "Optional initial plugin parameters."},
            "position": {"type": "string", "enum": ["active", "right", "left", "bottom"], "description": "Optional desktop placement."},
            "session": _SESSION_PROP,
        },
        required=("plugin_id",),
        scope=SCOPE_CONTROL,
    ),
    _tool(
        "ui_open_file",
        "Open a file from workshop-data in its registered plugin in the browser (e.g. .sc in "
        "SolidCraft, .yaml/.md/code in the Workshop editor).",
        {
            "path": {"type": "string", "description": "Path relative to workshop-data."},
            "plugin_id": {"type": "string", "description": "Optional explicit plugin override."},
            "session": _SESSION_PROP,
        },
        required=("path",),
        scope=SCOPE_CONTROL,
    ),
    _tool(
        "ui_focus_panel",
        "Focus an existing panel/tab by panel_id.",
        {"panel_id": {"type": "string"}, "session": _SESSION_PROP},
        required=("panel_id",),
        scope=SCOPE_CONTROL,
    ),
    _tool(
        "ui_close_panel",
        "Close an open panel/tab by panel_id.",
        {"panel_id": {"type": "string"}, "session": _SESSION_PROP},
        required=("panel_id",),
        scope=SCOPE_CONTROL,
    ),
    _tool(
        "ui_call_plugin",
        "Invoke a named action registered by a plugin (see ui_list_plugins for actions).",
        {
            "plugin_id": {"type": "string"},
            "action": {"type": "string"},
            "params": {"type": "object"},
            "session": _SESSION_PROP,
        },
        required=("plugin_id", "action"),
        scope=SCOPE_CONTROL,
    ),
    _tool(
        "solidcraft_call",
        "Drive the embedded SolidCraft 3D CAD plugin: open_file, insert_file, save_file, "
        "execute, request, batch, inspect, commands, screenshot.",
        {
            "action": {"type": "string"},
            "params": {"type": "object"},
            "session": _SESSION_PROP,
        },
        required=("action",),
        scope=SCOPE_CONTROL,
    ),
    _tool(
        "ui_move_sidebar",
        "Move a sidebar ('explorer', 'ai', 'opencode') to the left or right dock.",
        {
            "sidebar_id": {"type": "string", "enum": ["explorer", "ai", "opencode"]},
            "side": {"type": "string", "enum": ["left", "right"]},
            "session": _SESSION_PROP,
        },
        required=("sidebar_id", "side"),
        scope=SCOPE_CONTROL,
    ),
    _tool(
        "ui_notify",
        "Show a non-blocking toast notification inside the Workshop UI.",
        {
            "message": {"type": "string"},
            "level": {"type": "string", "enum": ["info", "success", "warning", "error"]},
            "session": _SESSION_PROP,
        },
        required=("message",),
        scope=SCOPE_CONTROL,
    ),
    # ---- workshop knowledge (read-only) -------------------------------------
    _tool(
        "inventory_get",
        "Full workshop inventory from data/index.yaml merged with all spec files: machines, "
        "accessories, furniture, rooms, and projects (with tasks.md and file lists). Use this "
        "to resolve IDs (M-xxx, A-xxx, F-xxx, R-xxx, P-xxx) before touching specs.",
    ),
    _tool(
        "machine_telemetry",
        "Live Moonraker telemetry (printer state, active file, toolheads, filament) for the "
        "configured 3D printer; falls back with an error if the printer is offline.",
        {
            "machine_id": {"type": "string", "description": "Optional machine ID (e.g. 'M-001'); default: first Moonraker-enabled machine."},
        },
    ),
    _tool(
        "cad_list_files",
        "List SolidCraft CAD and mesh files (.sc, .step, .stl, .glb, .3mf, .obj, ...) under "
        "workshop-data projects.",
    ),
    # ---- sandboxed filesystem (workshop-data + Workshop OS repo) -----------
    _tool(
        "fs_read",
        "Read a file (text or metadata for binary). Optional offset/limit return a 1-based "
        "line slice for large files.",
        {
            "path": _PATH_PROP,
            "offset": {"type": "integer", "minimum": 1, "description": "First line to return (1-based)."},
            "limit": {"type": "integer", "minimum": 1, "description": "Number of lines to return."},
        },
        required=("path",),
        scope=SCOPE_FILES,
    ),
    _tool(
        "fs_write",
        "Write a file atomically (creates parent directories). Pass expected_etag from a "
        "previous fs_read to detect concurrent edits. Remember to keep data/index.yaml in "
        "sync when adding or renaming registry entries.",
        {
            "path": _PATH_PROP,
            "content": {"type": "string"},
            "expected_etag": {"type": "string", "description": "Optional concurrency guard from fs_read."},
            "create_parents": {"type": "boolean", "default": True},
        },
        required=("path", "content"),
        scope=SCOPE_FILES,
    ),
    _tool(
        "fs_tree",
        "Directory tree (depth-limited) of workshop-data or, with '@os/', the Workshop OS repo.",
        {
            "path": {**_PATH_PROP, "description": "Optional directory; default: workshop-data root."},
            "depth": {"type": "integer", "minimum": 1, "maximum": 10, "default": 4},
            "include_hidden": {"type": "boolean", "default": False},
        },
        scope=SCOPE_FILES,
    ),
    _tool(
        "fs_search",
        "Grep-style regex content search across sandboxed files; returns path, line number "
        "and line text.",
        {
            "pattern": {"type": "string", "description": "Regular expression."},
            "path": {**_PATH_PROP, "description": "Optional directory or file to search; default: workshop-data root."},
            "include": {"type": "string", "description": "Optional comma-separated filename globs (e.g. '*.yaml,*.md')."},
            "max_results": {"type": "integer", "minimum": 1, "maximum": 500, "default": 100},
        },
        required=("pattern",),
        scope=SCOPE_FILES,
    ),
    _tool(
        "fs_mkdir",
        "Create a directory (including parents).",
        {"path": _PATH_PROP},
        required=("path",),
        scope=SCOPE_FILES,
    ),
    _tool(
        "fs_move",
        "Move or rename a file or directory within the same root (data or OS).",
        {
            "src": _PATH_PROP,
            "dst": _PATH_PROP,
        },
        required=("src", "dst"),
        scope=SCOPE_FILES,
    ),
    _tool(
        "fs_delete",
        "Delete a file or directory (recursively) inside the sandbox.",
        {"path": _PATH_PROP},
        required=("path",),
        scope=SCOPE_FILES,
    ),
    # ---- Git in the private data repository ----------------------------------
    _tool(
        "git_status",
        "Git status of the private workshop-data repository (branch and changed paths).",
        scope=SCOPE_FILES,
    ),
    _tool(
        "git_diff",
        "Uncommitted diff of the workshop-data repository, optionally limited to one path.",
        {"path": {"type": "string", "description": "Optional path relative to workshop-data."}},
        scope=SCOPE_FILES,
    ),
    _tool(
        "git_commit",
        "Stage and commit in the workshop-data repository. Commit only when the user asks.",
        {
            "message": {"type": "string"},
            "paths": {"type": "array", "items": {"type": "string"}, "description": "Optional paths to stage; default: all changes."},
        },
        required=("message",),
        scope=SCOPE_FILES,
    ),
    # ---- host shell ----------------------------------------------------------
    _tool(
        "run_command",
        "Run a shell command on the Workshop OS host with bash, capturing stdout/stderr and "
        "the exit code - the same access a local coding agent has. Default cwd is the "
        "Workshop OS repo root; pass cwd='data' for the private data repo or an '@os/' path. "
        "Caution: never restart services with systemctl --user restart (it blocks the "
        "agent); use scripts/restart_services.sh [web|agents|all] instead.",
        {
            "command": {"type": "string"},
            "cwd": {"type": "string", "description": "Optional working directory (wire path or 'data'); default: Workshop OS repo root."},
            "timeout": {"type": "number", "minimum": 1, "maximum": 600, "default": 60, "description": "Seconds until the command is killed."},
        },
        required=("command",),
        scope=SCOPE_SHELL,
    ),
]

TOOLS_BY_NAME = {t["name"]: t for t in TOOLS}


def _public_tool(tool: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in tool.items() if not k.startswith("_")}


def _rpc_ok(req_id: Any, result: Any) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _rpc_err(req_id: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "error": {"code": code, "message": message}}


def _tool_result(payload: Any, *, is_error: bool = False) -> dict[str, Any]:
    text = payload if isinstance(payload, str) else json.dumps(payload, indent=2, ensure_ascii=False)
    return {"content": [{"type": "text", "text": text}], "isError": is_error}


def _bearer_token(request: Request) -> str:
    auth = request.headers.get("authorization", "")
    scheme, _, value = auth.partition(" ")
    value = value.strip()
    if scheme.lower() == "bearer" and value:
        return value
    if scheme.lower() == "basic" and value:
        # Basic auth fallback for clients that only offer username/password fields:
        # the password is the agent token (username is ignored).
        try:
            decoded = base64.b64decode(value).decode("utf-8")
        except Exception:
            return ""
        return decoded.partition(":")[2].strip()
    return request.headers.get("x-api-key", "").strip()


def _cors_headers() -> dict[str, str]:
    return {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, X-API-Key, MCP-Protocol-Version, Mcp-Session-Id",
    }


def _resolve_session(args: dict[str, Any], record: dict[str, Any]) -> str | None:
    """Session preference: explicit tool argument > token default > most recent."""
    explicit = str(args.get("session") or "").strip()
    if explicit:
        return explicit
    return str(record.get("default_session") or "").strip() or None


def _opt_int(args: dict[str, Any], key: str) -> int | None:
    value = args.get(key)
    if value is None:
        return None
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed >= 1 else None


async def _notify_fs(on_fs_change, event: str, path: str) -> None:
    if on_fs_change is not None:
        await on_fs_change({"event": event, "path": path})


async def _call_tool(
    hub: BridgeHub,
    data_dir: Path,
    repo_root: Path,
    on_fs_change,
    name: str,
    args: dict[str, Any],
    scopes: list[str],
    record: dict[str, Any],
) -> dict[str, Any]:
    tool = TOOLS_BY_NAME.get(name)
    if tool is None:
        return _tool_result(f"Unknown tool '{name}'", is_error=True)
    if tool["_scope"] not in scopes:
        return _tool_result(
            f"ACCESS DENIED: this agent token does not have the '{tool['_scope']}' scope, so '{name}' "
            f"is not permitted. Nothing was changed. The operator can grant the missing scope to this "
            f"token in the Workshop Web UI (Home tab -> External Agents & MCP Access -> token scopes), "
            f"or create a new token with all scopes. Tell the user about this limitation.",
            is_error=True,
        )
    session = _resolve_session(args, record)
    try:
        # ---- workshop knowledge (no browser session required) ----
        if name == "inventory_get":
            return _tool_result(await asyncio.to_thread(build_inventory_payload, data_dir))
        if name == "machine_telemetry":
            if query_snapmaker_live is None:
                return _tool_result("snapmaker_live module unavailable on the host", is_error=True)
            machine_id = str(args.get("machine_id") or "").strip() or None
            try:
                live = await asyncio.to_thread(
                    query_snapmaker_live, None, data_dir=data_dir, machine_id=machine_id
                )
                return _tool_result({"online": True, "live": live})
            except Exception as exc:
                return _tool_result({"online": False, "error": str(exc)})
        if name == "cad_list_files":
            return _tool_result({"files": await asyncio.to_thread(list_cad_files, data_dir)})

        # ---- sandboxed filesystem (no browser session required) ----
        if name == "fs_read":
            result = await asyncio.to_thread(
                fs_read_core,
                data_dir,
                repo_root,
                str(args.get("path") or ""),
                offset=_opt_int(args, "offset"),
                limit=_opt_int(args, "limit"),
            )
            return _tool_result(result)
        if name == "fs_write":
            content = args.get("content")
            if not isinstance(content, str):
                return _tool_result("fs_write: 'content' must be a string", is_error=True)
            result = await asyncio.to_thread(
                fs_write_core,
                data_dir,
                repo_root,
                str(args.get("path") or ""),
                content,
                expected_etag=str(args["expected_etag"]) if args.get("expected_etag") else None,
                create_parents=bool(args.get("create_parents", True)),
            )
            await _notify_fs(on_fs_change, "write", result["path"])
            return _tool_result(result)
        if name == "fs_tree":
            result = await asyncio.to_thread(
                fs_tree_core,
                data_dir,
                repo_root,
                str(args.get("path") or ""),
                depth=min(max(_opt_int(args, "depth") or 4, 1), 10),
                include_hidden=bool(args.get("include_hidden", False)),
            )
            return _tool_result(result)
        if name == "fs_search":
            result = await asyncio.to_thread(
                fs_search_core,
                data_dir,
                repo_root,
                str(args.get("path") or ""),
                str(args.get("pattern") or ""),
                include=str(args.get("include") or ""),
                max_results=_opt_int(args, "max_results") or 100,
            )
            return _tool_result(result)
        if name == "fs_mkdir":
            result = await asyncio.to_thread(fs_mkdir_core, data_dir, repo_root, str(args.get("path") or ""))
            await _notify_fs(on_fs_change, "mkdir", result["path"])
            return _tool_result(result)
        if name == "fs_move":
            result = await asyncio.to_thread(
                fs_move_core,
                data_dir,
                repo_root,
                str(args.get("src") or ""),
                str(args.get("dst") or ""),
            )
            await _notify_fs(on_fs_change, "move", result["dst"])
            return _tool_result(result)
        if name == "fs_delete":
            result = await asyncio.to_thread(fs_delete_core, data_dir, repo_root, str(args.get("path") or ""))
            await _notify_fs(on_fs_change, "delete", result["path"])
            return _tool_result(result)
        if name == "git_status":
            return _tool_result(await asyncio.to_thread(git_status_core, data_dir))
        if name == "git_diff":
            diff_path = args.get("path")
            result = await asyncio.to_thread(
                git_diff_core, data_dir, str(diff_path) if diff_path else None
            )
            return _tool_result(result)
        if name == "git_commit":
            paths = args.get("paths")
            result = await asyncio.to_thread(
                git_commit_core,
                data_dir,
                str(args.get("message") or ""),
                [str(p) for p in paths] if isinstance(paths, list) else None,
            )
            await _notify_fs(on_fs_change, "git", "")
            return _tool_result(result)

        # ---- host shell (no browser session required) ----
        if name == "run_command":
            cwd = await asyncio.to_thread(
                resolve_command_cwd, data_dir, repo_root, str(args.get("cwd") or "")
            )
            try:
                result = await asyncio.to_thread(
                    run_command_core,
                    str(args.get("command") or ""),
                    cwd=cwd,
                    timeout=float(args.get("timeout") or 60.0),
                )
            except (TypeError, ValueError):
                return _tool_result("run_command: invalid timeout", is_error=True)
            if result["returncode"] != 0:
                return _tool_result(result, is_error=True)
            return _tool_result(result)

        # ---- live UI control (browser bridge) ----
        if name == "ui_list_sessions":
            return _tool_result({"sessions": hub.list_clients()})
        if name == "ui_get_state":
            return _tool_result(hub.pick_client(session).summary())
        if name == "ui_list_plugins":
            return _tool_result({"plugins": public_plugin_list(data_dir)})
        if name == "ui_open_plugin":
            result = await hub.call(
                "ui.open_plugin",
                {"plugin_id": args.get("plugin_id"), "params": args.get("params") or {}, "position": args.get("position")},
                client_id=session,
            )
        elif name == "ui_open_file":
            result = await hub.call(
                "ui.open_file",
                {"path": args.get("path"), "plugin_id": args.get("plugin_id")},
                client_id=session,
            )
        elif name == "ui_focus_panel":
            result = await hub.call("ui.focus_panel", {"panel_id": args.get("panel_id")}, client_id=session)
        elif name == "ui_close_panel":
            result = await hub.call("ui.close_panel", {"panel_id": args.get("panel_id")}, client_id=session)
        elif name == "ui_call_plugin":
            result = await hub.call(
                "plugin.call",
                {"plugin_id": args.get("plugin_id"), "action": args.get("action"), "params": args.get("params") or {}},
                client_id=session,
                timeout=30.0,
            )
        elif name == "solidcraft_call":
            result = await hub.call(
                "plugin.call",
                {"plugin_id": "solidcraft", "action": args.get("action"), "params": args.get("params") or {}},
                client_id=session,
                timeout=35.0,
            )
        elif name == "ui_move_sidebar":
            result = await hub.call(
                "ui.move_sidebar",
                {"sidebar_id": args.get("sidebar_id"), "side": args.get("side")},
                client_id=session,
            )
        elif name == "ui_notify":
            result = await hub.call(
                "ui.notify",
                {"message": args.get("message"), "level": args.get("level") or "info"},
                client_id=session,
            )
        else:  # pragma: no cover - every tool is handled above
            return _tool_result(f"Tool '{name}' is not implemented", is_error=True)
        return _tool_result(result)
    except HTTPException as exc:
        return _tool_result(f"HTTP {exc.status_code}: {exc.detail}", is_error=True)
    except Exception as exc:
        return _tool_result(f"{type(exc).__name__}: {exc}", is_error=True)


async def _handle_message(
    msg: Any,
    hub: BridgeHub,
    data_dir: Path,
    repo_root: Path,
    on_fs_change,
    record: dict[str, Any],
) -> dict[str, Any] | None:
    scopes = list(record.get("scopes") or [])
    token_name = str(record.get("name") or "")
    if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or "method" not in msg:
        return _rpc_err(msg.get("id") if isinstance(msg, dict) else None, -32600, "Invalid Request")
    req_id = msg.get("id")
    is_notification = "id" not in msg
    method = str(msg.get("method"))
    params = msg.get("params") or {}
    if not isinstance(params, dict):
        params = {}

    if method == "initialize":
        requested = str(params.get("protocolVersion") or "")
        version = requested if requested in SUPPORTED_VERSIONS else SUPPORTED_VERSIONS[0]
        result = {
            "protocolVersion": version,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": SERVER_INFO,
            "instructions": f"{INSTRUCTIONS} Authenticated as agent '{token_name}' with scopes: {', '.join(scopes)}.",
        }
        return None if is_notification else _rpc_ok(req_id, result)

    if method in ("notifications/initialized", "notifications/cancelled"):
        return None

    if method == "ping":
        return None if is_notification else _rpc_ok(req_id, {})

    if method == "tools/list":
        visible = [_public_tool(t) for t in TOOLS if t["_scope"] in scopes]
        return None if is_notification else _rpc_ok(req_id, {"tools": visible})

    if method == "tools/call":
        name = str(params.get("name") or "")
        args = params.get("arguments") or {}
        if not isinstance(args, dict):
            return _rpc_err(req_id, -32602, "arguments must be an object")
        result = await _call_tool(hub, data_dir, repo_root, on_fs_change, name, args, scopes, record)
        return None if is_notification else _rpc_ok(req_id, result)

    if is_notification:
        return None
    return _rpc_err(req_id, -32601, f"Method not found: {method}")


def create_mcp_router(
    hub: BridgeHub,
    token_store: TokenStore,
    data_dir: Path,
    repo_root: Path | None = None,
    on_fs_change=None,
) -> APIRouter:
    router = APIRouter(tags=["mcp"])
    resolved_repo_root = (repo_root or Path(__file__).resolve().parent.parent).resolve()

    async def _serve_mcp(request: Request, path_token: str = "") -> Response:
        header_token = _bearer_token(request)
        token = header_token or path_token
        record = token_store.verify(token)
        if record is None:
            return JSONResponse(
                status_code=401,
                content=_rpc_err(None, -32001, "Unauthorized: missing or invalid bearer token"),
                headers={"WWW-Authenticate": 'Bearer realm="workshop-mcp"', **_cors_headers()},
            )
        try:
            msg = json.loads(await request.body() or b"null")
        except json.JSONDecodeError:
            return JSONResponse(
                status_code=400,
                content=_rpc_err(None, -32700, "Parse error"),
                headers=_cors_headers(),
            )
        if isinstance(msg, list):
            return JSONResponse(
                status_code=400,
                content=_rpc_err(None, -32600, "Batch requests are not supported"),
                headers=_cors_headers(),
            )
        response = await _handle_message(msg, hub, data_dir, resolved_repo_root, on_fs_change, record)
        if response is None:
            return Response(status_code=202, headers=_cors_headers())
        accept = request.headers.get("accept", "")
        if "text/event-stream" in accept and "application/json" not in accept:
            body = f"event: message\ndata: {json.dumps(response, ensure_ascii=False)}\n\n"
            return Response(
                status_code=200,
                content=body,
                media_type="text/event-stream",
                headers={"Cache-Control": "no-store", **_cors_headers()},
            )
        return JSONResponse(content=response, headers={"Cache-Control": "no-store", **_cors_headers()})

    @router.options("/mcp")
    @router.options("/mcp/{path_token}")
    async def mcp_options() -> Response:
        return Response(status_code=204, headers=_cors_headers())

    @router.post("/mcp")
    async def mcp_post(request: Request) -> Response:
        return await _serve_mcp(request)

    @router.post("/mcp/{path_token}")
    async def mcp_post_token(request: Request, path_token: str) -> Response:
        """Capability-URL variant for clients that cannot send headers (web chat connectors)."""
        return await _serve_mcp(request, path_token=path_token)

    @router.get("/mcp")
    @router.get("/mcp/{path_token}")
    async def mcp_get() -> Response:
        return Response(
            status_code=405,
            content=b"Use POST for the stateless MCP endpoint",
            media_type="text/plain",
            headers={"Allow": "POST, OPTIONS"},
        )

    @router.delete("/mcp")
    @router.delete("/mcp/{path_token}")
    async def mcp_delete() -> Response:
        return Response(status_code=405, headers={"Allow": "POST, OPTIONS"})

    return router
