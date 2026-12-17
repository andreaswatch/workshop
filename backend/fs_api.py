"""Sandboxed Virtual File System (VFS) & Git API scoped to workshop data_dir."""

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
SKIP_NAMES = {".git", "__pycache__", "node_modules"}

TEXT_EXTENSIONS = {
    ".yaml", ".yml", ".md", ".txt", ".json", ".sc", ".toml", ".ini", ".cfg",
    ".py", ".js", ".ts", ".tsx", ".jsx", ".css", ".html", ".xml", ".svg",
    ".sh", ".bash", ".csv", ".tsv", ".gcode", ".nc", ".c", ".h", ".cpp",
    ".hpp", ".rs", ".kicad_pcb", ".kicad_sch", ".kicad_pro", ".log",
}


def compute_etag(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()[:24]


def safe_resolve(data_dir: Path, rel_path: str, *, allow_root: bool = False) -> Path:
    """Resolve rel_path strictly inside data_dir, blocking traversal and .git access."""
    root = data_dir.resolve()
    cleaned = (rel_path or "").strip().lstrip("/")
    if not cleaned:
        if allow_root:
            return root
        raise HTTPException(status_code=400, detail="Path must not be empty")

    raw_parts = Path(cleaned).parts
    if any(part in ("..", ".git") for part in raw_parts):
        raise HTTPException(status_code=403, detail="Forbidden path segment")

    candidate = (root / cleaned).resolve()
    if not candidate.is_relative_to(root):
        raise HTTPException(status_code=403, detail="Path escapes workshop data directory")
    if candidate == root and not allow_root:
        raise HTTPException(status_code=403, detail="Operation not permitted on data root")
    if any(part == ".git" for part in candidate.relative_to(root).parts):
        raise HTTPException(status_code=403, detail="Access to .git is forbidden")
    return candidate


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


def _build_tree_node(data_dir: Path, path: Path, depth: int, include_hidden: bool) -> dict[str, Any]:
    root = data_dir.resolve()
    rel = "" if path == root else path.relative_to(root).as_posix()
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
                    if not child.resolve().is_relative_to(root):
                        continue
                    children.append(_build_tree_node(data_dir, child, depth - 1, include_hidden))
                except OSError:
                    continue
        return {
            "name": path.name or "data",
            "path": rel,
            "type": "dir",
            "mtime": int(st.st_mtime),
            "children": children,
        }

    lower_name = path.name.lower()
    ext = ".sc.json" if lower_name.endswith(".sc.json") else path.suffix.lower()
    return {
        "name": path.name,
        "path": rel,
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


def create_fs_router(get_data_dir, on_fs_change=None) -> APIRouter:
    router = APIRouter(prefix="/api/fs", tags=["filesystem"])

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
        target = safe_resolve(data_dir, path, allow_root=True)
        if not target.exists():
            raise HTTPException(status_code=404, detail="Path not found")
        if not target.is_dir():
            raise HTTPException(status_code=400, detail="Path is not a directory")
        return {
            "root": path.strip("/"),
            "tree": _build_tree_node(data_dir, target, depth, include_hidden),
        }

    @router.get("/read")
    def fs_read(path: str = Query(...), raw: bool = Query(default=False)):
        data_dir = get_data_dir()
        target = safe_resolve(data_dir, path)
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
                "path": target.relative_to(data_dir.resolve()).as_posix(),
                "name": target.name,
                "binary": True,
                "content": None,
                "size": size,
                "mtime": mtime,
                "etag": etag,
                "mime": ctype or "application/octet-stream",
            }

        return {
            "path": target.relative_to(data_dir.resolve()).as_posix(),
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
        data_dir = get_data_dir()
        target = safe_resolve(data_dir, req.path)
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

        rel = target.relative_to(data_dir.resolve()).as_posix()
        await _notify("write", rel)
        return {
            "ok": True,
            "path": rel,
            "size": len(payload),
            "mtime": int(target.stat().st_mtime),
            "etag": compute_etag(payload),
        }

    @router.post("/mkdir")
    async def fs_mkdir(req: MkdirRequest) -> dict:
        data_dir = get_data_dir()
        target = safe_resolve(data_dir, req.path)
        if target.exists():
            raise HTTPException(status_code=409, detail="Path already exists")
        target.mkdir(parents=True, exist_ok=False)
        rel = target.relative_to(data_dir.resolve()).as_posix()
        await _notify("mkdir", rel)
        return {"ok": True, "path": rel}

    @router.post("/move")
    async def fs_move(req: MoveRequest) -> dict:
        data_dir = get_data_dir()
        src = safe_resolve(data_dir, req.src)
        dst = safe_resolve(data_dir, req.dst)
        if not src.exists():
            raise HTTPException(status_code=404, detail="Source path not found")
        if dst.exists():
            raise HTTPException(status_code=409, detail="Destination path already exists")
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(src), str(dst))
        rel_dst = dst.relative_to(data_dir.resolve()).as_posix()
        await _notify("move", rel_dst)
        return {"ok": True, "src": src.relative_to(data_dir.resolve()).as_posix(), "dst": rel_dst}

    @router.delete("/delete")
    async def fs_delete(path: str = Query(...)) -> dict:
        data_dir = get_data_dir()
        target = safe_resolve(data_dir, path)
        if not target.exists():
            raise HTTPException(status_code=404, detail="Path not found")
        rel = target.relative_to(data_dir.resolve()).as_posix()
        if target.is_dir():
            shutil.rmtree(target)
        else:
            target.unlink()
        await _notify("delete", rel)
        return {"ok": True, "path": rel}

    @router.post("/upload")
    async def fs_upload(dir_path: str = Form(default=""), file: UploadFile = File(...)) -> dict:
        data_dir = get_data_dir()
        parent = safe_resolve(data_dir, dir_path, allow_root=True)
        if not parent.exists() or not parent.is_dir():
            raise HTTPException(status_code=404, detail="Target directory not found")
        filename = Path(file.filename or "upload.bin").name
        if not filename or filename in (".", "..", ".git"):
            raise HTTPException(status_code=400, detail="Invalid filename")
        rel = f"{dir_path.strip('/')}/{filename}".lstrip("/")
        target = safe_resolve(data_dir, rel)
        content = await file.read()
        if len(content) > MAX_WRITE_BYTES:
            raise HTTPException(status_code=413, detail="Uploaded file exceeds 20 MiB limit")
        target.write_bytes(content)
        rel_out = target.relative_to(data_dir.resolve()).as_posix()
        await _notify("upload", rel_out)
        return {"ok": True, "path": rel_out, "size": len(content), "etag": compute_etag(content)}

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
