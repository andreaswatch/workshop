"""Tests for the ACP v1 WebSocket-to-stdio bridge (`backend/acp.py`)."""

from __future__ import annotations

import os
import shutil
import stat
import sys
from pathlib import Path

from fastapi.testclient import TestClient

from backend.app import create_app

REPO_ROOT = Path(__file__).resolve().parent.parent
EXAMPLE_DATA = REPO_ROOT / "examples" / "data"

MOCK_ACP_AGENT = """#!/usr/bin/env python3
import json
import sys

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()

sys.stderr.write("mock-acp-boot\\n")
sys.stderr.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": 1, "agentInfo": {"name": "mock-acp"}}})
    elif method == "session/new":
        send({"jsonrpc": "2.0", "id": mid, "result": {"sessionId": "sess-1", "configOptions": []}})
    elif method == "session/prompt":
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "sess-1",
                "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Hello from ACP"}},
            },
        })
        send({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "session/request_permission",
            "params": {
                "sessionId": "sess-1",
                "toolCall": {"toolCallId": "tc-1", "title": "Write note"},
                "options": [{"optionId": "allow_once", "name": "Allow once"}],
            },
        })
        perm_reply = json.loads(sys.stdin.readline())
        chosen = perm_reply["result"]["outcome"]["optionId"]
        send({"jsonrpc": "2.0", "id": mid, "result": {"stopReason": "end_turn", "permission": chosen}})
    elif method == "session/cancel":
        send({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "cancelled"}}}})
"""


def _copy_example_data(tmp_path: Path) -> Path:
    dest = tmp_path / "data"
    shutil.copytree(EXAMPLE_DATA, dest)
    return dest


def test_acp_agents_endpoint_and_plugin_manifest(tmp_path: Path) -> None:
    data_dir = _copy_example_data(tmp_path)
    app = create_app(data_dir=data_dir)
    client = TestClient(app)

    r_agents = client.get("/api/acp/agents")
    assert r_agents.status_code == 200
    payload = r_agents.json()
    ids = [a["id"] for a in payload["agents"]]
    assert ids == ["agy", "opencode"]

    r_plugins = client.get("/api/plugins")
    assert r_plugins.status_code == 200
    plugin_ids = [p["id"] for p in r_plugins.json()["plugins"]]
    assert "acp" in plugin_ids


def test_acp_websocket_bridge_roundtrip(tmp_path: Path, monkeypatch) -> None:
    data_dir = _copy_example_data(tmp_path)
    mock_bin = tmp_path / "mock_acp"
    mock_bin.write_text(MOCK_ACP_AGENT, encoding="utf-8")
    mock_bin.chmod(mock_bin.stat().st_mode | stat.S_IXUSR)
    monkeypatch.setenv("WORKSHOP_AGY_BIN", str(mock_bin))

    app = create_app(data_dir=data_dir)
    client = TestClient(app)

    with client.websocket_connect("/api/acp/ws?agent=agy&cwd=@os") as ws:
        ready = ws.receive_json()
        assert ready["method"] == "_workshop/ready"
        assert ready["params"]["agent"] == "agy"

        # initialize
        ws.send_json({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": 1}})
        msg = ws.receive_json()
        while msg.get("method") == "_workshop/stderr":
            assert "mock-acp-boot" in msg["params"]["line"]
            msg = ws.receive_json()
        assert msg["id"] == 1
        assert msg["result"]["protocolVersion"] == 1

        # session/new
        ws.send_json({"jsonrpc": "2.0", "id": 2, "method": "session/new", "params": {"cwd": str(REPO_ROOT), "mcpServers": []}})
        res_new = ws.receive_json()
        assert res_new["id"] == 2
        assert res_new["result"]["sessionId"] == "sess-1"

        # session/prompt + streamed update + permission approval
        ws.send_json({"jsonrpc": "2.0", "id": 3, "method": "session/prompt", "params": {"sessionId": "sess-1", "prompt": [{"type": "text", "text": "Hi"}]}})
        upd = ws.receive_json()
        assert upd["method"] == "session/update"
        assert upd["params"]["update"]["content"]["text"] == "Hello from ACP"

        perm = ws.receive_json()
        assert perm["method"] == "session/request_permission"
        ws.send_json({"jsonrpc": "2.0", "id": perm["id"], "result": {"outcome": {"outcome": "selected", "optionId": "allow_once"}}})

        done = ws.receive_json()
        assert done["id"] == 3
        assert done["result"]["stopReason"] == "end_turn"
        assert done["result"]["permission"] == "allow_once"


def test_acp_websocket_missing_binary(tmp_path: Path, monkeypatch) -> None:
    data_dir = _copy_example_data(tmp_path)
    monkeypatch.setenv("WORKSHOP_AGY_BIN", str(tmp_path / "does-not-exist"))
    monkeypatch.setenv("PATH", "")

    app = create_app(data_dir=data_dir)
    client = TestClient(app)

    with client.websocket_connect("/api/acp/ws?agent=agy") as ws:
        err = ws.receive_json()
        assert err["method"] == "_workshop/error"
        assert err["params"]["code"] == "binary_not_found"
