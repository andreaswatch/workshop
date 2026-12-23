"""Agent Client Protocol (ACP v1) WebSocket-to-stdio bridge.

Spawns unmodified official agent CLIs (`agy acp`, `opencode acp`) as local
subprocesses so users keep their own subscriptions and logins managed entirely
by the official runtimes. The browser communicates over a single WebSocket
carrying newline-delimited JSON-RPC 2.0 ACP messages.

Endpoints:
    GET  /api/acp/agents                 list supported ACP agents & availability
    WS   /api/acp/ws?agent=...&cwd=...   bidirectional JSON-RPC 2.0 ACP bridge
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect

AGENT_ORDER = ("agy", "opencode")


@dataclass(frozen=True)
class AcpAgentSpec:
    id: str
    name: str
    description: str
    env_override: str
    default_binary: str
    args: tuple[str, ...]
    login_hint: str


AGENT_SPECS: dict[str, AcpAgentSpec] = {
    "agy": AcpAgentSpec(
        id="agy",
        name="Antigravity",
        description="Official Google Antigravity CLI over ACP (`agy acp`)",
        env_override="WORKSHOP_AGY_BIN",
        default_binary="agy",
        args=("acp",),
        login_hint="Run `agy` once on the host to sign in with your Google account.",
    ),
    "opencode": AcpAgentSpec(
        id="opencode",
        name="OpenCode",
        description="Official OpenCode CLI over ACP (`opencode acp`)",
        env_override="WORKSHOP_OPENCODE_BIN",
        default_binary="opencode",
        args=("acp",),
        login_hint="Run `opencode auth login` (or `opencode acp --login`) on the host to authenticate.",
    ),
}


def resolve_agent_binary(agent_id: str) -> str | None:
    """Resolve the executable path for an ACP agent without modifying it."""
    spec = AGENT_SPECS.get(agent_id)
    if spec is None:
        return None

    override = os.environ.get(spec.env_override, "").strip()
    if override:
        override_path = Path(override).expanduser()
        if override_path.is_file() and os.access(override_path, os.X_OK):
            return str(override_path)
        found_override = shutil.which(override)
        return found_override

    found = shutil.which(spec.default_binary)
    if found:
        return found

    home = Path.home()
    candidates: tuple[Path, ...] = ()
    if agent_id == "agy":
        candidates = (
            home / ".local" / "bin" / "agy",
            home / ".antigravity" / "bin" / "agy",
            Path("/usr/local/bin/agy"),
            Path("/usr/bin/agy"),
        )
    elif agent_id == "opencode":
        candidates = (
            home / ".opencode" / "bin" / "opencode",
            home / ".local" / "bin" / "opencode",
            Path("/usr/local/bin/opencode"),
        )

    for candidate in candidates:
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)

    return None


def _build_agent_env() -> dict[str, str]:
    """Ensure spawned ACP CLIs inherit user bin directories even under minimal systemd PATH."""
    env = dict(os.environ)
    home = Path.home()
    extra_dirs = [
        str(home / ".opencode" / "bin"),
        str(home / ".local" / "bin"),
        str(home / ".antigravity" / "bin"),
        "/usr/local/bin",
    ]
    current_parts = [p for p in env.get("PATH", "").split(os.pathsep) if p]
    merged: list[str] = []
    for p in [*extra_dirs, *current_parts]:
        if p and p not in merged:
            merged.append(p)
    env["PATH"] = os.pathsep.join(merged)
    return env


def resolve_agent_command(agent_id: str) -> list[str] | None:
    spec = AGENT_SPECS.get(agent_id)
    if spec is None:
        return None
    binary = resolve_agent_binary(agent_id)
    if not binary:
        return None
    return [binary, *spec.args]


def list_acp_agents() -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for agent_id in AGENT_ORDER:
        spec = AGENT_SPECS[agent_id]
        binary = resolve_agent_binary(agent_id)
        items.append(
            {
                "id": spec.id,
                "name": spec.name,
                "description": spec.description,
                "command": " ".join([spec.default_binary, *spec.args]),
                "available": bool(binary),
                "binary": binary,
                "loginHint": spec.login_hint,
            }
        )
    return items


def _resolve_cwd(requested: str | None, data_dir: Path, repo_root: Path) -> Path:
    """Resolve a safe absolute working directory under repo_root or data_dir."""
    data_resolved = data_dir.resolve()
    repo_resolved = repo_root.resolve()
    if not requested or not requested.strip():
        return repo_resolved if repo_resolved.exists() else data_resolved

    raw = requested.strip()
    if raw == "@data":
        return data_resolved
    if raw == "@os":
        return repo_resolved

    candidate = Path(raw).expanduser()
    if not candidate.is_absolute():
        if raw.startswith("@os/"):
            candidate = repo_resolved / raw[4:].lstrip("/")
        else:
            candidate = data_resolved / raw.lstrip("/")
    resolved = candidate.resolve()

    allowed = (
        resolved == repo_resolved
        or repo_resolved in resolved.parents
        or resolved == data_resolved
        or data_resolved in resolved.parents
    )
    if allowed and resolved.is_dir():
        return resolved
    return repo_resolved if repo_resolved.exists() else data_resolved


async def _terminate_process(proc: asyncio.subprocess.Process | subprocess.Popen[bytes] | None) -> None:
    if proc is None or proc.returncode is not None:
        return
    try:
        proc.terminate()
    except ProcessLookupError:
        return
    except OSError:
        return

    try:
        await asyncio.wait_for(proc.wait(), timeout=2.0)  # type: ignore[arg-type]
    except asyncio.TimeoutError:
        try:
            proc.kill()
        except OSError:
            return
        try:
            await asyncio.wait_for(proc.wait(), timeout=1.0)  # type: ignore[arg-type]
        except Exception:
            pass
    except Exception:
        pass


def create_acp_router(
    get_data_dir: Callable[[], Path],
    get_repo_root: Callable[[], Path],
) -> APIRouter:
    router = APIRouter(prefix="/api/acp", tags=["acp"])

    @router.get("/agents")
    def acp_agents() -> dict[str, Any]:
        return {
            "agents": list_acp_agents(),
            "defaults": {
                "repoRoot": str(get_repo_root().resolve()),
                "dataDir": str(get_data_dir().resolve()),
            },
        }

    @router.websocket("/ws")
    async def acp_websocket(
        websocket: WebSocket,
        agent: str = Query(default="agy"),
        cwd: str | None = Query(default=None),
    ) -> None:
        await websocket.accept()
        agent_id = (agent or "").strip().lower()
        spec = AGENT_SPECS.get(agent_id)
        if spec is None:
            await websocket.send_json(
                {
                    "jsonrpc": "2.0",
                    "method": "_workshop/error",
                    "params": {
                        "code": "unknown_agent",
                        "message": f"Unknown ACP agent '{agent_id}'. Supported agents: {', '.join(AGENT_ORDER)}.",
                    },
                }
            )
            await websocket.close(code=1008)
            return

        cmd = resolve_agent_command(agent_id)
        if not cmd:
            await websocket.send_json(
                {
                    "jsonrpc": "2.0",
                    "method": "_workshop/error",
                    "params": {
                        "code": "binary_not_found",
                        "agent": agent_id,
                        "message": (
                            f"{spec.name} CLI ('{spec.default_binary}') was not found on this host. "
                            f"Install it and authenticate: {spec.login_hint}"
                        ),
                        "loginHint": spec.login_hint,
                    },
                }
            )
            await websocket.close(code=1011)
            return

        work_dir = _resolve_cwd(cwd, get_data_dir(), get_repo_root())
        env = _build_agent_env()

        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=str(work_dir),
                env=env,
            )
        except Exception as exc:
            await websocket.send_json(
                {
                    "jsonrpc": "2.0",
                    "method": "_workshop/error",
                    "params": {
                        "code": "spawn_failed",
                        "agent": agent_id,
                        "message": f"Failed to start {' '.join(cmd)}: {exc}",
                    },
                }
            )
            await websocket.close(code=1011)
            return

        await websocket.send_json(
            {
                "jsonrpc": "2.0",
                "method": "_workshop/ready",
                "params": {
                    "agent": agent_id,
                    "name": spec.name,
                    "command": " ".join(cmd),
                    "cwd": str(work_dir),
                    "loginHint": spec.login_hint,
                },
            }
        )

        stop_event = asyncio.Event()

        async def pump_stdout() -> None:
            assert proc.stdout is not None
            try:
                while not stop_event.is_set():
                    line = await proc.stdout.readline()
                    if not line:
                        break
                    text = line.decode("utf-8", errors="replace").strip()
                    if not text:
                        continue
                    try:
                        # Validate JSON so malformed stdout never breaks the protocol channel
                        json.loads(text)
                        await websocket.send_text(text)
                    except json.JSONDecodeError:
                        await websocket.send_json(
                            {
                                "jsonrpc": "2.0",
                                "method": "_workshop/stderr",
                                "params": {"line": text, "source": "stdout"},
                            }
                        )
            except Exception:
                pass
            finally:
                stop_event.set()

        async def pump_stderr() -> None:
            assert proc.stderr is not None
            try:
                while not stop_event.is_set():
                    line = await proc.stderr.readline()
                    if not line:
                        break
                    text = line.decode("utf-8", errors="replace").rstrip()
                    if text:
                        await websocket.send_json(
                            {
                                "jsonrpc": "2.0",
                                "method": "_workshop/stderr",
                                "params": {"line": text, "source": "stderr"},
                            }
                        )
            except Exception:
                pass

        async def pump_ws() -> None:
            assert proc.stdin is not None
            try:
                while not stop_event.is_set():
                    raw = await websocket.receive_text()
                    payload = raw.strip()
                    if not payload:
                        continue
                    try:
                        parsed = json.loads(payload)
                    except json.JSONDecodeError:
                        await websocket.send_json(
                            {
                                "jsonrpc": "2.0",
                                "method": "_workshop/error",
                                "params": {"code": "invalid_json", "message": "Client sent invalid JSON."},
                            }
                        )
                        continue
                    if not isinstance(parsed, dict):
                        continue
                    proc.stdin.write((json.dumps(parsed, separators=(",", ":")) + "\n").encode("utf-8"))
                    await proc.stdin.drain()
            except WebSocketDisconnect:
                pass
            except Exception:
                pass
            finally:
                stop_event.set()

        stdout_task = asyncio.create_task(pump_stdout())
        stderr_task = asyncio.create_task(pump_stderr())
        ws_task = asyncio.create_task(pump_ws())

        try:
            await stop_event.wait()
        finally:
            for task in (ws_task, stdout_task, stderr_task):
                if not task.done():
                    task.cancel()
            await asyncio.gather(ws_task, stdout_task, stderr_task, return_exceptions=True)

            exit_code = proc.returncode
            if exit_code is None:
                await _terminate_process(proc)
                exit_code = proc.returncode
            else:
                try:
                    await proc.wait()
                except Exception:
                    pass
            try:
                await websocket.send_json(
                    {
                        "jsonrpc": "2.0",
                        "method": "_workshop/agent_exit",
                        "params": {"agent": agent_id, "code": exit_code},
                    }
                )
            except Exception:
                pass

    return router
