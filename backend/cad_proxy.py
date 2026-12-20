"""Same-origin proxy for the text-to-cad viewer of the local cad engine.

The cad engine only lets its own origin frame its viewer (``frame-ancestors 'self'``),
so the viewer is embedded as a Workshop plugin by serving it from the Workshop origin:

- ``/ttc/...``     the viewer page and its assets (the engine's root)
- ``/api/v1/...``  the viewer's API
- ``/<uuid>``      a document page the viewer navigated to

The engine's page token is added to every upstream request, so a browser never needs a
link of its own. Like the rest of the Web UI's file API, the proxy is reachable wherever
the Web UI is: the engine can read the whole local filesystem and build documents by
running scripts, so the Web UI's own access control (bind address, reverse-proxy auth)
is what guards it.
"""

from __future__ import annotations

import json
import os
import re
import uuid
from pathlib import Path

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import RedirectResponse, Response, StreamingResponse
from starlette.background import BackgroundTask

DEFAULT_ENGINE_PORT = 3245

_BASE_TAG = '<base href="/ttc/">'
_HEAD_TAG = re.compile(r"<head\b[^>]*>", re.IGNORECASE)
_REQUEST_HEADERS = (
    "accept", "accept-language", "content-type", "range", "if-range", "if-none-match", "if-modified-since", "x-cad-viewer",
)
_DROPPED_HEADERS = {
    # Hop-by-hop framing headers plus headers the Web UI backend sets itself:
    # forwarding "date" made every /api/v1 and /ttc response carry two Date
    # headers (uvicorn adds its own), which nginx flagged on every request.
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te",
    "trailer", "transfer-encoding", "upgrade", "content-length", "content-encoding", "set-cookie",
    "date", "server",
}


def _state_dir() -> Path:
    return Path(os.environ.get("CAD_STATE_DIR") or Path.home() / ".local" / "state" / "cad")


def cad_engine() -> tuple[str, str] | None:
    """The loopback base URL of the running cad engine and its page token, or None without a token."""
    engines = _state_dir() / "engines"
    try:
        token = (engines / "token").read_text(encoding="ascii").strip()
    except OSError:
        return None
    if not token:
        return None
    port = int(os.environ.get("CAD_ENGINE_DEFAULT_PORT") or DEFAULT_ENGINE_PORT)
    for record in sorted(engines.glob("*.json")):
        try:
            remembered = json.loads(record.read_text(encoding="utf-8")).get("port")
        except (OSError, ValueError):
            continue
        if isinstance(remembered, int) and 0 < remembered < 65536:
            port = remembered
    base = os.environ.get("CAD_ENGINE_URL") or f"http://127.0.0.1:{port}"
    return base.rstrip("/"), token


def _proxy_location(value: str, base: str) -> str:
    if value.startswith(base):
        rest = value[len(base):] or "/"
        return "/ttc" + (rest if rest.startswith("/") else "/" + rest)
    return value


async def _forward(request: Request, upstream_path: str) -> Response:
    engine = cad_engine()
    if engine is None:
        raise HTTPException(status_code=503, detail="The cad engine is not available: run `cad server start`")
    base, token = engine

    query = [(key, value) for key, value in request.query_params.multi_items() if key != "token"]
    query.append(("token", token))
    target = f"{base}/{upstream_path.lstrip('/')}"
    headers = {name: request.headers[name] for name in _REQUEST_HEADERS if name in request.headers}
    headers["accept-encoding"] = "identity"
    body = await request.body()

    client = httpx.AsyncClient(timeout=None, follow_redirects=False)
    try:
        upstream = await client.send(
            client.build_request(request.method, target, params=query, headers=headers, content=body),
            stream=True,
        )
    except httpx.HTTPError as error:
        await client.aclose()
        raise HTTPException(status_code=502, detail=f"The cad engine did not answer ({error}).") from error

    response_headers: dict[str, str] = {}
    for name, value in upstream.headers.multi_items():
        if name.lower() in _DROPPED_HEADERS:
            continue
        if name.lower() == "location":
            value = _proxy_location(value, base)
        response_headers[name] = value

    if request.method == "HEAD":
        await upstream.aclose()
        await client.aclose()
        return Response(status_code=upstream.status_code, headers=response_headers)

    if not upstream.headers.get("content-type", "").startswith("text/html"):
        async def _close() -> None:
            await upstream.aclose()
            await client.aclose()

        return StreamingResponse(
            upstream.aiter_raw(),
            status_code=upstream.status_code,
            headers=response_headers,
            background=BackgroundTask(_close),
        )

    raw = await upstream.aread()
    await upstream.aclose()
    await client.aclose()
    html = _HEAD_TAG.sub(lambda match: match.group(0) + _BASE_TAG, raw.decode("utf-8", "replace"), count=1)
    return Response(content=html.encode("utf-8"), status_code=upstream.status_code, headers=response_headers)


def create_cad_proxy_router() -> APIRouter:
    router = APIRouter(tags=["cad"])
    methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]

    @router.api_route("/ttc", methods=["GET", "HEAD"], include_in_schema=False)
    def cad_viewer_root(request: Request):
        query = request.url.query
        return RedirectResponse(url="/ttc/" + (f"?{query}" if query else ""), status_code=307)

    @router.api_route("/ttc/{path:path}", methods=methods, include_in_schema=False)
    async def cad_viewer(request: Request, path: str):
        return await _forward(request, path)

    @router.api_route("/api/v1", methods=methods, include_in_schema=False)
    @router.api_route("/api/v1/{path:path}", methods=methods, include_in_schema=False)
    async def cad_api(request: Request, path: str = ""):
        return await _forward(request, f"api/v1/{path}" if path else "api/v1")

    @router.api_route("/{document_id:uuid}", methods=["GET", "HEAD"], include_in_schema=False)
    async def cad_document(request: Request, document_id: uuid.UUID):
        return await _forward(request, str(document_id))

    return router
