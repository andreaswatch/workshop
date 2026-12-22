"""Sandboxed Virtual File System (VFS) & Git API scoped to workshop data_dir and the Workshop OS repo root.

Wire paths are either data-relative (``specs/machines/M-001-....yaml``) or OS-prefixed
(``@os/backend/fs_api.py``); the ``@os`` prefix selects the Workshop OS repository root
(``backend/``, ``web/``, ``scripts/``, ...) instead of the private workshop-data directory.
Unprefixed paths keep their historical meaning, so existing clients are unaffected.

The core operations (``fs_read_core`` & friends) are shared by the REST router below
and by the MCP layer (``backend/mcp_api.py``), so browser sessions and external MCP
agents exercise exactly the same sandboxed file access.
"""

from __future__ import annotations

import fnmatch
import hashlib
import mimetypes
import os
import re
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
MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024  # skip files larger than 2 MiB in content search
MAX_SEARCH_RESULTS = 500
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


# ---------------------------------------------------------------------------
# Core operations (shared by the REST router and the MCP layer)
# ---------------------------------------------------------------------------

def fs_read_core(
    data_dir: Path,
    repo_root: Path,
    rel_path: str,
    *,
    offset: int | None = None,
    limit: int | None = None,
) -> dict[str, Any]:
    """Read a file and return its metadata plus text content (optionally a line slice)."""
    target, kind, wire = resolve_fs_path(data_dir, rel_path, repo_root=repo_root)
    if not target.exists() or not target.is_file():
        raise HTTPException(status_code=404, detail="File not found")

    size = target.stat().st_size
    if size > MAX_TEXT_READ_BYTES:
        raise HTTPException(status_code=413, detail="File exceeds 16 MiB inline read limit; use raw=true")

    ctype, _ = mimetypes.guess_type(str(target))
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

    text = raw_bytes.decode("utf-8", errors="replace")
    payload: dict[str, Any] = {
        "path": wire,
        "root": kind,
        "name": target.name,
        "binary": False,
        "size": size,
        "mtime": mtime,
        "etag": etag,
        "mime": ctype or "text/plain",
    }
    if offset is not None or limit is not None:
        lines = text.splitlines()
        start_idx = max((offset or 1) - 1, 0)
        end_idx = start_idx + limit if limit is not None else len(lines)
        payload.update(
            {
                "content": "\n".join(lines[start_idx:end_idx]),
                "line_start": start_idx + 1,
                "line_end": min(end_idx, len(lines)),
                "total_lines": len(lines),
            }
        )
    else:
        payload["content"] = text
    return payload


def fs_write_core(
    data_dir: Path,
    repo_root: Path,
    rel_path: str,
    content: str,
    *,
    expected_etag: str | None = None,
    create_parents: bool = True,
) -> dict[str, Any]:
    """Write text content to a file atomically (temp file + rename) inside the sandbox."""
    target, kind, wire = resolve_fs_path(data_dir, rel_path, repo_root=repo_root)
    payload_bytes = content.encode("utf-8")
    if len(payload_bytes) > MAX_WRITE_BYTES:
        raise HTTPException(status_code=413, detail="File exceeds maximum write size (20 MiB)")

    if target.exists() and target.is_dir():
        raise HTTPException(status_code=400, detail="Target path is a directory")

    if expected_etag is not None and target.exists():
        current_etag = compute_etag(target.read_bytes())
        if current_etag != expected_etag:
            raise HTTPException(
                status_code=409,
                detail="File was modified on disk since it was loaded (etag mismatch)",
            )

    if create_parents:
        target.parent.mkdir(parents=True, exist_ok=True)
    elif not target.parent.exists():
        raise HTTPException(status_code=404, detail="Parent directory does not exist")

    tmp_fd, tmp_name = tempfile.mkstemp(prefix=".ws-write-", dir=str(target.parent))
    try:
        with os.fdopen(tmp_fd, "wb") as fh:
            fh.write(payload_bytes)
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise

    return {
        "ok": True,
        "path": wire,
        "root": kind,
        "size": len(payload_bytes),
        "mtime": int(target.stat().st_mtime),
        "etag": compute_etag(payload_bytes),
    }


def fs_tree_core(
    data_dir: Path,
    repo_root: Path,
    rel_path: str,
    *,
    depth: int = 4,
    include_hidden: bool = False,
) -> dict[str, Any]:
    """Build a directory tree node for a path inside either sandboxed root."""
    target, kind, wire = resolve_fs_path(data_dir, rel_path, repo_root=repo_root, allow_root=True)
    if not target.exists():
        raise HTTPException(status_code=404, detail="Path not found")
    if not target.is_dir():
        raise HTTPException(status_code=400, detail="Path is not a directory")
    root_dir = repo_root if kind == "os" else data_dir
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


def fs_mkdir_core(data_dir: Path, repo_root: Path, rel_path: str) -> dict[str, Any]:
    target, kind, wire = resolve_fs_path(data_dir, rel_path, repo_root=repo_root)
    if target.exists():
        raise HTTPException(status_code=409, detail="Path already exists")
    target.mkdir(parents=True, exist_ok=False)
    return {"ok": True, "path": wire, "root": kind}


def fs_move_core(data_dir: Path, repo_root: Path, src: str, dst: str) -> dict[str, Any]:
    src_target, src_kind, src_wire = resolve_fs_path(data_dir, src, repo_root=repo_root)
    dst_target, dst_kind, dst_wire = resolve_fs_path(data_dir, dst, repo_root=repo_root)
    if src_kind != dst_kind:
        raise HTTPException(status_code=400, detail="Move across workshop-data and Workshop OS roots is not permitted")
    if not src_target.exists():
        raise HTTPException(status_code=404, detail="Source path not found")
    if dst_target.exists():
        raise HTTPException(status_code=409, detail="Destination path already exists")
    dst_target.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(src_target), str(dst_target))
    return {"ok": True, "src": src_wire, "dst": dst_wire}


def fs_delete_core(data_dir: Path, repo_root: Path, rel_path: str) -> dict[str, Any]:
    target, kind, wire = resolve_fs_path(data_dir, rel_path, repo_root=repo_root)
    if not target.exists():
        raise HTTPException(status_code=404, detail="Path not found")
    if target.is_dir():
        shutil.rmtree(target)
    else:
        target.unlink()
    return {"ok": True, "path": wire, "root": kind}


def fs_search_core(
    data_dir: Path,
    repo_root: Path,
    rel_path: str,
    pattern: str,
    *,
    include: str = "",
    max_results: int = 100,
) -> dict[str, Any]:
    """Regex content search under a sandboxed root, grep-style (path, line, text)."""
    target, kind, wire = resolve_fs_path(data_dir, rel_path, repo_root=repo_root, allow_root=True)
    if not target.exists():
        raise HTTPException(status_code=404, detail="Path not found")
    if not pattern.strip():
        raise HTTPException(status_code=400, detail="Search pattern must not be empty")
    try:
        rx = re.compile(pattern)
    except re.error as exc:
        raise HTTPException(status_code=400, detail=f"Invalid regex: {exc}") from exc

    include_globs = [g.strip() for g in (include or "").split(",") if g.strip()]
    max_results = max(1, min(int(max_results), MAX_SEARCH_RESULTS))
    root_dir = (repo_root if kind == "os" else data_dir).resolve()
    exclude_paths: set[Path] = set()
    if kind == "os":
        data_resolved = data_dir.resolve()
        if data_resolved != root_dir and data_resolved.is_relative_to(root_dir):
            exclude_paths.add(data_resolved)

    matches: list[dict[str, Any]] = []
    files_searched = 0
    truncated = False
    walk_dir = target if target.is_dir() else target.parent
    for file_path in sorted(walk_dir.rglob("*")):
        if truncated:
            break
        try:
            resolved = file_path.resolve()
        except OSError:
            continue
        if not resolved.is_relative_to(root_dir) or any(p in exclude_paths for p in resolved.parents):
            continue
        rel_parts = resolved.relative_to(root_dir).parts
        if any(part in SKIP_NAMES for part in rel_parts):
            continue
        if not file_path.is_file():
            continue
        if include_globs and not any(fnmatch.fnmatch(file_path.name, g) for g in include_globs):
            continue
        try:
            if file_path.stat().st_size > MAX_SEARCH_FILE_BYTES:
                continue
            raw = file_path.read_bytes()
        except OSError:
            continue
        if b"\x00" in raw[:4096]:
            continue
        files_searched += 1
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            text = raw.decode("utf-8", errors="replace")
        rel_wire = wire_path(kind, resolved.relative_to(root_dir).as_posix())
        for line_no, line in enumerate(text.splitlines(), start=1):
            if rx.search(line):
                matches.append({"path": rel_wire, "line": line_no, "text": line.strip()[:400]})
                if len(matches) >= max_results:
                    truncated = True
                    break

    return {
        "root": wire,
        "pattern": pattern,
        "matches": matches,
        "match_count": len(matches),
        "files_searched": files_searched,
        "truncated": truncated,
    }


def git_status_core(data_dir: Path) -> dict[str, Any]:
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


def git_diff_core(data_dir: Path, rel_path: str | None = None) -> dict[str, Any]:
    if not (data_dir / ".git").exists():
        return {"is_git": False, "diff": ""}
    cmd = ["git", "diff"]
    if rel_path:
        if is_os_wire_path(rel_path):
            raise HTTPException(status_code=400, detail="Git diff is only available for workshop-data paths")
        target = safe_resolve(data_dir, rel_path)
        cmd.extend(["--", target.relative_to(data_dir.resolve()).as_posix()])
    proc = subprocess.run(cmd, cwd=str(data_dir), capture_output=True, text=True, timeout=15)
    return {"is_git": True, "diff": proc.stdout}


def git_commit_core(data_dir: Path, message: str, paths: list[str] | None = None) -> dict[str, Any]:
    if not (data_dir / ".git").exists():
        raise HTTPException(status_code=400, detail="Data directory is not a Git repository")
    msg = (message or "").strip()
    if not msg:
        raise HTTPException(status_code=400, detail="Commit message cannot be empty")
    if paths:
        if any(is_os_wire_path(p) for p in paths):
            raise HTTPException(status_code=400, detail="Git commit is only available for workshop-data paths")
        safe_paths = [safe_resolve(data_dir, p).relative_to(data_dir.resolve()).as_posix() for p in paths]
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
        raise HTTPException(
            status_code=400,
            detail=commit_proc.stderr.strip() or commit_proc.stdout.strip() or "git commit failed",
        )
    return {"ok": True, "stdout": commit_proc.stdout.strip()}


# ---------------------------------------------------------------------------
# REST router (browser shell, loopback)
# ---------------------------------------------------------------------------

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

    async def _notify(event: str, path: str) -> None:
        if on_fs_change is not None:
            await on_fs_change({"event": event, "path": path})

    @router.get("/tree")
    def fs_tree(
        path: str = Query(default=""),
        depth: int = Query(default=4, ge=1, le=10),
        include_hidden: bool = Query(default=False),
    ) -> dict:
        return fs_tree_core(get_data_dir(), _repo_root(), path, depth=depth, include_hidden=include_hidden)

    @router.get("/read")
    def fs_read(
        path: str = Query(...),
        raw: bool = Query(default=False),
        offset: int | None = Query(default=None, ge=1),
        limit: int | None = Query(default=None, ge=1),
    ):
        data_dir = get_data_dir()
        if raw:
            target, _kind, _wire = resolve_fs_path(data_dir, path, repo_root=_repo_root())
            if not target.exists() or not target.is_file():
                raise HTTPException(status_code=404, detail="File not found")
            ctype, _ = mimetypes.guess_type(str(target))
            return FileResponse(path=target, media_type=ctype or "application/octet-stream", filename=target.name)
        return fs_read_core(data_dir, _repo_root(), path, offset=offset, limit=limit)

    @router.get("/search")
    def fs_search(
        pattern: str = Query(...),
        path: str = Query(default=""),
        include: str = Query(default=""),
        max_results: int = Query(default=100, ge=1, le=MAX_SEARCH_RESULTS),
    ) -> dict:
        return fs_search_core(
            get_data_dir(),
            _repo_root(),
            path,
            pattern,
            include=include,
            max_results=max_results,
        )

    @router.put("/write")
    async def fs_write(req: WriteFileRequest) -> dict:
        result = fs_write_core(
            get_data_dir(),
            _repo_root(),
            req.path,
            req.content,
            expected_etag=req.expected_etag,
            create_parents=req.create_parents,
        )
        await _notify("write", result["path"])
        return result

    @router.post("/mkdir")
    async def fs_mkdir(req: MkdirRequest) -> dict:
        result = fs_mkdir_core(get_data_dir(), _repo_root(), req.path)
        await _notify("mkdir", result["path"])
        return result

    @router.post("/move")
    async def fs_move(req: MoveRequest) -> dict:
        result = fs_move_core(get_data_dir(), _repo_root(), req.src, req.dst)
        await _notify("move", result["dst"])
        return result

    @router.delete("/delete")
    async def fs_delete(path: str = Query(...)) -> dict:
        result = fs_delete_core(get_data_dir(), _repo_root(), path)
        await _notify("delete", result["path"])
        return result

    @router.post("/upload")
    async def fs_upload(dir_path: str = Form(default=""), file: UploadFile = File(...)) -> dict:
        data_dir = get_data_dir()
        parent, kind, parent_wire = resolve_fs_path(data_dir, dir_path, allow_root=True, repo_root=_repo_root())
        if not parent.exists() or not parent.is_dir():
            raise HTTPException(status_code=404, detail="Target directory not found")
        filename = Path(file.filename or "upload.bin").name
        if not filename or filename in (".", "..") or filename in FORBIDDEN_SEGMENTS:
            raise HTTPException(status_code=400, detail="Invalid filename")
        inner = f"{parent_wire[len(OS_PREFIX):].strip('/')}/{filename}" if kind == "os" else f"{parent_wire}/{filename}"
        target, _kind, wire = resolve_fs_path(data_dir, wire_path(kind, inner.lstrip("/")), repo_root=_repo_root())
        content = await file.read()
        if len(content) > MAX_WRITE_BYTES:
            raise HTTPException(status_code=413, detail="Uploaded file exceeds 20 MiB limit")
        target.write_bytes(content)
        await _notify("upload", wire)
        return {"ok": True, "path": wire, "root": kind, "size": len(content), "etag": compute_etag(content)}

    @router.get("/git/status")
    def fs_git_status() -> dict:
        return git_status_core(get_data_dir())

    @router.get("/git/diff")
    def fs_git_diff(path: str | None = Query(default=None)) -> dict:
        return git_diff_core(get_data_dir(), path)

    @router.post("/git/commit")
    def fs_git_commit(req: GitCommitRequest) -> dict:
        return git_commit_core(get_data_dir(), req.message, req.paths)

    return router
