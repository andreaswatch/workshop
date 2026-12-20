"""MCP Streamable HTTP endpoint for external agents.

Speaks JSON-RPC 2.0 over ``POST /mcp`` (MCP revisions 2025-06-18 / 2025-03-26 /
2024-11-05, stateless) and exposes the live Workshop UI bridge as MCP tools.
Authentication is a per-agent bearer token managed in the Web UI; tokens carry
the scopes ``read`` (inspect sessions/plugins) and ``control`` (drive the UI).
"""

from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from backend.bridge import BridgeHub
from backend.plugins import public_plugin_list
from backend.tokens import SCOPE_CONTROL, SCOPE_READ, TokenStore

SUPPORTED_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")
SERVER_INFO = {"name": "workshop-ui", "version": "2.0.0"}
INSTRUCTIONS = (
    "Controls the user's live Workshop Web OS browser sessions. The user refers to a "
    "browser session by its name (for example 'werkstatt-desktop' or 'tablet'): when the "
    "user names a session in their request, pass exactly that name as the tool's session "
    "argument. Without a session argument, the token's default session applies, else the "
    "most recently active session. Call ui_list_sessions to discover session names. "
    "Reading tools need the 'read' scope; tools that change the UI need the 'control' "
    "scope. A connected browser session is required for everything except "
    "ui_list_sessions and ui_list_plugins."
)

_SESSION_PROP = {
    "type": "string",
    "description": "Browser session by its name (or client_id), exactly as the user referred to it; default: the token's default session, else the most recently active session.",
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
        "Open a file from workshop-data in its registered plugin (e.g. .sc in SolidCraft, "
        ".yaml/.md/code in the Workshop editor).",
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


async def _call_tool(
    hub: BridgeHub,
    data_dir: Path,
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
            f"This token lacks the '{tool['_scope']}' scope required for '{name}'.",
            is_error=True,
        )
    session = _resolve_session(args, record)
    try:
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
        result = await _call_tool(hub, data_dir, name, args, scopes, record)
        return None if is_notification else _rpc_ok(req_id, result)

    if is_notification:
        return None
    return _rpc_err(req_id, -32601, f"Method not found: {method}")


def create_mcp_router(hub: BridgeHub, token_store: TokenStore, data_dir: Path) -> APIRouter:
    router = APIRouter(tags=["mcp"])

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
        response = await _handle_message(msg, hub, data_dir, record)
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
