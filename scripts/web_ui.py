#!/usr/bin/env python3
"""
Lightweight Workshop Inventory & Machine Browser Web UI.
Reads index.yaml, specs/machines/*.yaml, specs/accessories/*.yaml, and projects/*/
directly from disk on every request (zero database overhead).

Usage:
  python3 scripts/web_ui.py                          # Serve ./data on 0.0.0.0:8080
  python3 scripts/web_ui.py --data-dir ./data        # Explicit data directory
  python3 scripts/web_ui.py --port 8090              # Custom port
  python3 scripts/web_ui.py --host 127.0.0.1         # Localhost only
"""

from __future__ import annotations

import argparse
import glob
import hashlib
import json
import mimetypes
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import zipfile
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import yaml

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/javascript", ".mjs")

REPO_ROOT = Path(__file__).resolve().parent.parent
HTML_PATH = Path(__file__).resolve().parent / "web_ui.html"

sys.path.insert(0, str(Path(__file__).resolve().parent))
import agent_jobs

try:
    from snapmaker_live import query_live as query_snapmaker_live
except Exception:
    query_snapmaker_live = None


def resolve_data_dir(explicit: str | None = None) -> Path:
    if explicit:
        return Path(explicit).expanduser().resolve()
    env_dir = os.environ.get("WORKSHOP_DATA_DIR")
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    nested = REPO_ROOT / "data"
    if (nested / "index.yaml").exists():
        return nested
    if (REPO_ROOT / "index.yaml").exists():
        return REPO_ROOT
    return nested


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


def load_yaml_file(path: Path) -> dict:
    with path.open("r", encoding="utf-8") as fh:
        return yaml.safe_load(fh) or {}


def build_inventory_payload(data_dir: Path) -> dict:
    """Aggregate index.yaml, machine specs, accessory specs, and projects."""
    index_path = data_dir / "index.yaml"
    if not index_path.exists():
        raise FileNotFoundError(
            f"index.yaml not found in {data_dir}. Clone your private data repository into {data_dir} "
            "or pass --data-dir / set WORKSHOP_DATA_DIR."
        )
    index_data = load_yaml_file(index_path)

    machines_by_id: dict[str, dict] = {}
    for entry in index_data.get("machines", []):
        spec_rel = entry.get("spec_file")
        spec_data = {}
        if spec_rel:
            spec_path = data_dir / spec_rel
            if spec_path.exists():
                spec_data = load_yaml_file(spec_path)
        merged = {
            "id": entry.get("id"),
            "name": entry.get("name"),
            "category": entry.get("category"),
            "status": entry.get("status"),
            "spec_file": spec_rel,
            "details": spec_data,
        }
        machines_by_id[merged["id"]] = merged

    accessory_details_by_id: dict[str, dict] = {}
    accessory_domains: dict[str, str] = {}
    for acc_file in sorted(glob.glob(str(data_dir / "specs" / "accessories" / "*.yaml"))):
        acc_path = Path(acc_file)
        rel_path = str(acc_path.relative_to(data_dir))
        acc_data = load_yaml_file(acc_path)
        domain = acc_data.get("domain") or acc_path.stem.replace("-", " ").title()
        accessory_domains[rel_path] = domain
        for item in acc_data.get("items", []):
            if "id" in item:
                accessory_details_by_id[item["id"]] = {
                    "domain": domain,
                    "spec_file": rel_path,
                    "item": item,
                }

    accessories: list[dict] = []
    for entry in index_data.get("accessories", []):
        aid = entry.get("id")
        detail_wrap = accessory_details_by_id.get(aid, {})
        item = detail_wrap.get("item", {})
        spec_rel = entry.get("spec_file") or detail_wrap.get("spec_file")
        domain = detail_wrap.get("domain") or accessory_domains.get(spec_rel or "", "General")
        accessories.append(
            {
                "id": aid,
                "name": entry.get("name"),
                "machine_ref": entry.get("machine_ref"),
                "compatible_machine_refs": item.get("compatible_machine_refs", []),
                "status": entry.get("status"),
                "category": item.get("category", "Uncategorized"),
                "domain": domain,
                "spec_file": spec_rel,
                "stock": item.get("stock", {}),
                "source": item.get("source", {}),
                "specs": item.get("specs", {}),
                "notes": item.get("notes", ""),
                "raw": item,
            }
        )

    furniture_details_by_id: dict[str, dict] = {}
    for furn_file in sorted(glob.glob(str(data_dir / "specs" / "furniture" / "*.yaml"))):
        furn_path = Path(furn_file)
        rel_path = str(furn_path.relative_to(data_dir))
        furn_data = load_yaml_file(furn_path)
        domain = furn_data.get("domain") or furn_path.stem.replace("-", " ").title()
        for item in furn_data.get("items", []):
            if "id" in item:
                furniture_details_by_id[item["id"]] = {
                    "domain": domain,
                    "spec_file": rel_path,
                    "item": item,
                }

    furniture: list[dict] = []
    for entry in index_data.get("furniture", []):
        fid = entry.get("id")
        detail_wrap = furniture_details_by_id.get(fid, {})
        item = detail_wrap.get("item", {})
        spec_rel = entry.get("spec_file") or detail_wrap.get("spec_file")
        furniture.append(
            {
                "id": fid,
                "name": entry.get("name") or item.get("name"),
                "category": entry.get("category") or item.get("category", "Furniture"),
                "status": entry.get("status") or item.get("status", "in_place"),
                "room_ref": entry.get("room_ref") or item.get("room_ref"),
                "spec_file": spec_rel,
                "details": item,
            }
        )

    rooms: list[dict] = []
    for entry in index_data.get("rooms", []):
        spec_rel = entry.get("spec_file")
        spec_data = {}
        if spec_rel:
            spec_path = data_dir / spec_rel
            if spec_path.exists():
                spec_data = load_yaml_file(spec_path)
        rooms.append(
            {
                "id": entry.get("id"),
                "name": entry.get("name"),
                "category": entry.get("category", "Room"),
                "status": entry.get("status", "active"),
                "spec_file": spec_rel,
                "details": spec_data,
            }
        )

    projects: list[dict] = []
    for entry in index_data.get("projects", []):
        proj_rel = entry.get("spec_file") or entry.get("path")
        proj_data = {}
        if proj_rel:
            p_path = data_dir / proj_rel
            if p_path.is_dir():
                p_path = p_path / "project.yaml"
            if p_path.exists():
                proj_data = load_yaml_file(p_path)
        projects.append({**entry, "details": proj_data})

    return {
        "schema_version": index_data.get("schema_version", "1.0"),
        "updated_at": index_data.get("updated_at"),
        "counts": {
            "machines": len(machines_by_id),
            "accessories": len(accessories),
            "furniture": len(furniture),
            "rooms": len(rooms),
            "projects": len(projects),
        },
        "machines": list(machines_by_id.values()),
        "accessories": accessories,
        "furniture": furniture,
        "rooms": rooms,
        "projects": projects,
    }


def list_cad_files(data_dir: Path) -> list[dict]:
    """Discover .sc, .step, .stp, .glb, and .stl files under data/projects/."""
    exts = {".sc", ".step", ".stp", ".glb", ".stl"}
    projects_dir = data_dir / "projects"
    if not projects_dir.exists():
        return []
    found: list[dict] = []
    for p in sorted(projects_dir.rglob("*")):
        if p.is_file() and p.suffix.lower() in exts:
            rel = str(p.relative_to(data_dir))
            found.append(
                {
                    "name": p.name,
                    "ext": p.suffix.lower(),
                    "path": rel,
                    "size_kb": round(p.stat().st_size / 1024, 1),
                }
            )
    return found


class WorkshopHTTPServer(ThreadingHTTPServer):
    def __init__(
        self,
        server_address: tuple[str, int],
        handler_cls,
        data_dir: Path,
        solidcraft_explicit: str | None = None,
        agents_url: str = "",
    ):
        self.data_dir = data_dir
        self.solidcraft_explicit = solidcraft_explicit
        self.agents_url = agents_url
        super().__init__(server_address, handler_cls)


class WorkshopRequestHandler(BaseHTTPRequestHandler):
    server_version = "WorkshopWebUI/1.2"

    def log_message(self, format: str, *args) -> None:
        return

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _send_html(self, html_bytes: bytes) -> None:
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(html_bytes)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(html_bytes)

    def _serve_static(self, file_path: Path, coop_headers: bool = False) -> None:
        if not file_path.exists() or not file_path.is_file():
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "File not found"})
            return
        ctype, _ = mimetypes.guess_type(str(file_path))
        if file_path.suffix.lower() == ".wasm":
            ctype = "application/wasm"
        size = file_path.stat().st_size
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype or "application/octet-stream")
        self.send_header("Content-Length", str(size))
        if coop_headers:
            self.send_header("Cross-Origin-Opener-Policy", "same-origin")
            self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
            self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.end_headers()
        if self.command != "HEAD":
            with file_path.open("rb") as fh:
                shutil.copyfileobj(fh, self.wfile, length=262144)

    def do_HEAD(self) -> None:
        self.do_GET()

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        data_dir: Path = self.server.data_dir  # type: ignore[attr-defined]
        solidcraft_dir: Path | None = resolve_solidcraft_dir(self.server.solidcraft_explicit)  # type: ignore[attr-defined]

        if path in ("/", "/index.html"):
            if not HTML_PATH.exists():
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "web_ui.html not found"})
                return
            self._send_html(HTML_PATH.read_bytes())
            return

        if path == "/api/config":
            self._send_json(HTTPStatus.OK, {"agents_url": self.server.agents_url})  # type: ignore[attr-defined]
            return

        if path == "/api/inventory":
            try:
                self._send_json(HTTPStatus.OK, build_inventory_payload(data_dir))
            except Exception as exc:
                self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})
            return

        if path == "/api/cad-files":
            sc_info = get_solidcraft_info(solidcraft_dir)
            self._send_json(
                HTTPStatus.OK,
                {
                    "solidcraft_web_available": sc_info["available"],
                    "solidcraft_version": sc_info["version"],
                    "solidcraft_tag": sc_info["tag"],
                    "files": list_cad_files(data_dir),
                },
            )
            return

        if path == "/api/cad-file":
            qs = parse_qs(parsed.query)
            rel = qs.get("path", [""])[0]
            target = (data_dir / rel).resolve()
            if not rel or not str(target).startswith(str(data_dir.resolve())):
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Invalid path"})
                return
            self._serve_static(target)
            return

        if path == "/solidcraft":
            self.send_response(HTTPStatus.FOUND)
            self.send_header("Location", "/solidcraft/")
            self.end_headers()
            return

        if path.startswith("/solidcraft/"):
            if solidcraft_dir is None:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "solidcraft-web not configured"})
                return
            rel = path[len("/solidcraft"):].lstrip("/") or "index.html"
            target = (solidcraft_dir / rel).resolve()
            if not str(target).startswith(str(solidcraft_dir.resolve())):
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "Invalid path"})
                return
            if target.is_dir():
                target = target / "index.html"
            self._serve_static(target, coop_headers=True)
            return

        if path == "/api/snapmaker-live":
            if query_snapmaker_live is None:
                self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "snapmaker_live module unavailable"})
                return
            qs = parse_qs(parsed.query)
            machine_id = qs.get("id", [None])[0]
            try:
                live = query_snapmaker_live(data_dir=data_dir, machine_id=machine_id)
                self._send_json(HTTPStatus.OK, {"online": True, "live": live})
            except Exception as exc:
                self._send_json(HTTPStatus.OK, {"online": False, "error": str(exc)})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path
        data_dir: Path = self.server.data_dir  # type: ignore[attr-defined]

        if path == "/api/update":
            repos = [("workshop", REPO_ROOT)]
            if (data_dir / ".git").exists() and data_dir.resolve() != REPO_ROOT.resolve():
                repos.append(("workshop-data", data_dir))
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
            self._send_json(HTTPStatus.OK if all_ok else HTTPStatus.BAD_REQUEST, {"ok": all_ok, "results": results})
            return

        if path == "/api/solidcraft-update":
            n = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(n) or b"{}") if n else {}
            target_dir = solidcraft_target_dir(self.server.solidcraft_explicit)  # type: ignore[attr-defined]
            try:
                result = update_solidcraft_web(target_dir, force=bool(body.get("force")))
                self._send_json(HTTPStatus.OK, result)
            except Exception as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": str(exc)})
            return

        if path == "/api/restart":
            self._send_json(HTTPStatus.OK, {"ok": True, "message": "Restarting Workshop Web UI..."})

            def _do_restart() -> None:
                time.sleep(0.3)
                try:
                    self.server.server_close()
                except Exception:
                    pass
                os.execv(sys.executable, [sys.executable, *sys.argv])

            threading.Thread(target=_do_restart, daemon=True).start()
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})


def get_lan_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve the Workshop Inventory Web UI.")
    parser.add_argument("--host", default="0.0.0.0", help="Bind address (default: 0.0.0.0)")
    parser.add_argument("--port", type=int, default=8080, help="Port to listen on (default: 8080)")
    parser.add_argument(
        "--data-dir",
        default=None,
        help="Path to the workshop data directory (default: $WORKSHOP_DATA_DIR or ./data)",
    )
    parser.add_argument(
        "--solidcraft-dir",
        default=None,
        help="Path to extracted solidcraft-web directory (default: $SOLIDCRAFT_WEB_DIR or ./solidcraft-web)",
    )
    parser.add_argument("--agents-url", default="", help="Public URL of the agent gateway (default: same host, port 4401)")
    parser.add_argument("--set-agent-password", action="store_true", help="Set the password for the standalone agent gateway and exit")
    args = parser.parse_args()

    data_dir = resolve_data_dir(args.data_dir)
    if args.set_agent_password:
        import getpass
        pw = getpass.getpass("New agent password: ")
        if not pw or pw != getpass.getpass("Repeat: "):
            sys.exit("Passwords empty or not matching.")
        agent_jobs.set_password(data_dir, pw)
        print("Agent password saved.")
        return
    solidcraft_dir = resolve_solidcraft_dir(args.solidcraft_dir)
    server = WorkshopHTTPServer(
        (args.host, args.port),
        WorkshopRequestHandler,
        data_dir=data_dir,
        solidcraft_explicit=args.solidcraft_dir,
        agents_url=args.agents_url,
    )
    lan_ip = get_lan_ip()
    print("Workshop Web UI running on:")
    print(f"  Data dir:       {data_dir}")
    print(f"  SolidCraft Web: {solidcraft_dir or 'not configured (optional)'}")
    print(f"  Local:          http://127.0.0.1:{args.port}")
    if args.host == "0.0.0.0":
        print(f"  Network:        http://{lan_ip}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down Workshop Web UI.")
        server.server_close()


if __name__ == "__main__":
    main()
