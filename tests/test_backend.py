"""Automated tests for Workshop Web OS v2 backend: inventory, VFS, plugins, and MCP bridge."""

from __future__ import annotations

import json
import shutil
import threading
import time
from pathlib import Path

from fastapi.testclient import TestClient

from backend.app import create_app

REPO_ROOT = Path(__file__).resolve().parent.parent
EXAMPLE_DATA = REPO_ROOT / "examples" / "data"


def _copy_example_data(tmp_path: Path) -> Path:
    dest = tmp_path / "data"
    shutil.copytree(EXAMPLE_DATA, dest)
    return dest


def test_agent_urls_in_config(tmp_path: Path) -> None:
    data_dir = _copy_example_data(tmp_path)
    app = create_app(
        data_dir=data_dir,
        agents_url="https://workshop.example.com",
        opencode_url="https://opencode.example.com/",
    )
    client = TestClient(app)

    config = client.get("/api/config").json()
    assert config["agents_url"] == "https://workshop.example.com"
    assert config["opencode_url"] == "https://opencode.example.com/"


def test_inventory_and_isolation_headers(tmp_path: Path) -> None:
    data_dir = _copy_example_data(tmp_path)
    app = create_app(data_dir=data_dir)
    client = TestClient(app)

    r_root = client.get("/")
    assert r_root.status_code == 200
    assert "cross-origin-embedder-policy" not in r_root.headers

    r_inv = client.get("/api/inventory")
    assert r_inv.status_code == 200
    inv = r_inv.json()
    assert inv["counts"]["machines"] >= 1
    assert inv["counts"]["accessories"] >= 1
    # Multi-item YAML accessories must expose exact 1-indexed line ranges for sub-YAML browsing/editing
    first_acc = inv["accessories"][0]
    assert isinstance(first_acc["line_start"], int) and first_acc["line_start"] >= 1
    assert isinstance(first_acc["line_end"], int) and first_acc["line_end"] >= first_acc["line_start"]
    spec_lines = (data_dir / first_acc["spec_file"]).read_text(encoding="utf-8").splitlines()
    assert f"id: {first_acc['id']}" in spec_lines[first_acc["line_start"] - 1]


def test_pwa_manifest_and_icons(tmp_path: Path) -> None:
    data_dir = _copy_example_data(tmp_path)
    app = create_app(data_dir=data_dir)
    client = TestClient(app)

    r_root = client.get("/")
    assert r_root.status_code == 200
    html = r_root.text
    assert '<meta name="theme-color" content="#0e131b"' in html
    assert '<meta name="color-scheme" content="dark light"' in html
    assert 'rel="manifest" href="/api/ui/manifest.webmanifest" crossorigin="use-credentials"' in html
    # Vite's anonymous crossorigin on scripts/stylesheets must remain stripped for HTTP Basic Auth
    assert " crossorigin " not in html
    assert 'crossorigin=""' not in html
    assert 'crossorigin="anonymous"' not in html

    for manifest_url in ("/api/ui/manifest.webmanifest", "/manifest.webmanifest"):
        r_manifest = client.get(manifest_url)
        assert r_manifest.status_code == 200
        assert "application/manifest+json" in r_manifest.headers["content-type"]
        manifest = r_manifest.json()
        assert manifest["name"] == "Workshop OS"
        assert manifest["display"] == "standalone"
        assert manifest["start_url"] == "/"
        assert manifest["scope"] == "/"
        assert manifest["theme_color"] == "#0e131b"
        assert manifest["background_color"] == "#0b0e14"
        assert len(manifest["icons"]) >= 3
        for icon in manifest["icons"]:
            r_icon = client.get(icon["src"])
            assert r_icon.status_code == 200
            assert len(r_icon.content) > 100


def test_vfs_rw_etag_and_security(tmp_path: Path) -> None:
    data_dir = _copy_example_data(tmp_path)
    app = create_app(data_dir=data_dir)
    client = TestClient(app)

    # Path traversal and .git must be blocked
    assert client.get("/api/fs/read", params={"path": "../README.md"}).status_code == 403
    assert client.get("/api/fs/read", params={"path": ".git/config"}).status_code == 403

    # Create directory and write a file
    assert client.post("/api/fs/mkdir", json={"path": "notes"}).status_code == 200
    w1 = client.put("/api/fs/write", json={"path": "notes/test.md", "content": "# Hello\n"})
    assert w1.status_code == 200
    etag1 = w1.json()["etag"]

    # Read back
    r1 = client.get("/api/fs/read", params={"path": "notes/test.md"})
    assert r1.status_code == 200
    assert r1.json()["content"] == "# Hello\n"
    assert r1.json()["etag"] == etag1

    # Stale ETag must return 409 Conflict
    w_conflict = client.put(
        "/api/fs/write",
        json={"path": "notes/test.md", "content": "# Conflict\n", "expected_etag": "wrong-etag"},
    )
    assert w_conflict.status_code == 409

    # Valid ETag update succeeds
    w2 = client.put(
        "/api/fs/write",
        json={"path": "notes/test.md", "content": "# Updated\n", "expected_etag": etag1},
    )
    assert w2.status_code == 200
    assert w2.json()["etag"] != etag1

    # Move & delete
    assert client.post("/api/fs/move", json={"src": "notes/test.md", "dst": "notes/moved.md"}).status_code == 200
    assert client.delete("/api/fs/delete", params={"path": "notes/moved.md"}).status_code == 200
    assert client.get("/api/fs/read", params={"path": "notes/moved.md"}).status_code == 404


def test_os_root_vfs_rw_and_sandbox(tmp_path: Path) -> None:
    # Fake Workshop OS repo with the private data dir nested inside it (default ./data layout)
    repo = tmp_path / "workshop"
    data_dir = repo / "data"
    shutil.copytree(EXAMPLE_DATA, data_dir)
    (repo / "backend").mkdir(parents=True)
    (repo / "backend" / "app.py").write_text("# fake os file\n", encoding="utf-8")
    (repo / "docs").mkdir()
    (repo / "docs" / "guide.md").write_text("# Guide\n", encoding="utf-8")

    app = create_app(data_dir=data_dir, repo_root=repo)
    client = TestClient(app)

    config = client.get("/api/config").json()
    assert config["os_available"] is True
    assert config["os_root_name"] == "workshop"

    # OS tree: wire paths carry the @os prefix, the nested data dir is excluded
    r_tree = client.get("/api/fs/tree", params={"path": "@os", "depth": 2})
    assert r_tree.status_code == 200
    tree = r_tree.json()["tree"]
    assert tree["path"] == "@os" and tree["root"] == "os"
    top_names = {c["name"] for c in tree["children"]}
    assert {"backend", "docs"}.issubset(top_names)
    assert "data" not in top_names

    r_backend = client.get("/api/fs/tree", params={"path": "@os/backend", "depth": 1})
    assert r_backend.status_code == 200
    backend_children = r_backend.json()["tree"]["children"]
    assert [c["path"] for c in backend_children] == ["@os/backend/app.py"]

    # Read OS file (returns the wire path, so saves round-trip unchanged)
    r_read = client.get("/api/fs/read", params={"path": "@os/backend/app.py"})
    assert r_read.status_code == 200
    assert r_read.json()["path"] == "@os/backend/app.py"
    assert r_read.json()["root"] == "os"
    assert r_read.json()["content"] == "# fake os file\n"
    etag = r_read.json()["etag"]

    # Write + stale-etag conflict + valid update, all inside the fake repo only
    w1 = client.put("/api/fs/write", json={"path": "@os/backend/new.py", "content": "x = 1\n"})
    assert w1.status_code == 200 and w1.json()["path"] == "@os/backend/new.py"
    assert (repo / "backend" / "new.py").read_text(encoding="utf-8") == "x = 1\n"
    w_conflict = client.put(
        "/api/fs/write",
        json={"path": "@os/backend/app.py", "content": "nope\n", "expected_etag": "wrong"},
    )
    assert w_conflict.status_code == 409
    w2 = client.put(
        "/api/fs/write",
        json={"path": "@os/backend/app.py", "content": "# updated\n", "expected_etag": etag},
    )
    assert w2.status_code == 200

    # mkdir / move within OS root / upload into OS root / delete
    assert client.post("/api/fs/mkdir", json={"path": "@os/docs/notes"}).status_code == 200
    assert client.post("/api/fs/move", json={"src": "@os/backend/new.py", "dst": "@os/backend/moved.py"}).status_code == 200
    assert (repo / "backend" / "moved.py").exists()
    up = client.post(
        "/api/fs/upload",
        data={"dir_path": "@os/docs/notes"},
        files={"file": ("hello.txt", b"hi\n")},
    )
    assert up.status_code == 200 and up.json()["path"] == "@os/docs/notes/hello.txt"
    assert client.delete("/api/fs/delete", params={"path": "@os/backend/moved.py"}).status_code == 200
    assert not (repo / "backend" / "moved.py").exists()

    # Sandbox: traversal, .git, forbidden dirs, data subtree via @os, cross-root move, OS root delete
    assert client.get("/api/fs/read", params={"path": "@os/../secret.txt"}).status_code == 403
    assert client.get("/api/fs/read", params={"path": "@os/.git/config"}).status_code == 403
    assert client.get("/api/fs/read", params={"path": "@os/data/index.yaml"}).status_code == 403
    assert client.put("/api/fs/write", json={"path": "@os/node_modules/evil.js", "content": "x"}).status_code == 403
    assert client.post("/api/fs/move", json={"src": "@os/docs/guide.md", "dst": "notes/guide.md"}).status_code == 400
    assert client.delete("/api/fs/delete", params={"path": "@os"}).status_code in (400, 403)

    # Data paths remain unprefixed and unaffected
    assert client.get("/api/fs/read", params={"path": "index.yaml"}).status_code == 200


def test_dropin_plugin_discovery_and_serving(tmp_path: Path) -> None:
    data_dir = _copy_example_data(tmp_path)
    plugin_dir = data_dir / "plugins" / "gcode-preview"
    plugin_dir.mkdir(parents=True)
    (plugin_dir / "manifest.json").write_text(
        json.dumps(
            {
                "id": "gcode-preview",
                "name": "G-Code Preview",
                "kind": "iframe",
                "entry": "index.html",
                "fileExtensions": [".gcode", ".nc"],
                "permissions": ["fs:read"],
            }
        ),
        encoding="utf-8",
    )
    (plugin_dir / "index.html").write_text("<h1>G-Code Plugin</h1>", encoding="utf-8")

    app = create_app(data_dir=data_dir)
    client = TestClient(app)

    r_list = client.get("/api/plugins")
    assert r_list.status_code == 200
    plugins = r_list.json()["plugins"]
    ids = {p["id"] for p in plugins}
    assert {"workshop", "solidcraft", "gcode-preview"}.issubset(ids)
    assert "files" not in ids
    ws_plugin = next(p for p in plugins if p["id"] == "workshop")
    assert ".yaml" in ws_plugin["fileExtensions"]
    assert "open_file" in {a["name"] for a in ws_plugin["agentActions"]}

    r_asset = client.get("/plugins/gcode-preview/index.html")
    assert r_asset.status_code == 200
    assert "G-Code Plugin" in r_asset.text


def test_websocket_bridge_rpc_roundtrip(tmp_path: Path) -> None:
    import asyncio
    import socket
    import httpx
    import uvicorn
    import websockets

    data_dir = _copy_example_data(tmp_path)
    app = create_app(data_dir=data_dir)
    client = TestClient(app)

    # Loopback check blocks forwarded external headers
    r_ext = client.get("/api/bridge/clients", headers={"X-Forwarded-For": "203.0.113.5"})
    assert r_ext.status_code == 403

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]

    config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error")
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        for _ in range(50):
            if server.started:
                break
            time.sleep(0.05)
        assert server.started

        async def _run_roundtrip() -> None:
            ws_url = f"ws://127.0.0.1:{port}/api/ws?client_id=desktop-test&device=desktop&name=werkstatt-desktop"
            base_url = f"http://127.0.0.1:{port}"
            async with websockets.connect(ws_url) as ws:
                hello = json.loads(await ws.recv())
                assert hello == {"type": "hello", "client_id": "desktop-test"}

                await ws.send(
                    json.dumps(
                        {
                            "type": "state_update",
                            "state": {"activePluginId": "solidcraft", "activeFile": "projects/demo.sc"},
                        }
                    )
                )
                await asyncio.sleep(0.05)

                async with httpx.AsyncClient(base_url=base_url) as hc:
                    r_state = await hc.get("/api/bridge/state")
                    assert r_state.status_code == 200
                    assert r_state.json()["state"]["activePluginId"] == "solidcraft"
                    assert r_state.json()["name"] == "werkstatt-desktop"

                    # Sessions can be targeted by their persistent name, not only by client_id
                    r_named = await hc.get("/api/bridge/state", params={"client_id": "werkstatt-desktop"})
                    assert r_named.status_code == 200
                    assert r_named.json()["client_id"] == "desktop-test"
                    r_unknown = await hc.get("/api/bridge/state", params={"client_id": "nope"})
                    assert r_unknown.status_code == 404

                    r_sessions = await hc.get("/api/sessions")
                    assert r_sessions.status_code == 200
                    assert r_sessions.json()["sessions"][0]["name"] == "werkstatt-desktop"

                    # Renaming the session is picked up live
                    await ws.send(json.dumps({"type": "rename", "name": "renamed-session"}))
                    await asyncio.sleep(0.05)
                    r_renamed = await hc.get("/api/bridge/state", params={"client_id": "renamed-session"})
                    assert r_renamed.status_code == 200

                    call_task = asyncio.create_task(
                        hc.post(
                            "/api/bridge/call",
                            json={"method": "plugin.call", "params": {"plugin_id": "solidcraft", "action": "inspect"}},
                        )
                    )
                    req = json.loads(await ws.recv())
                    assert req["type"] == "rpc_request"
                    assert req["method"] == "plugin.call"
                    await ws.send(
                        json.dumps({"type": "rpc_response", "id": req["id"], "ok": True, "result": {"bodies": 2}})
                    )
                    resp = await call_task
                    assert resp.status_code == 200
                    assert resp.json()["result"] == {"bodies": 2}

        asyncio.run(_run_roundtrip())
    finally:
        server.should_exit = True
        thread.join(timeout=5)


def test_mcp_http_endpoint_token_auth_and_scopes(tmp_path: Path) -> None:
    import yaml as yaml_mod

    data_dir = _copy_example_data(tmp_path)
    app = create_app(data_dir=data_dir)
    client = TestClient(app)

    init = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "pytest", "version": "0"}},
    }

    # No token / invalid token -> 401 with a WWW-Authenticate challenge
    r_no = client.post("/mcp", json=init)
    assert r_no.status_code == 401
    assert "bearer" in r_no.headers["www-authenticate"].lower()
    r_bad = client.post("/mcp", json=init, headers={"Authorization": "Bearer wsk_deadbeef_nope"})
    assert r_bad.status_code == 401

    # Token lifecycle: create (read-only), list (hash never exposed), revoke
    r_create = client.post("/api/tokens", json={"name": "pytest-read", "scopes": ["read"]})
    assert r_create.status_code == 200
    token = r_create.json()["token"]
    token_id = r_create.json()["record"]["id"]
    assert token.startswith("wsk_")
    store_file = data_dir / "agent-tokens.yaml"
    assert store_file.exists()
    stored = yaml_mod.safe_load(store_file.read_text(encoding="utf-8"))
    assert token not in store_file.read_text(encoding="utf-8")
    assert stored["tokens"][0]["hash"] and stored["tokens"][0]["scopes"] == ["read"]
    listing = client.get("/api/tokens").json()["tokens"]
    assert listing[0]["name"] == "pytest-read" and "hash" not in listing[0]

    auth = {"Authorization": f"Bearer {token}"}

    # initialize echoes the supported protocol version and identifies the server
    r_init = client.post("/mcp", json=init, headers=auth)
    assert r_init.status_code == 200
    body = r_init.json()
    assert body["result"]["protocolVersion"] == "2025-06-18"
    assert body["result"]["serverInfo"]["name"] == "workshop-ui"
    assert "tools" in body["result"]["capabilities"]

    # Notifications are accepted with 202 and no body
    r_note = client.post(
        "/mcp", json={"jsonrpc": "2.0", "method": "notifications/initialized"}, headers=auth
    )
    assert r_note.status_code == 202

    # Read-only scope only sees read tools
    r_tools = client.post("/mcp", json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, headers=auth)
    names = {t["name"] for t in r_tools.json()["result"]["tools"]}
    assert {"ui_list_sessions", "ui_get_state", "ui_list_plugins"}.issubset(names)
    assert "solidcraft_call" not in names and "ui_notify" not in names

    # Read tool works without any browser session
    r_plugins = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "ui_list_plugins", "arguments": {}}},
        headers=auth,
    )
    assert r_plugins.json()["result"]["isError"] is False
    assert "workshop" in r_plugins.json()["result"]["content"][0]["text"]

    # Control tool with a read-only token is rejected as a tool error, not a crash
    r_denied = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "ui_notify", "arguments": {"message": "hi"}}},
        headers=auth,
    )
    assert r_denied.json()["result"]["isError"] is True
    assert "control" in r_denied.json()["result"]["content"][0]["text"]

    # Control token sees control tools; without a browser session the call fails cleanly
    r_ctrl = client.post("/api/tokens", json={"name": "pytest-control", "scopes": ["control"]})
    ctrl_token = r_ctrl.json()["token"]
    assert r_ctrl.json()["record"]["scopes"] == ["read", "control"]
    ctrl_auth = {"Authorization": f"Bearer {ctrl_token}"}
    r_tools_ctrl = client.post("/mcp", json={"jsonrpc": "2.0", "id": 5, "method": "tools/list"}, headers=ctrl_auth)
    ctrl_names = {t["name"] for t in r_tools_ctrl.json()["result"]["tools"]}
    assert "solidcraft_call" in ctrl_names and "ui_notify" in ctrl_names
    r_call = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "ui_notify", "arguments": {"message": "hi"}}},
        headers=ctrl_auth,
    )
    assert r_call.json()["result"]["isError"] is True
    assert "browser session" in r_call.json()["result"]["content"][0]["text"]

    # Unknown method -> JSON-RPC -32601; SSE-only clients get an event stream
    r_unknown = client.post("/mcp", json={"jsonrpc": "2.0", "id": 7, "method": "nope"}, headers=auth)
    assert r_unknown.json()["error"]["code"] == -32601
    r_sse = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 8, "method": "ping"},
        headers={**auth, "Accept": "text/event-stream"},
    )
    assert r_sse.status_code == 200
    assert r_sse.headers["content-type"].startswith("text/event-stream")
    assert r_sse.text.startswith("event: message")
    assert '"id": 8' in r_sse.text

    # GET is not a stream endpoint on a stateless server
    assert client.get("/mcp", headers=auth).status_code == 405

    # Revoked tokens stop working immediately
    assert client.post(f"/api/tokens/{token_id}/revoke").status_code == 200
    assert client.post("/mcp", json=init, headers=auth).status_code == 401
    assert client.post(f"/api/tokens/{token_id}/revoke").status_code == 404


def test_mcp_capability_url_and_default_session(tmp_path: Path) -> None:
    """Web chat connectors cannot send headers: they use the token-in-URL variant."""
    data_dir = _copy_example_data(tmp_path)
    app = create_app(data_dir=data_dir)
    client = TestClient(app)

    r_create = client.post(
        "/api/tokens",
        json={"name": "webchat", "scopes": ["read", "control"], "default_session": "office-laptop"},
    )
    assert r_create.status_code == 200
    token = r_create.json()["token"]
    record = r_create.json()["record"]
    assert record["default_session"] == "office-laptop"

    # Token in the URL path authenticates without any Authorization header
    r_init = client.post(f"/mcp/{token}", json={"jsonrpc": "2.0", "id": 1, "method": "ping"})
    assert r_init.status_code == 200
    assert r_init.json()["result"] == {}

    # Garbage path token -> 401
    assert client.post("/mcp/not-a-token", json={"jsonrpc": "2.0", "id": 2, "method": "ping"}).status_code == 401

    # A header token still wins when both are supplied; a revoked path token is rejected
    r_revoked = client.post(
        "/api/tokens",
        json={"name": "webchat2", "scopes": ["read"], "default_session": ""},
    )
    tok2 = r_revoked.json()["token"]
    tid2 = r_revoked.json()["record"]["id"]
    client.post(f"/api/tokens/{tid2}/revoke")
    assert client.post(f"/mcp/{tok2}", json={"jsonrpc": "2.0", "id": 3, "method": "ping"}).status_code == 401

    # Default session: without an explicit session argument the token's default is used.
    # Connect a real named browser session and target it implicitly via the default.
    import asyncio
    import socket as socket_mod

    import uvicorn
    import websockets

    with socket_mod.socket(socket_mod.AF_INET, socket_mod.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        for _ in range(50):
            if server.started:
                break
            time.sleep(0.05)
        assert server.started

        async def _run() -> None:
            import httpx

            ws_url = f"ws://127.0.0.1:{port}/api/ws?client_id=desktop-42&device=desktop&name=office-laptop"
            async with websockets.connect(ws_url) as ws:
                await ws.recv()  # hello
                await ws.send(
                    json.dumps({"type": "state_update", "state": {"activePluginId": "workshop"}})
                )
                await asyncio.sleep(0.05)

                async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}") as hc:
                    # No session argument: default_session 'office-laptop' resolves the client
                    r_state = await hc.post(
                        f"/mcp/{token}",
                        json={
                            "jsonrpc": "2.0",
                            "id": 10,
                            "method": "tools/call",
                            "params": {"name": "ui_get_state", "arguments": {}},
                        },
                    )
                    payload = r_state.json()
                    assert payload["result"]["isError"] is False
                    assert "office-laptop" in payload["result"]["content"][0]["text"]
                    assert "desktop-42" in payload["result"]["content"][0]["text"]

                    # Explicit session argument overrides the token default
                    r_explicit = await hc.post(
                        f"/mcp/{token}",
                        json={
                            "jsonrpc": "2.0",
                            "id": 11,
                            "method": "tools/call",
                            "params": {"name": "ui_get_state", "arguments": {"session": "office-laptop"}},
                        },
                    )
                    assert r_explicit.json()["result"]["isError"] is False

        asyncio.run(_run())
    finally:
        server.should_exit = True
        thread.join(timeout=5)


def test_mcp_full_agent_parity_tools(tmp_path: Path) -> None:
    """Files, Git, shell, inventory and telemetry tools give MCP agents local-agent parity."""
    data_dir = _copy_example_data(tmp_path)
    app = create_app(data_dir=data_dir)
    client = TestClient(app)

    def _create(name: str, scopes: list[str]) -> tuple[str, str]:
        r = client.post("/api/tokens", json={"name": name, "scopes": scopes})
        assert r.status_code == 200
        return r.json()["token"], r.json()["record"]["id"]

    def _call(token: str, tool: str, arguments: dict) -> dict:
        r = client.post(
            "/mcp",
            json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": arguments}},
            headers={"Authorization": f"Bearer {token}"},
        )
        assert r.status_code == 200
        body = r.json()["result"]
        text = body["content"][0]["text"]
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = text
        return {"isError": body["isError"], "text": text, "data": parsed}

    read_tok, _read_id = _create("parity-read", ["read"])
    files_tok, files_id = _create("parity-files", ["read", "files"])
    shell_tok, _shell_id = _create("parity-shell", ["read", "control", "files", "shell"])

    # Scope visibility: files tools need 'files', run_command needs 'shell'
    r_tools = client.post(
        "/mcp", json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        headers={"Authorization": f"Bearer {files_tok}"},
    )
    names = {t["name"] for t in r_tools.json()["result"]["tools"]}
    assert {"fs_read", "fs_write", "fs_tree", "fs_search", "fs_mkdir", "fs_move", "fs_delete",
            "git_status", "git_diff", "git_commit"}.issubset(names)
    assert "run_command" not in names

    # Read tools (scope 'read') work headless without a browser session
    inv = _call(read_tok, "inventory_get", {})
    assert inv["isError"] is False and inv["data"]["counts"]["machines"] >= 1
    cad = _call(read_tok, "cad_list_files", {})
    assert cad["isError"] is False and "files" in cad["data"]

    # fs_read: data-relative and @os/ paths, plus offset/limit line slicing
    idx = _call(files_tok, "fs_read", {"path": "index.yaml"})
    assert idx["isError"] is False and "machines" in idx["data"]["content"]
    agents_md = _call(files_tok, "fs_read", {"path": "@os/AGENTS.md", "offset": 1, "limit": 5})
    assert agents_md["isError"] is False
    assert agents_md["data"]["total_lines"] > 5 and agents_md["data"]["line_end"] == 5

    # Path traversal is blocked inside the MCP tool as well
    traversal = _call(files_tok, "fs_read", {"path": "../../../etc/passwd"})
    assert traversal["isError"] is True

    # fs_write + fs_search roundtrip (headless, no browser needed)
    w = _call(files_tok, "fs_write", {"path": "notes/mcp-test.txt", "content": "parity probe needle-42"})
    assert w["isError"] is False and w["data"]["ok"] is True
    s = _call(files_tok, "fs_search", {"pattern": "needle-42", "include": "*.txt"})
    assert s["isError"] is False
    assert any(m["path"] == "notes/mcp-test.txt" for m in s["data"]["matches"])
    assert (data_dir / "notes" / "mcp-test.txt").exists()

    # ETag concurrency guard
    etag = w["data"]["etag"]
    stale = _call(files_tok, "fs_write", {
        "path": "notes/mcp-test.txt", "content": "x", "expected_etag": "deadbeef",
    })
    assert stale["isError"] is True
    fresh = _call(files_tok, "fs_write", {
        "path": "notes/mcp-test.txt", "content": "replaced", "expected_etag": etag,
    })
    assert fresh["isError"] is False

    # Git tool on the data repo (example data has no .git -> graceful non-git answer)
    gs = _call(files_tok, "git_status", {})
    assert gs["isError"] is False and gs["data"]["is_git"] is False

    # Scope gating: files token cannot run commands
    denied = _call(files_tok, "run_command", {"command": "echo hi"})
    assert denied["isError"] is True and "shell" in denied["text"]
    assert "ACCESS DENIED" in denied["text"] and "not permitted" in denied["text"]

    # shell token runs a real command on the host, cwd defaults to the OS repo root
    ok = _call(shell_tok, "run_command", {"command": "basename \"$PWD\""})
    assert ok["isError"] is False and ok["data"]["returncode"] == 0
    assert ok["data"]["stdout"].strip() == "workshop"
    ok_data = _call(shell_tok, "run_command", {"command": "basename \"$PWD\"", "cwd": "data"})
    assert ok_data["data"]["stdout"].strip() == "data"
    fail = _call(shell_tok, "run_command", {"command": "exit 3"})
    assert fail["isError"] is True and fail["data"]["returncode"] == 3

    # The loopback REST endpoint backs the local stdio MCP server
    r_exec = client.post("/api/exec", json={"command": "echo rest-exec", "timeout": 10})
    assert r_exec.status_code == 200 and r_exec.json()["stdout"].strip() == "rest-exec"
    r_search = client.get("/api/fs/search", params={"pattern": "replaced", "include": "*.txt"})
    assert r_search.status_code == 200 and r_search.json()["match_count"] >= 1

    # Token scopes can be extended afterwards (e.g. tokens issued before an update)
    r_up = client.post(f"/api/tokens/{files_id}/scopes", json={"scopes": ["read", "files", "shell"]})
    assert r_up.status_code == 200
    assert r_up.json()["record"]["scopes"] == ["read", "files", "shell"]
    upgraded = _call(files_tok, "run_command", {"command": "echo upgraded"})
    assert upgraded["isError"] is False and upgraded["data"]["stdout"].strip() == "upgraded"
    # Reducing to read-only removes the tools again; invalid scopes are rejected
    r_down = client.post(f"/api/tokens/{files_id}/scopes", json={"scopes": ["read"]})
    assert r_down.json()["record"]["scopes"] == ["read"]
    assert _call(files_tok, "fs_read", {"path": "index.yaml"})["isError"] is True
    r_bad = client.post(f"/api/tokens/{files_id}/scopes", json={"scopes": ["read", "root"]})
    assert r_bad.status_code == 400
    r_missing = client.post("/api/tokens/00000000/scopes", json={"scopes": ["read"]})
    assert r_missing.status_code == 404


def test_mcp_oauth_flow_for_gemini_custom_apps(tmp_path: Path) -> None:
    """Google's Connected Apps requirements: discovery inside the resource path,
    dynamic client registration, PKCE S256 authorization code flow; the issued
    access token is a normal Workshop agent token usable on /mcp."""
    import base64
    import hashlib
    import re
    import secrets as secrets_mod
    import sys

    scripts_dir = REPO_ROOT / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))
    import agent_jobs

    data_dir = _copy_example_data(tmp_path)
    agent_jobs.set_password(data_dir, "test-agent-pw")
    app = create_app(data_dir=data_dir)
    client = TestClient(app, base_url="https://workshop.example.test")

    # 1. Discovery at the path Gemini actually probes for a /mcp resource URL
    r_disc = client.get("/mcp/.well-known/oauth-authorization-server")
    assert r_disc.status_code == 200
    meta = r_disc.json()
    assert meta["authorization_endpoint"].endswith("/mcp/authorize")
    assert meta["token_endpoint"].endswith("/mcp/token")
    assert meta["registration_endpoint"].endswith("/mcp/register")
    assert "code" in meta["response_types_supported"]
    assert "S256" in meta["code_challenge_methods_supported"]
    assert meta["issuer"].startswith("https://workshop.example.test")
    # Second probe variant (openid-configuration) answers too
    assert client.get("/mcp/.well-known/openid-configuration").status_code == 200

    # 2. Dynamic client registration (Gemini does this automatically)
    redirect_uri = "https://oauth-redirect.googleusercontent.com/r/workshop-test"
    r_reg = client.post(
        "/mcp/register",
        json={"client_name": "Gemini Test", "redirect_uris": [redirect_uri]},
    )
    assert r_reg.status_code == 200
    client_id = r_reg.json()["client_id"]

    # 3. Consent page renders for a valid authorize request (PKCE S256)
    verifier = secrets_mod.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    auth_params = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "state": "xyz-state",
        "scope": "read control",
    }
    r_page = client.get("/mcp/authorize", params=auth_params)
    assert r_page.status_code == 200
    assert "Gemini Test" in r_page.text
    # Unregistered redirect_uri is rejected
    bad_params = {**auth_params, "redirect_uri": "https://evil.example/cb"}
    assert client.get("/mcp/authorize", params=bad_params).status_code == 400

    # 4. Wrong agent password keeps the consent page open with an error
    r_wrong = client.post("/mcp/authorize", data={**auth_params, "password": "nope"})
    assert r_wrong.status_code == 401

    # 5. Correct password -> 302 back to Gemini's redirect URI with code + state
    r_ok = client.post("/mcp/authorize", data={**auth_params, "password": "test-agent-pw"}, follow_redirects=False)
    assert r_ok.status_code == 302
    location = r_ok.headers["location"]
    assert location.startswith(redirect_uri)
    assert "code=" in location and "state=xyz-state" in location
    code = re.search(r"code=([^&]+)", location).group(1)

    # 6. Token exchange with the PKCE verifier -> a real agent token
    r_tok = client.post(
        "/mcp/token",
        data={
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": redirect_uri,
            "client_id": client_id,
            "code_verifier": verifier,
        },
    )
    assert r_tok.status_code == 200
    body = r_tok.json()
    access_token = body["access_token"]
    assert access_token.startswith("wsk_")
    assert body["token_type"] == "Bearer"
    assert body["scope"] == "read control"

    # The token works like any other on /mcp
    auth = {"Authorization": f"Bearer {access_token}"}
    r_tools = client.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, headers=auth)
    names = {t["name"] for t in r_tools.json()["result"]["tools"]}
    assert "solidcraft_call" in names
    r_sess = client.post(
        "/mcp",
        json={"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "ui_list_sessions", "arguments": {}}},
        headers=auth,
    )
    assert r_sess.json()["result"]["isError"] is False

    # Authorization codes are single-use; a wrong verifier never succeeds
    r_reuse = client.post(
        "/mcp/token",
        data={
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": redirect_uri,
            "client_id": client_id,
            "code_verifier": verifier,
        },
    )
    assert r_reuse.status_code == 400 and r_reuse.json()["error"] == "invalid_grant"

    verifier2 = secrets_mod.token_urlsafe(48)
    challenge2 = base64.urlsafe_b64encode(hashlib.sha256(verifier2.encode()).digest()).rstrip(b"=").decode()
    r_page2 = client.get("/mcp/authorize", params={**auth_params, "code_challenge": challenge2})
    assert r_page2.status_code == 200
    r_ok2 = client.post("/mcp/authorize", data={**auth_params, "code_challenge": challenge2, "password": "test-agent-pw"}, follow_redirects=False)
    code2 = re.search(r"code=([^&]+)", r_ok2.headers["location"]).group(1)
    r_bad_verifier = client.post(
        "/mcp/token",
        data={
            "grant_type": "authorization_code",
            "code": code2,
            "redirect_uri": redirect_uri,
            "client_id": client_id,
            "code_verifier": "wrong-verifier",
        },
    )
    assert r_bad_verifier.status_code == 400 and r_bad_verifier.json()["error"] == "invalid_grant"

    # The OAuth-issued token shows up in the token list (revocable like any other)
    tokens = client.get("/api/tokens").json()["tokens"]
    assert any(t["name"] == "Gemini Test" for t in tokens)


def test_cad_binary_sc_detection_and_listing(tmp_path: Path) -> None:
    data_dir = _copy_example_data(tmp_path)
    proj_dir = data_dir / "projects" / "P-999-cad-test"
    proj_dir.mkdir(parents=True)

    # Binary ZIP-style .sc container must be reported as binary, not garbled UTF-8 text
    (proj_dir / "container.sc").write_bytes(b"PK\x03\x04\x14\x00\x00\x00\x08\x00demo")
    # Plain JSON .sc.json design must be reported as text
    (proj_dir / "design.sc.json").write_text('{"format":"solidcraft/84","name":"Demo"}\n', encoding="utf-8")
    # Foreign CAD/mesh formats must appear in /api/cad-files
    (proj_dir / "part.step").write_text("ISO-10303-21;\nEND-ISO-10303-21;\n", encoding="utf-8")
    (proj_dir / "mesh.stl").write_bytes(b"\x00" * 84)
    (proj_dir / "scene.glb").write_bytes(b"glTF\x02\x00\x00\x00\x00\x00\x00\x00")
    (proj_dir / "plate.3mf").write_bytes(b"PK\x03\x04\x00\x00")

    app = create_app(data_dir=data_dir)
    client = TestClient(app)

    r_zip_sc = client.get("/api/fs/read", params={"path": "projects/P-999-cad-test/container.sc"})
    assert r_zip_sc.status_code == 200
    assert r_zip_sc.json()["binary"] is True
    assert r_zip_sc.json()["content"] is None

    r_json_sc = client.get("/api/fs/read", params={"path": "projects/P-999-cad-test/design.sc.json"})
    assert r_json_sc.status_code == 200
    assert r_json_sc.json()["binary"] is False
    assert '"solidcraft/84"' in r_json_sc.json()["content"]

    r_cad = client.get("/api/cad-files")
    assert r_cad.status_code == 200
    names = {f["name"] for f in r_cad.json()["files"]}
    assert {"container.sc", "design.sc.json", "part.step", "mesh.stl", "scene.glb", "plate.3mf"}.issubset(names)



def test_cad_proxy_embeds_viewer_same_origin(tmp_path: Path, monkeypatch) -> None:
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from urllib.parse import urlsplit

    seen: list[str] = []
    guard: list[str] = []

    class Engine(BaseHTTPRequestHandler):
        def log_message(self, *args) -> None:
            pass

        def do_POST(self) -> None:
            guard.append(self.headers.get("x-cad-viewer", ""))
            self.do_GET()

        def do_GET(self) -> None:
            seen.append(self.path)
            path = urlsplit(self.path).path
            if path == "/old":
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/new")
                self.end_headers()
                return
            if path.startswith("/api/v1"):
                body = b'{"app": "cad-viewer"}'
                ctype = "application/json"
            else:
                body = b"<html><head><title>text-to-cad</title></head><body>viewer</body></html>"
                ctype = "text/html; charset=utf-8"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    engine = ThreadingHTTPServer(("127.0.0.1", 0), Engine)
    thread = threading.Thread(target=engine.serve_forever, daemon=True)
    thread.start()
    state = tmp_path / "cad-state" / "engines"
    state.mkdir(parents=True)
    (state / "token").write_text("test-page-token\n", encoding="utf-8")
    monkeypatch.setenv("CAD_STATE_DIR", str(tmp_path / "cad-state"))
    monkeypatch.setenv("CAD_ENGINE_URL", f"http://127.0.0.1:{engine.server_port}")

    app = create_app(data_dir=_copy_example_data(tmp_path))
    client = TestClient(app)

    try:
        r_page = client.get("/ttc/?token=stale")
        assert r_page.status_code == 200
        assert '<base href="/ttc/">' in r_page.text
        assert "token=test-page-token" in seen[-1]
        assert "stale" not in seen[-1]

        r_open = client.post("/api/v1/documents", json={"path": "/tmp/part.step"}, headers={"x-cad-viewer": "1"})
        assert r_open.status_code == 200
        assert guard == ["1"]

        r_api = client.get("/api/v1/server")
        assert r_api.status_code == 200
        assert r_api.json()["app"] == "cad-viewer"
        assert seen[-1].startswith("/api/v1/server")

        document = "022d6ced-725d-5baf-82d5-e63376d306be"
        r_doc = client.get(f"/{document}")
        assert r_doc.status_code == 200
        assert seen[-1].startswith(f"/{document}")

        r_redirect = client.get("/ttc/old", follow_redirects=False)
        assert r_redirect.status_code == 302
        assert r_redirect.headers["location"] == "/ttc/new"

        r_bare = client.get("/ttc?a=1", follow_redirects=False)
        assert r_bare.status_code == 307
        assert r_bare.headers["location"] == "/ttc/?a=1"
    finally:
        engine.shutdown()
        thread.join(timeout=5)

    monkeypatch.setenv("CAD_STATE_DIR", str(tmp_path / "no-engine"))
    r_none = client.get("/ttc/")
    assert r_none.status_code == 503


def test_text_to_cad_plugin_is_listed(tmp_path: Path) -> None:
    app = create_app(data_dir=_copy_example_data(tmp_path))
    client = TestClient(app)
    plugins = client.get("/api/plugins").json()["plugins"]
    viewer = next(p for p in plugins if p["id"] == "text-to-cad")
    assert viewer["kind"] == "iframe"
    assert viewer["entry"] == "/ttc/"


def test_terminal_websocket_pty_shell(tmp_path: Path) -> None:
    import asyncio
    import socket

    import uvicorn
    import websockets

    data_dir = _copy_example_data(tmp_path)
    app = create_app(data_dir=data_dir)

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]

    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        for _ in range(50):
            if server.started:
                break
            time.sleep(0.05)
        assert server.started

        async def _run_shell() -> str:
            url = f"ws://127.0.0.1:{port}/api/terminal/ws?cols=100&rows=30"
            async with websockets.connect(url) as ws:
                await ws.send(json.dumps({"type": "ping"}))
                for _ in range(20):
                    msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
                    if msg["type"] == "pong":
                        break
                else:
                    raise AssertionError("terminal did not answer ping")

                await ws.send(json.dumps({"type": "input", "data": "echo workshop-terminal-ok\r"}))
                collected = ""
                while "workshop-terminal-ok" not in collected:
                    msg = json.loads(await asyncio.wait_for(ws.recv(), timeout=10))
                    if msg["type"] == "output":
                        collected += msg["data"]
                    elif msg["type"] == "exit":
                        break
                return collected

        output = asyncio.run(_run_shell())
        assert "workshop-terminal-ok" in output
    finally:
        server.should_exit = True
        thread.join(timeout=5)


def test_voice_status_endpoint(tmp_path: Path, monkeypatch) -> None:
    from backend import voice as voice_mod

    async def _unreachable(_data_dir: Path, timeout: float = 1.5) -> bool:
        return False

    monkeypatch.setattr(voice_mod, "check_opencode_reachable", _unreachable)
    data_dir = _copy_example_data(tmp_path)
    app = create_app(data_dir=data_dir)
    client = TestClient(app)

    resp = client.get("/api/voice/status")
    assert resp.status_code == 200
    payload = resp.json()
    assert "ready" in payload
    assert "faster_whisper" in payload and "model" in payload["faster_whisper"]
    assert "piper" in payload and "available" in payload["piper"]
    assert payload["opencode"]["reachable"] is False


def test_voice_markdown_and_sentence_splitting() -> None:
    from backend.voice import CODE_BLOCK_NOTE, extract_complete_sentences, strip_markdown_for_speech

    md = (
        "## Status\n"
        "Hier ist ein **wichtiger** Link: [Doku](https://example.com) und `foo()`.\n"
        "```python\n"
        "def build():\n"
        "    return 42\n"
        "```"
    )
    spoken = strip_markdown_for_speech(md)
    assert "**" not in spoken
    assert "https://example.com" not in spoken
    assert "Doku" in spoken
    assert "foo()" in spoken
    assert CODE_BLOCK_NOTE in spoken

    # Streaming sentence splitting: holds incomplete tail and open code fences.
    sentences, rem = extract_complete_sentences("Hallo Welt! Wie geht es ")
    assert sentences == ["Hallo Welt!"]
    assert rem == "Wie geht es "

    s2, rem2 = extract_complete_sentences("Vor dem Code. ```python\nprint('x')")
    assert s2 == ["Vor dem Code."]
    assert rem2.startswith("```python")

    s3, rem3 = extract_complete_sentences(rem2 + "\n```\nFertig.")
    assert CODE_BLOCK_NOTE in s3
    assert rem3 == "Fertig."

    s4, rem4 = extract_complete_sentences(rem3, flush=True)
    assert s4 == ["Fertig."]
    assert rem4 == ""

