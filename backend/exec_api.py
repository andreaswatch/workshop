"""Command execution API: run a shell command on the Workshop OS host.

Shared core (``run_command_core``) used by
- the loopback REST endpoint ``POST /api/exec`` (consumed by the local stdio MCP
  server ``scripts/workshop_mcp.py``), and
- the MCP HTTP layer (``backend/mcp_api.py``, tool ``run_command``, scope ``shell``).

The endpoint intentionally exposes a full shell on the Workshop OS host, exactly
like a local coding agent has. The Web UI itself is the security boundary: the
loopback-only REST route stays behind the NPM Access List like the rest of
``/api/*``, and the MCP tool requires a token with the ``shell`` scope.
"""

from __future__ import annotations

import subprocess
import time
from pathlib import Path
from typing import Any, Callable

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from backend.fs_api import resolve_fs_path

MAX_TIMEOUT_SECONDS = 600.0
MAX_OUTPUT_CHARS = 200_000


def run_command_core(
    command: str,
    *,
    cwd: Path | None = None,
    timeout: float = 60.0,
) -> dict[str, Any]:
    """Run ``command`` through bash and capture returncode, stdout and stderr."""
    command = (command or "").strip()
    if not command:
        raise HTTPException(status_code=400, detail="Command must not be empty")
    timeout = max(1.0, min(float(timeout), MAX_TIMEOUT_SECONDS))
    if cwd is not None and not cwd.is_dir():
        raise HTTPException(status_code=404, detail=f"Working directory not found: {cwd}")

    started = time.monotonic()
    try:
        proc = subprocess.run(
            ["bash", "-c", command],
            cwd=str(cwd) if cwd else None,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        stdout = exc.stdout if isinstance(exc.stdout, str) else (exc.stdout or b"").decode("utf-8", errors="replace")
        stderr = exc.stderr if isinstance(exc.stderr, str) else (exc.stderr or b"").decode("utf-8", errors="replace")
        return {
            "returncode": -1,
            "timeout": True,
            "stdout": stdout[:MAX_OUTPUT_CHARS],
            "stderr": stderr[:MAX_OUTPUT_CHARS],
            "truncated_output": len(stdout) > MAX_OUTPUT_CHARS or len(stderr) > MAX_OUTPUT_CHARS,
            "duration_ms": int((time.monotonic() - started) * 1000),
            "cwd": str(cwd) if cwd else None,
        }
    except FileNotFoundError as exc:
        raise HTTPException(status_code=500, detail=f"bash not available: {exc}") from exc

    stdout = proc.stdout or ""
    stderr = proc.stderr or ""
    return {
        "returncode": proc.returncode,
        "timeout": False,
        "stdout": stdout[:MAX_OUTPUT_CHARS],
        "stderr": stderr[:MAX_OUTPUT_CHARS],
        "truncated_output": len(stdout) > MAX_OUTPUT_CHARS or len(stderr) > MAX_OUTPUT_CHARS,
        "duration_ms": int((time.monotonic() - started) * 1000),
        "cwd": str(cwd) if cwd else None,
    }


def resolve_command_cwd(
    data_dir: Path,
    repo_root: Path,
    wire_cwd: str | None,
) -> Path:
    """Resolve the working directory: default repo root, 'data' for the data repo,
    or a sandboxed wire path inside either root."""
    cleaned = (wire_cwd or "").strip()
    if not cleaned:
        return repo_root
    if cleaned == "data":
        return data_dir
    target, _kind, _wire = resolve_fs_path(data_dir, cleaned, allow_root=True, repo_root=repo_root)
    if not target.is_dir():
        raise HTTPException(status_code=400, detail="cwd is not a directory")
    return target


class ExecRequest(BaseModel):
    command: str
    cwd: str | None = None
    timeout: float = 60.0


def create_exec_router(
    get_data_dir: Callable[[], Path],
    get_repo_root: Callable[[], Path] | None = None,
) -> APIRouter:
    router = APIRouter(prefix="/api", tags=["exec"])

    @router.post("/exec")
    def exec_run(req: ExecRequest) -> dict:
        data_dir = get_data_dir()
        repo_root = get_repo_root() if get_repo_root is not None else data_dir
        cwd = resolve_command_cwd(data_dir, repo_root, req.cwd)
        return run_command_core(req.command, cwd=cwd, timeout=req.timeout)

    return router
