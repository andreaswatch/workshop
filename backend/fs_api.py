"""Sandboxed Virtual File System (VFS) & Git API scoped to workshop data_dir and the Workshop OS repo root.

Wire paths are either data-relative (``specs/machines/M-001-....yaml``) or OS-prefixed
(``@os/backend/fs_api.py``); the ``@os`` prefix selects the Workshop OS repository root
(``backend/``, ``web/``, ``scripts/``, ...) instead of the private workshop-data directory.
Unprefixed paths keep their historical meaning, so existing clients are unaffected.
"""

from __future__ import annotations

import hashlib
import mimetypes
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

MAX_TEXT_READ_BYTES = 16 * 1024 * 1024  # 16 MiB (matches SolidCraft JSON limit)
MAX_WRITE_BYTES = 20 * 1024 * 1024      # 20 MiB
SKIP_NAMES = {".git", "__pycache__", "node_modules", ".venv", ".pytest_cache"}

REPO_ROOT = Path(__file__).resolve().parent.parent
OS_PREFIX = "@os"
FORBIDDEN_SEGMENTS = frozenset(SKIP_NAMES)

TEXT_EXTENSIONS = {
    ".yaml", ".yml", ".md", ".txt", ".json", ".toml", ".ini", ".cfg",
    ".py", ".js", ".ts", ".tsx", ".jsx", ".css", ".html", ".xml", ".svg",
    ".sh", ".bash", ".csv", ".tsv", ".gcode", ".nc", ".c", ".h", ".cpp",
    ".hpp", ".rs", ".kicad_pcb", ".kicad_sch", ".kicad_pro", ".log",
}


def compute_etag(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:24]


def _resolve_in_root(root: Path, inner: str, label: str, *, allow_root: bool = False) -> Path:
    """Resolve ``inner`` strictly inside ``root``, blocking traversal and forbidden segments."""
    resolved_root = root.resolve()
    cleaned = (inner or "").strip().lstrip("/")
    if not cleaned:
        if allow_root:
            return resolved_root
        raise HTTPException(status_code=400, detail="Path must not be empty")

    raw_parts = Path(cleaned).parts
    if any(part == ".." or part in FORBIDDEN_SEGMENTS for part in raw_parts):
        raise HTTPException(status_code=403, detail="Forbidden path segment")

    candidate = (resolved_root / cleaned).resolve()
    if not candidate.is_relative_to(resolved_root):
        raise HTTPException(status_code=403, detail=f"Path escapes {label} directory")
    if candidate == resolved_root and not allow_root:
        raise HTTPException(status_code=403, detail=f"Operation not permitted on {label} root")
    return candidate


def split_wire_path(data_dir: Path, rel_path: str, repo_root: Path | None = None) -> tuple[Path, str, str]:
    """Split a wire path into (root, kind, inner) where kind is ``data`` or ``os``."""
    root = (repo_root or REPO_ROOT).resolve()
    cleaned = (rel_path or "").strip().lstrip("/")
    if cleaned == OS_PREFIX or cleaned.startswith(f"{OS_PREFIX}/"):
        return root, "os", cleaned[len(OS_PREFIX):].lstrip("/")
    return data_dir.resolve(), "data", cleaned


def is_os_wire_path(rel_path: str) -> bool:
    cleaned = (rel_path or "").strip().lstrip("/")
    return cleaned == OS_PREFIX or cleaned.startswith(f"{OS_PREFIX}/")


def wire_path(kind: str, inner: str) -> str:
    inner = (inner or "").strip("/")
    if kind == "os":
        return f"{OS_PREFIX}/{inner}" if inner else OS_PREFIX
    return inner


def resolve_fs_path(
    data_dir: Path,
    rel_path: str,
    *,
    allow_root: bool = False,
    repo_root: Path | None = None,
) -> tuple[Path, str, str]:
    """Resolve a wire path to (absolute target, root kind, canonical wire path).

    OS paths (``@os/...``) are sandboxed to the Workshop OS repository root. When the
    private data directory lives inside that repository (the default ``./data`` layout),
    the data subtree is excluded from the OS root so it stays reachable only via its
    unprefixed data paths and cannot be deleted or moved through the OS tree.
    """
    root, kind, inner = split_wire_path(data_dir, rel_path, repo_root)
    label = "Workshop OS" if kind == "os" else "workshop data"
    target = _resolve_in_root(root, inner, label, allow_root=allow_root)
    if kind == "os":
        data_resolved = data_dir.resolve()
        if data_resolved != root and (target == data_resolved or target.is_relative_to(data_resolved)):
            raise HTTPException(
                status_code=403,
                detail="Workshop-data directory is not accessible via @os paths; use the unprefixed data path",
            )
    rel_inner = "" if target == root else target.relative_to(root).as_posix()
    return target, kind, wire_path(kind, rel_inner)


def safe_resolve(data_dir: Path, rel_path: str, *, allow_root: bool = False) -> Path:
    """Resolve rel_path strictly inside data_dir (data-only; kept for CAD file serving)."""
    return _resolve_in_root(data_dir, (rel_path or "").strip().lstrip("/"), "workshop data", allow_root=allow_root)


def _is_probably_text(path: Path, raw: bytes) -> bool:
    if path.suffix.lower() in TEXT_EXTENSIONS or path.name.lower().endswith(".sc.json"):
        return True
    if b"\x00" in raw[:4096]:
        return False
    try:
        raw[:4096].decode("utf-8")
        return True
    except UnicodeDecodeError:
        return False


def _build_tree_node(
    root_dir: Path,
    path: Path,
    depth: int,
    include_hidden: bool,
    *,
    root_kind: str = "data",
    exclude_paths: frozenset[Path] = frozenset(),
) -> dict[str, Any]:
    root = root_dir.resolve()
    rel = "" if path == root else path.relative_to(root).as_posix()
    wire = wire_path(root_kind, rel)
    st = path.stat()
    if path.is_dir():
        children: list[dict[str, Any]] = []
        if depth > 0:
            entries = sorted(path.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
            for child in entries:
                if child.name in SKIP_NAMES:
                    continue
                if not include_hidden and child.name.startswith("."):
                    continue
                try:
                    resolved_child = child.resolve()
                    if not resolved_child.is_relative_to(root):
                        continue
                    if resolved_child in exclude_paths:
                        continue
                    children.append(
                        _build_tree_node(
                            root,
                            child,
                            depth - 1,
                            include_hidden,
                            root_kind=root_kind,
                            exclude_paths=exclude_paths,
                        )
                    )
                except OSError:
                    continue
        return {
            "name": path.name or root.name or "root",
            "path": wire,
            "root": root_kind,
            "type": "dir",
            "mtime": int(st.st_mtime),
            "children": children,
        }

    lower_name = path.name.lower()
    ext = ".sc.json" if lower_name.endswith(".sc.json") else path.suffix.lower()
    return {
        "name": path.name,
        "path": wire,
        "root": root_kind,
        "type": "file",
        "ext": ext,
        "size": st.st_size,
        "mtime": int(st.st_mtime),
    }


class WriteFileRequest(BaseModel):
    path: str
    content: str
    expected_etag: str | None = None
    create_parents: bool = True


class MkdirRequest(BaseModel):
    path: str


class MoveRequest(BaseModel):
    src: str
    dst: str


class GitCommitRequest(BaseModel):
    message: str
    paths: list[str] | None = None


def create_fs_router(get_data_dir, on_fs_change=None, get_repo_root=None) -> APIRouter:
    router = APIRouter(prefix="/api/fs", tags=["filesystem"])

    def _repo_root() -> Path:
        return get_repo_root() if get_repo_root is not None else REPO_ROOT

    def _resolve(rel_path: str, *, allow_root: bool = False) -> tuple[Path, str, str]:
        return resolve_fs_path(get_data_dir(), rel_path, allow_root=allow_root, repo_root=_repo_root())

    async def _notify(event: str, path: str) -> None:
        if on_fs_change is not None:
            await on_fs_change({"event": event, "path": path})

    @router.get("/tree")
    def fs_tree(
        path: str = Query(default=""),
        depth: int = Query(default=4, ge=1, le=10),
        include_hidden: bool = Query(default=False),
    ) -> dict:
        data_dir = get_data_dir()
        target, kind, wire = _resolve(path, allow_root=True)
        if not target.exists():
            raise HTTPException(status_code=404, detail="Path not found")
        if not target.is_dir():
            raise HTTPException(status_code=400, detail="Path is not a directory")
        root_dir = _repo_root() if kind == "os" else data_dir
        exclude_paths = frozenset()
        if kind == "os":
            data_resolved = data_dir.resolve()
            if data_resolved != root_dir.resolve() and data_resolved.is_relative_to(root_dir.resolve()):
                exclude_paths = frozenset({data_resolved})
        return {
            "root": wire,
            "tree": _build_tree_node(
                root_dir,
                target,
                depth,
                include_hidden,
                root_kind=kind,
                exclude_paths=exclude_paths,
            ),
        }

    @router.get("/read")
    def fs_read(path: str = Query(...), raw: bool = Query(default=False)):
        target, kind, wire = _resolve(path)
        if not target.exists() or not target.is_file():
            raise HTTPException(status_code=404, detail="File not found")

        ctype, _ = mimetypes.guess_type(str(target))
        if raw:
            return FileResponse(path=target, media_type=ctype or "application/octet-stream", filename=target.name)

        size = target.stat().st_size
        if size > MAX_TEXT_READ_BYTES:
            raise HTTPException(status_code=413, detail="File exceeds 16 MiB inline read limit; use raw=true")

        raw_bytes = target.read_bytes()
        etag = compute_etag(raw_bytes)
        mtime = int(target.stat().st_mtime)
        if not _is_probably_text(target, raw_bytes):
            return {
                "path": wire,
                "root": kind,
                "name": target.name,
                "binary": True,
                "content": None,
                "size": size,
                "mtime": mtime,
                "etag": etag,
                "mime": ctype or "application/octet-stream",
            }

        return {
            "path": wire,
            "root": kind,
            "name": target.name,
            "binary": False,
            "content": raw_bytes.decode("utf-8", errors="replace"),
            "size": size,
            "mtime": mtime,
            "etag": etag,
            "mime": ctype or "text/plain",
        }

    @router.put("/write")
    async def fs_write(req: WriteFileRequest) -> dict:
        target, _kind, wire = _resolve(req.path)
        payload = req.content.encode("utf-8")
        if len(payload) > MAX_WRITE_BYTES:
            raise HTTPException(status_code=413, detail="File exceeds maximum write size (20 MiB)")

        if target.exists() and target.is_dir():
            raise HTTPException(status_code=400, detail="Target path is a directory")

        if req.expected_etag is not None and target.exists():
            current_etag = compute_etag(target.read_bytes())
            if current_etag != req.expected_etag:
                raise HTTPException(
                    status_code=409,
                    detail="File was modified on disk since it was loaded (etag mismatch)",
                )

        if req.create_parents:
            target.parent.mkdir(parents=True, exist_ok=True)
        elif not target.parent.exists():
            raise HTTPException(status_code=404, detail="Parent directory does not exist")

        # Atomic write via temp file in same directory
        tmp_fd, tmp_name = tempfile.mkstemp(prefix=".ws-write-", dir=str(target.parent))
        try:
            with os.fdopen(tmp_fd, "wb") as fh:
                fh.write(payload)
            os.replace(tmp_name, target)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

        await _notify("write", wire)
        return {
            "ok": True,
            "path": wire,
            "root": _kind,
            "size": len(payload),
            "mtime": int(target.stat().st_mtime),
            "etag": compute_etag(payload),
        }

    @router.post("/mkdir")
    async def fs_mkdir(req: MkdirRequest) -> dict:
        target, kind, wire = _resolve(req.path)
        if target.exists():
            raise HTTPException(status_code=409, detail="Path already exists")
        target.mkdir(parents=True, exist_ok=False)
        await _notify("mkdir", wire)
        return {"ok": True, "path": wire, "root": kind}

    @router.post("/move")
    async def fs_move(req: MoveRequest) -> dict:
        src, src_kind, src_wire = _resolve(req.src)
        dst, dst_kind, dst_wire = _resolve(req.dst)
        if src_kind != dst_kind:
            raise HTTPException(status_code=400, detail="Move across workshop-data and Workshop OS roots is not permitted")
        if not src.exists():
            raise HTTPException(status_code=404, detail="Source path not found")
        if dst.exists():
            raise HTTPException(status_code=409, detail="Destination path already exists")
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(src), str(dst))
        await _notify("move", dst_wire)
        return {"ok": True, "src": src_wire, "dst": dst_wire}

    @router.delete("/delete")
    async def fs_delete(path: str = Query(...)) -> dict:
        target, kind, wire = _resolve(path)
        if not target.exists():
            raise HTTPException(status_code=404, detail="Path not found")
        if target.is_dir():
            shutil.rmtree(target)
        else:
            target.unlink()
        await _notify("delete", wire)
        return {"ok": True, "path": wire, "root": kind}

    @router.post("/upload")
    async def fs_upload(dir_path: str = Form(default=""), file: UploadFile = File(...)) -> dict:
        parent, kind, parent_wire = _resolve(dir_path, allow_root=True)
        if not parent.exists() or not parent.is_dir():
            raise HTTPException(status_code=404, detail="Target directory not found")
        filename = Path(file.filename or "upload.bin").name
        if not filename or filename in (".", "..") or filename in FORBIDDEN_SEGMENTS:
            raise HTTPException(status_code=400, detail="Invalid filename")
        inner = f"{parent_wire[len(OS_PREFIX):].strip('/')}/{filename}" if kind == "os" else f"{parent_wire}/{filename}"
        target, _kind, wire = _resolve(wire_path(kind, inner.lstrip("/")))
        content = await file.read()
        if len(content) > MAX_WRITE_BYTES:
            raise HTTPException(status_code=413, detail="Uploaded file exceeds 20 MiB limit")
        target.write_bytes(content)
        await _notify("upload", wire)
        return {"ok": True, "path": wire, "root": kind, "size": len(content), "etag": compute_etag(content)}

    @router.get("/git/status")
    def fs_git_status() -> dict:
        data_dir = get_data_dir()
        if not (data_dir / ".git").exists():
            return {"is_git": False, "branch": None, "clean": True, "changes": []}
        try:
            branch_proc = subprocess.run(
                ["git", "rev-parse", "--abbrev-ref", "HEAD"],
                cwd=str(data_dir),
                capture_output=True,
                text=True,
                timeout=10,
            )
            status_proc = subprocess.run(
                ["git", "status", "--porcelain=v1"],
                cwd=str(data_dir),
                capture_output=True,
                text=True,
                timeout=10,
            )
            changes = []
            for line in status_proc.stdout.splitlines():
                if len(line) >= 4:
                    changes.append({"status": line[:2].strip() or "M", "path": line[3:].strip()})
            return {
                "is_git": True,
                "branch": branch_proc.stdout.strip() or "main",
                "clean": len(changes) == 0,
                "changes": changes,
            }
        except Exception as exc:
            return {"is_git": True, "error": str(exc), "clean": False, "changes": []}

    @router.get("/git/diff")
    def fs_git_diff(path: str | None = Query(default=None)) -> dict:
        data_dir = get_data_dir()
        if not (data_dir / ".git").exists():
            return {"is_git": False, "diff": ""}
        cmd = ["git", "diff"]
        if path:
            if is_os_wire_path(path):
                raise HTTPException(status_code=400, detail="Git diff is only available for workshop-data paths")
            target = safe_resolve(data_dir, path)
            cmd.extend(["--", target.relative_to(data_dir.resolve()).as_posix()])
        proc = subprocess.run(cmd, cwd=str(data_dir), capture_output=True, text=True, timeout=15)
        return {"is_git": True, "diff": proc.stdout}

    @router.post("/git/commit")
    def fs_git_commit(req: GitCommitRequest) -> dict:
        data_dir = get_data_dir()
        if not (data_dir / ".git").exists():
            raise HTTPException(status_code=400, detail="Data directory is not a Git repository")
        msg = req.message.strip()
        if not msg:
            raise HTTPException(status_code=400, detail="Commit message cannot be empty")
        if req.paths:
            if any(is_os_wire_path(p) for p in req.paths):
                raise HTTPException(status_code=400, detail="Git commit is only available for workshop-data paths")
            safe_paths = [safe_resolve(data_dir, p).relative_to(data_dir.resolve()).as_posix() for p in req.paths]
            add_cmd = ["git", "add", "--", *safe_paths]
        else:
            add_cmd = ["git", "add", "-A"]

        add_proc = subprocess.run(add_cmd, cwd=str(data_dir), capture_output=True, text=True, timeout=15)
        if add_proc.returncode != 0:
            raise HTTPException(status_code=400, detail=add_proc.stderr.strip() or "git add failed")

        commit_proc = subprocess.run(
            ["git", "commit", "-m", msg],
            cwd=str(data_dir),
            capture_output=True,
            text=True,
            timeout=15,
        )
        if commit_proc.returncode != 0:
            raise HTTPException(status_code=400, detail=commit_proc.stderr.strip() or commit_proc.stdout.strip() or "git commit failed")
        return {"ok": True, "stdout": commit_proc.stdout.strip()}

    return router
