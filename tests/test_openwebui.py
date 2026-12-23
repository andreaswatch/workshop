"""Tests for Open WebUI status endpoint, config field, and built-in plugin entry."""

from __future__ import annotations

import shutil
from pathlib import Path

from fastapi.testclient import TestClient

from backend.app import create_app

REPO_ROOT = Path(__file__).resolve().parent.parent
EXAMPLE_DATA = REPO_ROOT / "examples" / "data"


def _copy_example_data(tmp_path: Path) -> Path:
    dest = tmp_path / "data"
    shutil.copytree(EXAMPLE_DATA, dest)
    return dest


def test_openwebui_config_plugin_and_status(tmp_path: Path) -> None:
    data_dir = _copy_example_data(tmp_path)
    app = create_app(
        data_dir=data_dir,
        openwebui_url="https://ai.example.com",
    )
    client = TestClient(app)

    cfg = client.get("/api/config").json()
    assert cfg["openwebui_url"] == "https://ai.example.com"

    plugins = client.get("/api/plugins").json()["plugins"]
    ids = [p["id"] for p in plugins]
    assert "openwebui" in ids
    assert ids[0] == "openwebui"

    st = client.get("/api/openwebui/status")
    assert st.status_code == 200
    body = st.json()
    assert body["configured_url"] == "https://ai.example.com"
    assert body["open_terminal_internal_url"] == "http://open-terminal:8000"
    assert body["workshop_mcp_internal_url"] == "http://workshop-web:8090/mcp"
    assert isinstance(body["reachable"], bool)
