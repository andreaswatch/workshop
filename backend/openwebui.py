"""Open WebUI integration status & helper routes for Workshop Web OS.

Open WebUI is a SvelteKit SPA rooted at ``/`` (it does not support subpath
rewriting), so it runs on its own origin (for example ``http://<host>:3080`` on
LAN or ``https://ai.<domain>`` behind Nginx Proxy Manager) and embeds directly
inside a Workshop OS Dockview tab alongside the left Workshop sidebar and right
CAD/file previews.
"""

from __future__ import annotations

import os
from typing import Any, Callable

import httpx
from fastapi import APIRouter

DEFAULT_OPENWEBUI_PORT = 3080


def _candidate_probe_urls(configured_url: str) -> list[str]:
    candidates: list[str] = []
    internal = os.environ.get("OPENWEBUI_INTERNAL_URL", "").strip()
    if internal:
        candidates.append(internal.rstrip("/"))
    if configured_url and configured_url.startswith(("http://", "https://")):
        candidates.append(configured_url.rstrip("/"))
    for fallback in ("http://open-webui:8080", f"http://127.0.0.1:{DEFAULT_OPENWEBUI_PORT}"):
        if fallback not in candidates:
            candidates.append(fallback)
    return candidates


async def probe_openwebui(configured_url: str) -> tuple[bool, str | None]:
    """Check whether an Open WebUI instance is answering health checks."""
    candidates = _candidate_probe_urls(configured_url)
    async with httpx.AsyncClient(timeout=1.5, follow_redirects=True) as client:
        for base in candidates:
            try:
                resp = await client.get(f"{base}/health")
                if resp.status_code == 200:
                    return True, base
            except httpx.HTTPError:
                continue
    return False, None


def create_openwebui_router(get_openwebui_url: Callable[[], str]) -> APIRouter:
    router = APIRouter(prefix="/api/openwebui", tags=["openwebui"])

    @router.get("/status")
    async def openwebui_status() -> dict[str, Any]:
        configured = (get_openwebui_url() or "").strip()
        reachable, matched_internal = await probe_openwebui(configured)
        return {
            "reachable": reachable,
            "matched_probe": matched_internal,
            "configured_url": configured,
            "default_port": DEFAULT_OPENWEBUI_PORT,
            "open_terminal_internal_url": "http://open-terminal:8000",
            "workshop_mcp_internal_url": "http://workshop-web:8090/mcp",
        }

    return router
