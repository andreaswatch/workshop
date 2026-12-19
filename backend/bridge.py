"""Live WebSocket browser bridge & loopback-only RPC gateway for MCP control."""

from __future__ import annotations

import asyncio
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from pydantic import BaseModel


@dataclass
class BrowserClient:
    client_id: str
    device: str
    websocket: WebSocket
    name: str = ""
    connected_at: float = field(default_factory=time.time)
    last_seen: float = field(default_factory=time.time)
    state: dict[str, Any] = field(default_factory=dict)

    def summary(self) -> dict[str, Any]:
        return {
            "client_id": self.client_id,
            "name": self.name,
            "device": self.device,
            "connected_at": self.connected_at,
            "last_seen": self.last_seen,
            "state": self.state,
        }


class BridgeHub:
    """Maintains live WebSocket connections to open browser shells and dispatches RPC calls."""

    def __init__(self) -> None:
        self._clients: dict[str, BrowserClient] = {}
        self._pending: dict[str, asyncio.Future[Any]] = {}

    def register(self, client_id: str, device: str, websocket: WebSocket, name: str = "") -> BrowserClient:
        client = BrowserClient(client_id=client_id, device=device, websocket=websocket, name=name)
        self._clients[client_id] = client
        return client

    def rename(self, client_id: str, name: str) -> None:
        client = self._clients.get(client_id)
        if client is not None:
            client.name = name
            client.last_seen = time.time()

    def unregister(self, client_id: str, websocket: WebSocket) -> None:
        current = self._clients.get(client_id)
        if current is not None and current.websocket is websocket:
            self._clients.pop(client_id, None)

    def update_state(self, client_id: str, state: dict[str, Any]) -> None:
        client = self._clients.get(client_id)
        if client is not None:
            client.state = state
            client.last_seen = time.time()

    def resolve_rpc(self, req_id: str, *, ok: bool, result: Any = None, error: str | None = None) -> None:
        fut = self._pending.pop(req_id, None)
        if fut is None or fut.done():
            return
        if ok:
            fut.set_result(result)
        else:
            fut.set_exception(RuntimeError(error or "Browser RPC failed"))

    def list_clients(self) -> list[dict[str, Any]]:
        ordered = sorted(self._clients.values(), key=lambda c: c.last_seen, reverse=True)
        return [c.summary() for c in ordered]

    def pick_client(self, target: str | None = None) -> BrowserClient:
        """Resolve a browser client by client_id or session name (default: most recent)."""
        if not self._clients:
            raise HTTPException(
                status_code=503,
                detail="No Workshop Web UI browser session is currently connected.",
            )
        if target:
            client = self._clients.get(target)
            if client is not None:
                return client
            wanted = target.strip().lower()
            named = [c for c in self._clients.values() if c.name and c.name.strip().lower() == wanted]
            if named:
                return max(named, key=lambda c: c.last_seen)
            raise HTTPException(status_code=404, detail=f"Browser session '{target}' is not connected.")
        # Prefer the most recently active client
        return max(self._clients.values(), key=lambda c: c.last_seen)

    async def call(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        client_id: str | None = None,
        timeout: float = 20.0,
    ) -> dict[str, Any]:
        client = self.pick_client(client_id)
        req_id = uuid.uuid4().hex
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[Any] = loop.create_future()
        self._pending[req_id] = fut
        try:
            await client.websocket.send_json(
                {
                    "type": "rpc_request",
                    "id": req_id,
                    "method": method,
                    "params": params or {},
                }
            )
            result = await asyncio.wait_for(fut, timeout=timeout)
            return {"ok": True, "client_id": client.client_id, "result": result}
        except asyncio.TimeoutError:
            self._pending.pop(req_id, None)
            raise HTTPException(status_code=504, detail=f"Browser RPC '{method}' timed out after {timeout:.0f}s")
        except RuntimeError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        except Exception as exc:
            self._pending.pop(req_id, None)
            raise HTTPException(status_code=502, detail=f"Bridge communication error: {exc}")

    async def broadcast(self, event_type: str, payload: dict[str, Any]) -> None:
        dead: list[tuple[str, WebSocket]] = []
        for cid, client in list(self._clients.items()):
            try:
                await client.websocket.send_json({"type": event_type, "payload": payload})
            except Exception:
                dead.append((cid, client.websocket))
        for cid, ws in dead:
            self.unregister(cid, ws)


def _ensure_loopback(request: Request) -> None:
    host = request.client.host if request.client else ""
    forwarded = request.headers.get("x-forwarded-for") or request.headers.get("x-real-ip")
    if forwarded or host not in ("127.0.0.1", "::1", "localhost", "testclient"):
        raise HTTPException(status_code=403, detail="Bridge control endpoints are loopback-only")


class BridgeCallRequest(BaseModel):
    method: str
    params: dict[str, Any] = {}
    client_id: str | None = None
    timeout: float = 20.0


def create_bridge_router(hub: BridgeHub) -> APIRouter:
    router = APIRouter(tags=["bridge"])

    @router.websocket("/api/ws")
    async def bridge_websocket(
        websocket: WebSocket,
        client_id: str = Query(default=""),
        device: str = Query(default="desktop"),
        name: str = Query(default=""),
    ) -> None:
        cid = client_id.strip() or uuid.uuid4().hex[:12]
        await websocket.accept()
        hub.register(cid, device, websocket, name=name.strip())
        await websocket.send_json({"type": "hello", "client_id": cid})
        try:
            while True:
                msg = await websocket.receive_json()
                mtype = msg.get("type")
                if mtype == "state_update":
                    hub.update_state(cid, msg.get("state") or {})
                elif mtype == "rename":
                    hub.rename(cid, str(msg.get("name") or "").strip())
                elif mtype == "rpc_response":
                    hub.resolve_rpc(
                        str(msg.get("id", "")),
                        ok=bool(msg.get("ok", False)),
                        result=msg.get("result"),
                        error=msg.get("error"),
                    )
                elif mtype == "ping":
                    client = hub._clients.get(cid)
                    if client:
                        client.last_seen = time.time()
                    await websocket.send_json({"type": "pong", "ts": time.time()})
        except WebSocketDisconnect:
            hub.unregister(cid, websocket)
        except Exception:
            hub.unregister(cid, websocket)

    @router.get("/api/bridge/clients")
    def bridge_clients(request: Request) -> dict:
        _ensure_loopback(request)
        return {"clients": hub.list_clients()}

    @router.get("/api/bridge/state")
    def bridge_state(request: Request, client_id: str | None = Query(default=None)) -> dict:
        _ensure_loopback(request)
        client = hub.pick_client(client_id)
        return client.summary()

    @router.post("/api/bridge/call")
    async def bridge_call(request: Request, body: BridgeCallRequest) -> dict:
        _ensure_loopback(request)
        return await hub.call(
            body.method,
            body.params,
            client_id=body.client_id,
            timeout=body.timeout,
        )

    return router
