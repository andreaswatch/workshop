"""Plugin registry and discovery for built-in and drop-in Workshop plugins."""

from __future__ import annotations

import json
import mimetypes
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

REPO_ROOT = Path(__file__).resolve().parent.parent

BUILTIN_PLUGINS: list[dict[str, Any]] = [
    {
        "id": "openwebui",
        "name": "Open WebUI",
        "shortName": "Open WebUI",
        "description": "Full Open WebUI workspace (chat history, folders, image uploads, forks, and containerized `agy acp` + `opencode acp` via Open Terminal) embedded next to your Workshop sidebar.",
        "icon": "message-square",
        "kind": "builtin",
        "singleton": True,
        "order": 4,
        "fileExtensions": [],
        "permissions": [],
        "agentActions": [
            {"name": "focus", "description": "Focus the embedded Open WebUI tab"},
        ],
    },
    {
        "id": "acp",
        "name": "AI Chat (ACP)",
        "shortName": "AI Chat",
        "description": "Native chat workbench for Antigravity (`agy acp`) and OpenCode (`opencode acp`) using your existing subscriptions.",
        "icon": "sparkles",
        "kind": "builtin",
        "singleton": True,
        "order": 5,
        "fileExtensions": [],
        "permissions": ["shell", "fs:read", "fs:write"],
        "agentActions": [
            {"name": "focus", "description": "Focus the native ACP AI Chat tab"},
        ],
    },
    {
        "id": "workshop",
        "name": "Workshop Editor",
        "shortName": "Workshop",
        "description": "Editor tabs for projects, machines, parts, furniture, rooms, files, and YAML/code editing.",
        "icon": "wrench",
        "kind": "builtin",
        "singleton": False,
        "order": 10,
        "fileExtensions": [
            ".yaml", ".yml", ".md", ".txt", ".json", ".toml", ".py", ".js", ".ts",
            ".tsx", ".css", ".html", ".sh", ".svg", ".csv", ".gcode", ".nc", ".log",
            ".png", ".jpg", ".jpeg", ".gif", ".webp",
        ],
        "permissions": ["inventory:read", "fs:read", "fs:write", "git"],
        "agentActions": [
            {"name": "set_section", "description": "Switch section: projects, machines, accessories, furniture, rooms"},
            {"name": "search", "description": "Set search query string across workshop items and files"},
            {"name": "filter", "description": "Filter accessories by status or domain"},
            {"name": "open_item", "description": "Open item detail view by ID (e.g. M-001, A-020, F-001, R-001, P-004)"},
            {"name": "open_project", "description": "Focus a specific project by ID (e.g. P-004)"},
            {"name": "open_file", "description": "Open a file path in the unified explorer/editor (prefix @os/ for Workshop OS repo files, e.g. @os/backend/fs_api.py)"},
            {"name": "save_file", "description": "Save the currently edited file or YAML item"},
            {"name": "reload_file", "description": "Reload active file from disk"},
            {"name": "reveal_dir", "description": "Expand and focus a directory in the explorer tree"},
            {"name": "set_view_mode", "description": "Switch right pane mode: view, item-yaml, or source"},
            {"name": "refresh", "description": "Reload inventory, file tree, and Git status from disk"},
            {"name": "refresh_tree", "description": "Refresh file tree and Git status"},
        ],
    },
    {
        "id": "terminal",
        "name": "Terminal",
        "shortName": "Terminal",
        "description": "Interactive OS shell in an editor tab, backed by a local PTY.",
        "icon": "terminal",
        "kind": "builtin",
        "singleton": True,
        "order": 20,
        "fileExtensions": [],
        "permissions": ["shell", "fs:read", "fs:write"],
        "agentActions": [
            {"name": "run", "description": "Type a command line into the shell and press Enter (command)"},
            {"name": "send", "description": "Send raw input to the shell, control characters allowed (data)"},
            {"name": "read", "description": "Read the last N lines of terminal output (lines, default 200)"},
            {"name": "clear", "description": "Clear the terminal screen and scrollback"},
            {"name": "restart", "description": "Restart the shell session"},
        ],
    },
    {
        "id": "solidcraft",
        "name": "SolidCraft 3D",
        "shortName": "3D CAD",
        "description": "Parametric 3D CAD (WASM) with direct server open/save and live AI CAD control.",
        "icon": "box",
        "kind": "builtin",
        "singleton": True,
        "coopIsolated": True,
        "order": 30,
        "fileExtensions": [".sc", ".sc.json", ".step", ".stp", ".igs", ".iges", ".stl", ".glb", ".gltf", ".3mf", ".obj"],
        "permissions": ["fs:read", "fs:write"],
        "agentActions": [
            {"name": "open_file", "description": "Load a .sc/.sc.json design or open a STEP/STL/GLB/3MF/OBJ CAD file from workshop-data in SolidCraft"},
            {"name": "insert_file", "description": "Insert a STEP/STL/GLB/3MF/OBJ CAD file from workshop-data into the active SolidCraft design"},
            {"name": "save_file", "description": "Export current SolidCraft document and save to workshop-data"},
            {"name": "execute", "description": "Execute a SolidCraft engine command (command, params)"},
            {"name": "request", "description": "Send a raw SolidCraft browser API request (method, params)"},
            {"name": "batch", "description": "Execute an atomic batch of CAD commands"},
            {"name": "inspect", "description": "Inspect active document (optionally {measure: true})"},
            {"name": "commands", "description": "Discover available SolidCraft commands"},
            {"name": "screenshot", "description": "Capture current 3D viewport PNG screenshot"},
        ],
    },
]


def _scan_plugin_dir(base_dir: Path, source_label: str) -> list[dict[str, Any]]:
    discovered: list[dict[str, Any]] = []
    if not base_dir.exists() or not base_dir.is_dir():
        return discovered
    for entry in sorted(base_dir.iterdir()):
        if not entry.is_dir() or entry.name.startswith("."):
            continue
        manifest_file = entry / "manifest.json"
        if not manifest_file.exists():
            continue
        try:
            raw = json.loads(manifest_file.read_text(encoding="utf-8"))
        except Exception:
            continue
        pid = str(raw.get("id") or entry.name).strip()
        if not pid:
            continue
        kind = raw.get("kind", "iframe")
        entry_rel = raw.get("entry") or "index.html"
        entry_url = entry_rel if str(entry_rel).startswith(("http://", "https://", "/")) else f"/plugins/{pid}/{entry_rel.lstrip('/')}"
        discovered.append(
            {
                "id": pid,
                "name": raw.get("name") or pid.replace("-", " ").title(),
                "shortName": raw.get("shortName") or raw.get("name") or pid,
                "description": raw.get("description", ""),
                "icon": raw.get("icon", "puzzle"),
                "kind": kind,
                "entry": entry_url,
                "singleton": bool(raw.get("singleton", False)),
                "coopIsolated": bool(raw.get("coopIsolated", False)),
                "order": int(raw.get("order", 100)),
                "fileExtensions": list(raw.get("fileExtensions", [])),
                "permissions": list(raw.get("permissions", ["fs:read"])),
                "agentActions": list(raw.get("agentActions", [])),
                "source": source_label,
                "_dir": str(entry.resolve()),
            }
        )
    return discovered


def discover_plugins(data_dir: Path) -> list[dict[str, Any]]:
    """Return built-in plugins merged with drop-in plugins from repo/plugins and data/plugins."""
    by_id: dict[str, dict[str, Any]] = {p["id"]: {**p, "source": "builtin"} for p in BUILTIN_PLUGINS}
    for plugin in _scan_plugin_dir(REPO_ROOT / "plugins", "repo"):
        by_id[plugin["id"]] = plugin
    for plugin in _scan_plugin_dir(data_dir / "plugins", "data"):
        by_id[plugin["id"]] = plugin
    return sorted(by_id.values(), key=lambda p: (p.get("order", 100), p["name"].lower()))


def public_plugin_list(data_dir: Path) -> list[dict[str, Any]]:
    return [{k: v for k, v in p.items() if not k.startswith("_")} for p in discover_plugins(data_dir)]


def resolve_plugin_asset(data_dir: Path, plugin_id: str, rel_path: str) -> tuple[Path, bool]:
    plugins = {p["id"]: p for p in discover_plugins(data_dir)}
    plugin = plugins.get(plugin_id)
    if not plugin or "_dir" not in plugin:
        raise HTTPException(status_code=404, detail=f"Plugin '{plugin_id}' not found")
    base = Path(plugin["_dir"]).resolve()
    cleaned = (rel_path or "index.html").lstrip("/")
    target = (base / cleaned).resolve()
    if not target.is_relative_to(base):
        raise HTTPException(status_code=403, detail="Invalid plugin asset path")
    if target.is_dir():
        target = target / "index.html"
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="Plugin asset not found")
    return target, bool(plugin.get("coopIsolated", False))


def create_plugins_router(get_data_dir) -> APIRouter:
    router = APIRouter(tags=["plugins"])

    @router.get("/api/plugins")
    def list_plugins() -> dict:
        return {"plugins": public_plugin_list(get_data_dir())}

    @router.get("/plugins/{plugin_id}/{asset_path:path}")
    def serve_plugin_asset(plugin_id: str, asset_path: str):
        target, coop = resolve_plugin_asset(get_data_dir(), plugin_id, asset_path)
        ctype, _ = mimetypes.guess_type(str(target))
        if target.suffix.lower() == ".wasm":
            ctype = "application/wasm"
        headers = {}
        if coop:
            headers["Cross-Origin-Opener-Policy"] = "same-origin"
            headers["Cross-Origin-Embedder-Policy"] = "require-corp"
            headers["Cross-Origin-Resource-Policy"] = "same-origin"
        return FileResponse(path=target, media_type=ctype or "application/octet-stream", headers=headers)

    return router
