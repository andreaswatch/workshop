#!/usr/bin/env python3
"""
Workshop Web OS v2 entrypoint.
Launches the FastAPI + Uvicorn backend serving the modular Dockview/Mobile Web UI,
sandboxed VFS API, plugin registry, SolidCraft Web embed, and MCP browser control bridge.

If invoked with a system Python that lacks FastAPI/Uvicorn (for example after an in-UI
Update + Restart from v1), automatically re-execs into ./workshop/.venv or bootstraps
it on the fly.

Usage:
  python3 scripts/web_ui.py                          # Serve ./data on 0.0.0.0:8080
  python3 scripts/web_ui.py --data-dir ./data        # Explicit data directory
  python3 scripts/web_ui.py --port 8090              # Custom port
  python3 scripts/web_ui.py --host 127.0.0.1         # Localhost only
"""

from __future__ import annotations

import argparse
import os
import socket
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
VENV_DIR = REPO_ROOT / ".venv"
VENV_PYTHON = VENV_DIR / "bin" / "python"
REQUIREMENTS_FILE = REPO_ROOT / "requirements.txt"

if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))


def _has_v2_deps() -> bool:
    try:
        import fastapi  # noqa: F401
        import uvicorn  # noqa: F401
        import yaml  # noqa: F401

        return True
    except ImportError:
        return False


def _ensure_v2_runtime() -> str | None:
    """Ensure FastAPI/Uvicorn/PyYAML are available, re-execing into .venv if needed.

    Returns an error string only if bootstrapping failed and we cannot re-exec.
    """
    if _has_v2_deps():
        return None

    # Prevent infinite re-exec loops
    if os.environ.get("WORKSHOP_WEB_REEXEC") == "1":
        return "Python dependencies (fastapi, uvicorn, pyyaml) are still missing inside .venv."

    # 1. If .venv already exists and has the deps, re-exec immediately
    if VENV_PYTHON.exists():
        check = subprocess.run(
            [str(VENV_PYTHON), "-c", "import fastapi, uvicorn, yaml"],
            capture_output=True,
            text=True,
        )
        if check.returncode == 0:
            env = dict(os.environ)
            env["WORKSHOP_WEB_REEXEC"] = "1"
            os.execve(str(VENV_PYTHON), [str(VENV_PYTHON), *sys.argv], env)

    # 2. Try creating/populating .venv automatically
    try:
        if not VENV_PYTHON.exists():
            print(f"[workshop-web] Bootstrapping virtualenv at {VENV_DIR}...", flush=True)
            proc = subprocess.run([sys.executable, "-m", "venv", str(VENV_DIR)], capture_output=True, text=True)
            if proc.returncode != 0:
                return (
                    f"Failed to create virtualenv ({proc.stderr.strip() or proc.stdout.strip()}). "
                    "On Debian/Ubuntu install: sudo apt-get install -y python3-venv"
                )
        pip_bin = VENV_DIR / "bin" / "pip"
        install_cmd = (
            [str(pip_bin), "install", "--quiet", "-r", str(REQUIREMENTS_FILE)]
            if REQUIREMENTS_FILE.exists()
            else [str(pip_bin), "install", "--quiet", "fastapi", "uvicorn[standard]", "pyyaml", "python-multipart", "mcp"]
        )
        print("[workshop-web] Installing backend dependencies into .venv...", flush=True)
        iproc = subprocess.run(install_cmd, capture_output=True, text=True)
        if iproc.returncode != 0:
            return f"pip install failed: {iproc.stderr.strip() or iproc.stdout.strip()}"

        env = dict(os.environ)
        env["WORKSHOP_WEB_REEXEC"] = "1"
        os.execve(str(VENV_PYTHON), [str(VENV_PYTHON), *sys.argv], env)
    except Exception as exc:
        return f"Automatic .venv bootstrap failed: {exc}"
    return None


def _serve_setup_error(host: str, port: int, error_msg: str) -> None:
    """Keep the port alive with a clear diagnostic page instead of crashing silently."""
    from http import HTTPStatus
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    html = f"""<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Workshop Web OS — Setup Needed</title>
<style>body{{font-family:system-ui,sans-serif;background:#0b0e14;color:#eef2f6;padding:32px;max-width:720px;margin:0 auto;line-height:1.5}}
pre{{background:#121822;border:1px solid #2b364a;border-radius:10px;padding:14px;overflow-x:auto;color:#fca5a5}}
code{{background:#192230;padding:2px 6px;border-radius:5px}}</style></head>
<body>
<h1>Workshop Web OS — Backend Dependencies Missing</h1>
<p>The server could not start FastAPI/Uvicorn automatically:</p>
<pre>{error_msg}</pre>
<p>Run this once on your server to finish setup:</p>
<pre>cd {REPO_ROOT}
./scripts/install_service.sh --port {port} --host {host} --data-dir ./data</pre>
</body></html>""".encode("utf-8")

    class _ErrHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(HTTPStatus.SERVICE_UNAVAILABLE)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)

    print(f"[workshop-web] ERROR: {error_msg}", file=sys.stderr, flush=True)
    print(f"[workshop-web] Serving diagnostic page on http://{host}:{port}", flush=True)
    ThreadingHTTPServer((host, port), _ErrHandler).serve_forever()


def get_lan_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            return s.getsockname()[0]
    except Exception:
        return "127.0.0.1"


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve the Workshop Web OS v2 backend & UI.")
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
    parser.add_argument(
        "--agents-url",
        default="",
        help="Public URL of the Antigravity agent gateway (default: same host, port 4401)",
    )
    parser.add_argument(
        "--opencode-url",
        default="",
        help="Public URL of the OpenCode UI (default: same origin, /__opencode/)",
    )
    parser.add_argument(
        "--openwebui-url",
        default=os.environ.get("WORKSHOP_OPENWEBUI_URL", ""),
        help="Public URL of the Open WebUI instance (default: $WORKSHOP_OPENWEBUI_URL or http://<host>:3080)",
    )
    parser.add_argument(
        "--set-agent-password",
        action="store_true",
        help="Set the password for the standalone agent gateway and exit",
    )
    args = parser.parse_args()

    if args.set_agent_password:
        import getpass
        import agent_jobs

        data_dir = Path(args.data_dir).expanduser().resolve() if args.data_dir else (REPO_ROOT / "data").resolve()
        pw = getpass.getpass("New agent password: ")
        if not pw or pw != getpass.getpass("Repeat: "):
            sys.exit("Passwords empty or not matching.")
        agent_jobs.set_password(data_dir, pw)
        print("Agent password saved.")
        return

    bootstrap_err = _ensure_v2_runtime()
    if bootstrap_err:
        _serve_setup_error(args.host, args.port, bootstrap_err)
        return

    import uvicorn
    from backend.app import create_app
    from backend.inventory import resolve_data_dir
    from backend.solidcraft import resolve_solidcraft_dir

    data_dir = resolve_data_dir(args.data_dir)
    solidcraft_dir = resolve_solidcraft_dir(args.solidcraft_dir)
    app = create_app(
        data_dir=data_dir,
        solidcraft_explicit=args.solidcraft_dir,
        agents_url=args.agents_url,
        opencode_url=args.opencode_url,
        openwebui_url=args.openwebui_url,
    )

    lan_ip = get_lan_ip()
    print("Workshop Web OS running on:", flush=True)
    print(f"  Data dir:       {data_dir}", flush=True)
    print(f"  SolidCraft Web: {solidcraft_dir or 'not configured (optional)'}", flush=True)
    print(f"  Local:          http://127.0.0.1:{args.port}", flush=True)
    if args.host == "0.0.0.0":
        print(f"  Network:        http://{lan_ip}:{args.port}", flush=True)

    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
