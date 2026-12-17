"""SolidCraft Web (WASM) discovery, metadata, and one-click GitHub release updater."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import tempfile
import threading
import urllib.request
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SOLIDCRAFT_LATEST_RELEASE_API = "https://api.github.com/repos/tangency-labs/solidcraft/releases/latest"
_SOLIDCRAFT_UPDATE_LOCK = threading.Lock()


def solidcraft_target_dir(explicit: str | None = None) -> Path:
    if explicit:
        return Path(explicit).expanduser().resolve()
    env_dir = os.environ.get("SOLIDCRAFT_WEB_DIR")
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    return (REPO_ROOT / "solidcraft-web").resolve()


def resolve_solidcraft_dir(explicit: str | None = None) -> Path | None:
    candidates = []
    if explicit:
        candidates.append(Path(explicit).expanduser())
    env_dir = os.environ.get("SOLIDCRAFT_WEB_DIR")
    if env_dir:
        candidates.append(Path(env_dir).expanduser())
    candidates.extend([REPO_ROOT / "solidcraft-web", Path.home() / "solidcraft-web"])
    for cand in candidates:
        resolved = cand.resolve()
        if (resolved / "index.html").exists():
            return resolved
    return None


def get_solidcraft_info(solidcraft_dir: Path | None) -> dict:
    if solidcraft_dir is None or not (solidcraft_dir / "index.html").exists():
        return {"available": False, "version": None, "tag": None}
    version = None
    tag = None
    build_json = solidcraft_dir / "build.json"
    if build_json.exists():
        try:
            version = json.loads(build_json.read_text(encoding="utf-8")).get("version")
        except Exception:
            pass
    tag_file = solidcraft_dir / ".release_tag"
    if tag_file.exists():
        tag = tag_file.read_text(encoding="utf-8").strip() or None
    if not tag and version:
        tag = "v" + version.split("-")[0]
    return {"available": True, "version": version, "tag": tag}


def update_solidcraft_web(target_dir: Path, force: bool = False) -> dict:
    with _SOLIDCRAFT_UPDATE_LOCK:
        req = urllib.request.Request(
            SOLIDCRAFT_LATEST_RELEASE_API,
            headers={"Accept": "application/vnd.github+json", "User-Agent": "WorkshopWebUI"},
        )
        with urllib.request.urlopen(req, timeout=25) as resp:
            release = json.loads(resp.read().decode("utf-8"))

        latest_tag = release.get("tag_name") or ""
        assets = release.get("assets") or []
        zip_asset = next(
            (a for a in assets if a.get("name", "").startswith("solidcraft-web-") and a.get("name", "").endswith(".zip")),
            None,
        )
        if not zip_asset:
            raise RuntimeError(f"No solidcraft-web-*.zip asset found in release {latest_tag or '(unknown)'}")

        current = get_solidcraft_info(target_dir if (target_dir / "index.html").exists() else None)
        if not force and current["available"] and latest_tag and current.get("tag") == latest_tag:
            return {
                "ok": True,
                "updated": False,
                "up_to_date": True,
                "tag": latest_tag,
                "version": current.get("version"),
                "message": f"SolidCraft Web is already up to date ({latest_tag}).",
            }

        expected_sha256 = None
        sums_asset = next((a for a in assets if a.get("name") == "SHA256SUMS.txt"), None)
        if sums_asset:
            sreq = urllib.request.Request(sums_asset["browser_download_url"], headers={"User-Agent": "WorkshopWebUI"})
            with urllib.request.urlopen(sreq, timeout=20) as sresp:
                for line in sresp.read().decode("utf-8", errors="replace").splitlines():
                    parts = line.strip().split()
                    if len(parts) >= 2 and parts[-1].lstrip("*") == zip_asset["name"]:
                        expected_sha256 = parts[0].lower()
                        break

        target_dir.parent.mkdir(parents=True, exist_ok=True)
        tmp_fd, tmp_zip_str = tempfile.mkstemp(prefix=".solidcraft-web-", suffix=".zip", dir=str(target_dir.parent))
        os.close(tmp_fd)
        tmp_zip = Path(tmp_zip_str)
        staging = target_dir.parent / ".solidcraft-web.staging"
        old_dir = target_dir.parent / ".solidcraft-web.old"
        try:
            dreq = urllib.request.Request(zip_asset["browser_download_url"], headers={"User-Agent": "WorkshopWebUI"})
            hasher = hashlib.sha256()
            with urllib.request.urlopen(dreq, timeout=300) as dresp, tmp_zip.open("wb") as out_fh:
                while chunk := dresp.read(262144):
                    out_fh.write(chunk)
                    hasher.update(chunk)
            if expected_sha256 and hasher.hexdigest().lower() != expected_sha256:
                raise RuntimeError(f"SHA-256 mismatch for {zip_asset['name']}")

            if staging.exists():
                shutil.rmtree(staging)
            staging.mkdir(parents=True)
            with zipfile.ZipFile(tmp_zip) as zf:
                staging_resolved = staging.resolve()
                for member in zf.infolist():
                    dest = (staging / member.filename).resolve()
                    if not dest.is_relative_to(staging_resolved):
                        raise RuntimeError(f"Unsafe path in zip archive: {member.filename}")
                zf.extractall(staging)

            ready_dir = staging
            if not (ready_dir / "index.html").exists():
                subdirs = [p for p in staging.iterdir() if p.is_dir() and (p / "index.html").exists()]
                if len(subdirs) == 1:
                    ready_dir = subdirs[0]
            if not (ready_dir / "index.html").exists():
                raise RuntimeError("Extracted SolidCraft Web archive does not contain index.html")

            if latest_tag:
                (ready_dir / ".release_tag").write_text(latest_tag + "\n", encoding="utf-8")

            if old_dir.exists():
                shutil.rmtree(old_dir)
            if target_dir.exists():
                target_dir.rename(old_dir)
            ready_dir.rename(target_dir)
            if old_dir.exists():
                shutil.rmtree(old_dir, ignore_errors=True)

            info = get_solidcraft_info(target_dir)
            return {
                "ok": True,
                "updated": True,
                "up_to_date": False,
                "tag": latest_tag,
                "asset": zip_asset["name"],
                "version": info.get("version"),
                "message": f"Installed {zip_asset['name']} ({latest_tag}).",
            }
        finally:
            tmp_zip.unlink(missing_ok=True)
            if staging.exists():
                shutil.rmtree(staging, ignore_errors=True)
