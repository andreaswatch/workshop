"""FastAPI backend for Workshop Web OS v2."""

from __future__ import annotations

import mimetypes
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from pydantic import BaseModel

from backend.acp import create_acp_router
from backend.bridge import BridgeHub, create_bridge_router
from backend.cad_proxy import create_cad_proxy_router
from backend.exec_api import create_exec_router
from backend.fs_api import create_fs_router, safe_resolve
from backend.inventory import (
    REPO_ROOT,
    build_inventory_payload,
    list_cad_files,
    query_snapmaker_live,
)
from backend.mcp_api import create_mcp_router
from backend.oauth_api import create_oauth_router
from backend.openwebui import create_openwebui_router
from backend.plugins import create_plugins_router
from backend.solidcraft import (
    get_solidcraft_info,
    resolve_solidcraft_dir,
    solidcraft_target_dir,
    update_solidcraft_web,
)
from backend.terminal import create_terminal_router
from backend.tokens import TokenStore
from backend.voice import create_voice_router

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("application/manifest+json", ".webmanifest")

WEB_DIST_DIR = REPO_ROOT / "web" / "dist"
LEGACY_HTML_PATH = REPO_ROOT / "scripts" / "web_ui.html"


class SolidcraftUpdateBody(BaseModel):
    force: bool = False


class TokenCreateBody(BaseModel):
    name: str
    scopes: list[str] | None = None
    default_session: str = ""


class TokenScopesBody(BaseModel):
    scopes: list[str] | None = None


def create_app(
    data_dir: Path,
    solidcraft_explicit: str | None = None,
    agents_url: str = "",
    opencode_url: str = "",
    openwebui_url: str = "",
    repo_root: Path | None = None,
) -> FastAPI:
    app = FastAPI(title="Workshop Web OS", version="2.0.0")
    hub = BridgeHub()
    token_store = TokenStore(data_dir)

    app.state.data_dir = data_dir
    app.state.repo_root = (repo_root or REPO_ROOT).resolve()
    app.state.solidcraft_explicit = solidcraft_explicit
    app.state.agents_url = agents_url
    app.state.opencode_url = opencode_url
    app.state.openwebui_url = (openwebui_url or os.environ.get("WORKSHOP_OPENWEBUI_URL", "")).strip()
    app.state.bridge_hub = hub
    app.state.token_store = token_store

    def get_data_dir() -> Path:
        return app.state.data_dir

    def get_repo_root() -> Path:
        return app.state.repo_root

    async def on_fs_change(payload: dict[str, Any]) -> None:
        await hub.broadcast("fs_changed", payload)

    @app.middleware("http")
    async def cache_headers(request: Request, call_next):
        response = await call_next(request)
        path = request.url.path
        # Do not set Cross-Origin-Embedder-Policy on the top-level shell: Firefox blocks
        # child iframes (such as agy --hub or custom plugins) with NS_ERROR_DOM_COEP_FAILED
        # unless every nested iframe also sets COEP, and SolidCraft Web uses a standard
        # dedicated worker without SharedArrayBuffer (standalone /solidcraft/ keeps COOP/COEP).
        if path.startswith("/api/") and not path.startswith("/api/ui/"):
            response.headers.setdefault("Cache-Control", "no-store")
        return response

    app.include_router(create_fs_router(get_data_dir, on_fs_change=on_fs_change, get_repo_root=get_repo_root))
    app.include_router(create_plugins_router(get_data_dir))
    app.include_router(create_bridge_router(hub))
    app.include_router(create_terminal_router(get_data_dir, get_repo_root))
    app.include_router(create_acp_router(get_data_dir, get_repo_root))
    app.include_router(create_openwebui_router(lambda: app.state.openwebui_url))
    app.include_router(create_voice_router(get_data_dir))
    app.include_router(create_cad_proxy_router())
    app.include_router(create_oauth_router(token_store, data_dir))
    app.include_router(create_exec_router(get_data_dir, get_repo_root))
    app.include_router(
        create_mcp_router(
            hub,
            token_store,
            data_dir,
            repo_root=get_repo_root(),
            on_fs_change=on_fs_change,
        )
    )
    @app.get("/api/sessions")
    def api_sessions() -> dict:
        """Connected browser sessions (read-only metadata; control stays loopback-only)."""
        return {"sessions": hub.list_clients()}

    @app.get("/api/tokens")
    def api_tokens_list() -> dict:
        return {"tokens": token_store.list()}

    @app.post("/api/tokens")
    def api_tokens_create(body: TokenCreateBody) -> dict:
        try:
            token, record = token_store.create(body.name, body.scopes, body.default_session)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"token": token, "record": record}

    @app.post("/api/tokens/{token_id}/revoke")
    def api_tokens_revoke(token_id: str) -> dict:
        if not token_store.revoke(token_id):
            raise HTTPException(status_code=404, detail="Token not found or already revoked")
        return {"ok": True, "id": token_id}

    @app.post("/api/tokens/{token_id}/scopes")
    def api_tokens_update_scopes(token_id: str, body: TokenScopesBody | None = None) -> dict:
        """Extend or reduce a token's scopes without re-issuing its secret."""
        scopes = body.scopes if body is not None else None
        try:
            record = token_store.update_scopes(token_id, scopes)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        if record is None:
            raise HTTPException(status_code=404, detail="Token not found or already revoked")
        return {"ok": True, "record": record}

    @app.get("/api/config")
    def api_config() -> dict:
        sc_dir = resolve_solidcraft_dir(app.state.solidcraft_explicit)
        sc_info = get_solidcraft_info(sc_dir)
        repo = get_repo_root()
        return {
            "version": "2.0.0",
            "agents_url": app.state.agents_url,
            "opencode_url": app.state.opencode_url,
            "openwebui_url": app.state.openwebui_url,
            "data_dir_name": get_data_dir().name,
            "mcp_path": "/mcp",
            # The OS tree duplicates the data tree when both roots coincide; hide it then.
            "os_available": bool(repo.exists() and get_data_dir().resolve() != repo),
            "os_root_name": repo.name,
            "solidcraft": sc_info,
        }

    @app.get("/api/inventory")
    def api_inventory() -> dict:
        try:
            return build_inventory_payload(get_data_dir())
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc))

    @app.get("/api/cad-files")
    def api_cad_files() -> dict:
        sc_dir = resolve_solidcraft_dir(app.state.solidcraft_explicit)
        sc_info = get_solidcraft_info(sc_dir)
        return {
            "solidcraft_web_available": sc_info["available"],
            "solidcraft_version": sc_info["version"],
            "solidcraft_tag": sc_info["tag"],
            "files": list_cad_files(get_data_dir()),
        }

    @app.get("/api/cad-file")
    def api_cad_file(path: str = Query(...)):
        target = safe_resolve(get_data_dir(), path)
        if not target.exists() or not target.is_file():
            raise HTTPException(status_code=404, detail="File not found")
        ctype, _ = mimetypes.guess_type(str(target))
        return FileResponse(path=target, media_type=ctype or "application/octet-stream", filename=target.name)

    @app.get("/api/snapmaker-live")
    def api_snapmaker_live(id: str | None = Query(default=None)) -> dict:
        if query_snapmaker_live is None:
            raise HTTPException(status_code=503, detail="snapmaker_live module unavailable")
        try:
            live = query_snapmaker_live(data_dir=get_data_dir(), machine_id=id)
            return {"online": True, "live": live}
        except Exception as exc:
            return {"online": False, "error": str(exc)}

    @app.post("/api/update")
    def api_update():
        ddir = get_data_dir()
        repos = [("workshop", REPO_ROOT)]
        if (ddir / ".git").exists() and ddir.resolve() != REPO_ROOT.resolve():
            repos.append(("workshop-data", ddir))
        results = []
        all_ok = True
        for label, repo_path in repos:
            try:
                proc = subprocess.run(
                    ["git", "pull", "--ff-only"],
                    cwd=str(repo_path),
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                if proc.returncode != 0:
                    all_ok = False
                results.append(
                    {
                        "repo": label,
                        "returncode": proc.returncode,
                        "stdout": proc.stdout.strip(),
                        "stderr": proc.stderr.strip(),
                    }
                )
            except Exception as exc:
                all_ok = False
                results.append({"repo": label, "returncode": -1, "stdout": "", "stderr": str(exc)})
        return JSONResponse(status_code=200 if all_ok else 400, content={"ok": all_ok, "results": results})

    @app.post("/api/solidcraft-update")
    def api_solidcraft_update(body: SolidcraftUpdateBody | None = None):
        target_dir = solidcraft_target_dir(app.state.solidcraft_explicit)
        try:
            return update_solidcraft_web(target_dir, force=bool(body.force) if body else False)
        except Exception as exc:
            return JSONResponse(status_code=400, content={"ok": False, "error": str(exc)})

    @app.post("/api/restart")
    def api_restart() -> dict:
        def _do_restart() -> None:
            time.sleep(0.35)
            os.execv(sys.executable, [sys.executable, *sys.argv])

        threading.Thread(target=_do_restart, daemon=True).start()
        return {"ok": True, "message": "Restarting Workshop Web OS..."}

    @app.get("/solidcraft")
    def solidcraft_redirect():
        return RedirectResponse(url="/solidcraft/", status_code=302)

    @app.api_route("/solidcraft/{asset_path:path}", methods=["GET", "HEAD"])
    def solidcraft_static(asset_path: str):
        sc_dir = resolve_solidcraft_dir(app.state.solidcraft_explicit)
        if sc_dir is None:
            raise HTTPException(status_code=404, detail="solidcraft-web not configured")
        rel = asset_path.lstrip("/") or "index.html"
        target = (sc_dir / rel).resolve()
        if not target.is_relative_to(sc_dir.resolve()):
            raise HTTPException(status_code=403, detail="Invalid path")
        if target.is_dir():
            target = target / "index.html"
        if not target.exists() or not target.is_file():
            raise HTTPException(status_code=404, detail="File not found")
        ctype, _ = mimetypes.guess_type(str(target))
        if target.suffix.lower() == ".wasm":
            ctype = "application/wasm"
        headers = {
            "Cross-Origin-Opener-Policy": "same-origin",
            "Cross-Origin-Embedder-Policy": "require-corp",
            "Cross-Origin-Resource-Policy": "same-origin",
        }
        return FileResponse(path=target, media_type=ctype or "application/octet-stream", headers=headers)

    @app.api_route("/api/ui/{asset_path:path}", methods=["GET", "HEAD"])
    @app.api_route("/ui/{asset_path:path}", methods=["GET", "HEAD"])
    def ui_static(asset_path: str):
        if not WEB_DIST_DIR.exists():
            raise HTTPException(status_code=404, detail="Frontend bundle web/dist not built")
        rel = asset_path.lstrip("/") or "index.html"
        target = (WEB_DIST_DIR / rel).resolve()
        if not target.is_relative_to(WEB_DIST_DIR.resolve()):
            raise HTTPException(status_code=403, detail="Invalid path")
        if target.is_dir():
            target = target / "index.html"
        if not target.exists() or not target.is_file():
            raise HTTPException(status_code=404, detail="UI asset not found")
        if target.suffix.lower() == ".webmanifest":
            return FileResponse(
                path=target,
                media_type="application/manifest+json; charset=utf-8",
                headers={"Cache-Control": "no-cache"},
            )
        ctype, _ = mimetypes.guess_type(str(target))
        return FileResponse(path=target, media_type=ctype or "application/octet-stream")

    @app.api_route("/manifest.webmanifest", methods=["GET", "HEAD"])
    def serve_manifest():
        manifest_path = WEB_DIST_DIR / "manifest.webmanifest"
        if not manifest_path.exists():
            raise HTTPException(status_code=404, detail="Web app manifest not found")
        return FileResponse(
            path=manifest_path,
            media_type="application/manifest+json; charset=utf-8",
            headers={"Cache-Control": "no-cache"},
        )

    @app.api_route("/", methods=["GET", "HEAD"])
    @app.api_route("/index.html", methods=["GET", "HEAD"])
    def serve_root():
        index_html = WEB_DIST_DIR / "index.html"
        if index_html.exists():
            return FileResponse(
                path=index_html,
                media_type="text/html; charset=utf-8",
                headers={"Cache-Control": "no-store"},
            )
        if LEGACY_HTML_PATH.exists():
            return HTMLResponse(
                content=LEGACY_HTML_PATH.read_text(encoding="utf-8"),
                headers={"Cache-Control": "no-store"},
            )
        raise HTTPException(status_code=404, detail="Web UI index.html not found")

    return app
