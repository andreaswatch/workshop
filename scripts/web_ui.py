#!/usr/bin/env python3
"""
Workshop Web OS v2 entrypoint.
Launches the FastAPI + Uvicorn backend serving the modular Dockview/Mobile Web UI,
sandboxed VFS API, plugin registry, SolidCraft Web embed, and MCP browser control bridge.

Usage:
  python3 scripts/web_ui.py                          # Serve ./data on 0.0.0.0:8080
  python3 scripts/web_ui.py --data-dir ./data        # Explicit data directory
  python3 scripts/web_ui.py --port 8090              # Custom port
  python3 scripts/web_ui.py --host 127.0.0.1         # Localhost only
"""

from __future__ import annotations

import argparse
import socket
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
if str(REPO_ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "scripts"))

import agent_jobs  # noqa: E402
from backend.inventory import build_inventory_payload, resolve_data_dir  # noqa: E402, F401
from backend.solidcraft import resolve_solidcraft_dir  # noqa: E402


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
        help="Public URL of the agent gateway (default: same host, port 4401)",
    )
    parser.add_argument(
        "--set-agent-password",
        action="store_true",
        help="Set the password for the standalone agent gateway and exit",
    )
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

    import uvicorn
    from backend.app import create_app

    solidcraft_dir = resolve_solidcraft_dir(args.solidcraft_dir)
    app = create_app(
        data_dir=data_dir,
        solidcraft_explicit=args.solidcraft_dir,
        agents_url=args.agents_url,
    )

    lan_ip = get_lan_ip()
    print("Workshop Web OS running on:")
    print(f"  Data dir:       {data_dir}")
    print(f"  SolidCraft Web: {solidcraft_dir or 'not configured (optional)'}")
    print(f"  Local:          http://127.0.0.1:{args.port}")
    if args.host == "0.0.0.0":
        print(f"  Network:        http://{lan_ip}:{args.port}")

    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
