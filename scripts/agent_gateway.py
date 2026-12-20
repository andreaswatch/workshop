#!/usr/bin/env python3
"""Gateway for the Workshop Web UI, Antigravity (`agy --hub`) and OpenCode web UI.

Starts `agy --hub` and `opencode serve` on loopback ports (never exposed directly) and
serves them on <host>:<port> and <host>:<opencode-port>. When --webui-port is set
(default: 8090), top-level `/`, `/api/*` and the CAD viewer (`/ttc/*`, document pages)
requests on <port> are forwarded to the local Workshop Inventory Web UI so the UI and
both agents share a single hostname and a single
reverse-proxy Basic Auth login (e.g. Nginx Proxy Manager). OpenCode is available on the same
origin under `/__opencode/`; the optional <opencode-port> listener is kept for dedicated
OpenCode hosting.

Pure stdlib: an HTTP-aware async TCP proxy supporting streaming RPCs and WebSockets.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import urllib.request
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import agent_jobs  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parent.parent
HUB_TOKEN: str | None = None
HUB_SESSION: str | None = None
_HUB_SESSION_FOR: str | None = None
OPENCODE_PASSWORD: str | None = None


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

LOGIN_HTML = """<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>Workshop Agents</title>
<style>body{font-family:system-ui;background:#0f1115;color:#e6e6e6;display:grid;place-items:center;height:100vh;margin:0}
form{display:grid;gap:12px;width:min(320px,90vw)}input,button{padding:12px;border-radius:8px;border:1px solid #333;font-size:1rem}
input{background:#181b22;color:inherit}button{background:#4c8dff;color:#fff;border:0}.e{color:#ff7b7b}</style>
<form method=post action=/__login><h2>Workshop Agents</h2>%s
<input type=password name=password placeholder=Password autofocus><button>Sign in</button></form>"""

WEBUI_PATHS = {"/index.html", "/manifest.webmanifest", "/api/inventory", "/api/snapmaker-live", "/api/config"}
# A CAD document page of the text-to-cad viewer proxied by the Web UI (``/ttc``).
DOCUMENT_PATH = re.compile(r"/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")


def start_hub(hub_port: int) -> subprocess.Popen:
    proc = subprocess.Popen(
        ["agy", "--hub", "--hub-port", str(hub_port)], cwd=REPO_ROOT,
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )

    def pump() -> None:
        global HUB_TOKEN
        for line in proc.stdout:  # type: ignore[union-attr]
            m = re.search(r"#t=([0-9a-f]+)", line)
            if m:
                HUB_TOKEN = m.group(1)
            print("[hub]", line.rstrip(), flush=True)

    threading.Thread(target=pump, daemon=True).start()
    return proc


def opencode_password(data_dir: Path) -> str:
    """Derive a stable OpenCode server password from the stored agent password hash."""
    f = agent_jobs.runs_dir(data_dir) / ".password"
    if f.exists():
        pw_hash = f.read_text().strip()
        return hashlib.sha256(("oc:" + pw_hash).encode()).hexdigest()
    return os.urandom(32).hex()


def resolve_opencode_bin() -> str | None:
    found = shutil.which("opencode")
    if found:
        return found
    local = Path.home() / ".opencode" / "bin" / "opencode"
    return str(local) if local.is_file() and os.access(local, os.X_OK) else None


def start_opencode(port: int, password: str) -> subprocess.Popen:
    binary = resolve_opencode_bin()
    if not binary:
        raise FileNotFoundError("opencode binary not found")
    env = dict(os.environ)
    env["OPENCODE_SERVER_PASSWORD"] = password
    env["OPENCODE_SERVER_USERNAME"] = "opencode"
    env["OPENCODE_PASSWORD"] = password
    proc = subprocess.Popen(
        [binary, "serve", "--hostname", "127.0.0.1", "--port", str(port)],
        cwd=REPO_ROOT, env=env,
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )

    def pump() -> None:
        for line in proc.stdout:  # type: ignore[union-attr]
            print("[opencode]", line.rstrip(), flush=True)

    threading.Thread(target=pump, daemon=True).start()
    return proc


def get_hub_session(hub_port: int) -> str | None:
    global HUB_SESSION, _HUB_SESSION_FOR
    tok = HUB_TOKEN
    if not tok:
        return None
    if HUB_SESSION and _HUB_SESSION_FOR == tok:
        return HUB_SESSION
    try:
        req = urllib.request.Request(
            f"http://127.0.0.1:{hub_port}/auth",
            method="POST",
            data=json.dumps({"bootstrapToken": tok}).encode("utf-8"),
            headers={"Content-Type": "application/json", "Origin": f"http://localhost:{hub_port}"},
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            sess = json.loads(resp.read().decode("utf-8")).get("sessionToken")
            if sess:
                HUB_SESSION = sess
                _HUB_SESSION_FOR = tok
                return sess
    except Exception:
        pass
    return None


STATIC_EXTS = (".js", ".css", ".wasm", ".png", ".svg", ".ico", ".otf", ".ttf", ".woff", ".woff2", ".json", ".webmanifest", ".map")
OPENCODE_PREFIX = "/__opencode"

# Rewrites every root-relative URL of the OpenCode web app to the /__opencode prefix so the
# app (including its dynamically imported chunks) stays inside the proxied namespace, and keeps
# the router happy by exposing the original app path while the document is mounted.
OPENCODE_INJECT_TEMPLATE = """<script>(function(){
var PREFIX=__PREFIX__;var APP_PATH=__APP_PATH__;
var origReplace=history.replaceState.bind(history);var origPush=history.pushState.bind(history);
function prefix(u){
  try{
    if(u===undefined||u===null)return u;
    if(typeof u!=="string")u=String(u);
    if(u.indexOf("//")===0)return u;
    if(/^https?:\\/\\//i.test(u)){
      var a=new URL(u,location.href);
      if(a.origin!==location.origin)return u;
      return a.origin+PREFIX+a.pathname+a.search+a.hash;
    }
    if(u.charAt(0)==="/"){
      if(u.indexOf(PREFIX)===0)return u;
      return PREFIX+u;
    }
    return u;
  }catch(e){return u;}
}
history.pushState=function(s,t,u){return origPush(s,t,prefix(u));};
history.replaceState=function(s,t,u){return origReplace(s,t,prefix(u));};
var of=window.fetch;window.fetch=function(a,b){try{
  var req=(a instanceof Request)?a:null;
  var url=req?req.url:String(a);
  var abs=null;try{abs=new URL(url,location.href);}catch(e){}
  var same=abs?(abs.origin===location.origin):true;
  // Never rebuild a Request: new Request(url, req) turns its body into a stream, and the
  // browser then fails to send it (e.g. POST .../prompt_async). Tag it for the gateway
  // instead, which routes X-Workshop-Agent: opencode traffic to the OpenCode upstream.
  if(req){if(same){try{req.headers.set('X-Workshop-Agent','opencode');}catch(e){}}a=req;}
  else{a=prefix(url);if(same){b=Object.assign({},b||{});b.headers=new Headers(b.headers||{});b.headers.set('X-Workshop-Agent','opencode');}}
}catch(e){}return of.call(this,a,b);};
if(window.EventSource){var OE=window.EventSource;window.EventSource=function(u,o){return new OE(prefix(String(u)),o);};}
if(window.WebSocket){var OW=window.WebSocket;window.WebSocket=function(u,p){return new OW(prefix(String(u)),p);};}
try{origReplace(null,"",APP_PATH);}catch(e){}
window.addEventListener("load",function(){try{if(location.pathname===APP_PATH)origReplace(null,"",PREFIX+APP_PATH);}catch(e){}});
})();</script>"""

OPENCODE_STATIC_RE = re.compile(
    rb"""(?P<q>["'])/(?P<path>(?:assets/|favicon[^"']*|site\.webmanifest|apple-touch-icon[^"']*|"""
    rb"""apple-mobile-icon[^"']*|social-share\.png))"""
)


def opencode_inject(app_path: str) -> bytes:
    return (
        OPENCODE_INJECT_TEMPLATE
        .replace("__PREFIX__", json.dumps(OPENCODE_PREFIX))
        .replace("__APP_PATH__", json.dumps(app_path))
    ).encode("utf-8")


def rewrite_opencode_html(body: bytes) -> bytes:
    """Point the OpenCode shell's own static assets to the /__opencode namespace."""
    prefix = OPENCODE_PREFIX.encode("utf-8")

    def repl(m: "re.Match[bytes]") -> bytes:
        return m.group("q") + prefix + b"/" + m.group("path")

    return OPENCODE_STATIC_RE.sub(repl, body)


def is_opencode_request(target: str, hd: dict[str, str]) -> bool:
    """Detect OpenCode UI traffic on the shared gateway port."""
    path, _, query = target.partition("?")
    if path == OPENCODE_PREFIX or path.startswith(OPENCODE_PREFIX + "/"):
        return True
    if parse_qs(query).get("__oc") == ["1"]:
        return True
    if hd.get("x-workshop-agent", "").lower() == "opencode":
        return True
    referer = hd.get("referer", "")
    if referer:
        try:
            ref_path = urlsplit(referer).path
        except ValueError:
            ref_path = ""
        if ref_path == OPENCODE_PREFIX or ref_path.startswith(OPENCODE_PREFIX + "/"):
            return True
    return False


def fetch_html(port: int, target: str, auth_header: str = "") -> tuple[int, str, list[tuple[str, str]], bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    try:
        headers = {"Host": f"localhost:{port}", "Connection": "close"}
        if auth_header:
            headers["Authorization"] = auth_header
        conn.request("GET", target, headers=headers)
        resp = conn.getresponse()
        body = resp.read()
        hdrs = [
            (k, v)
            for k, v in resp.getheaders()
            if k.lower() not in ("transfer-encoding", "content-length", "connection", "content-security-policy", "cross-origin-resource-policy")
        ]
        return resp.status, resp.reason, hdrs, body
    finally:
        conn.close()


def strip_opencode_prefix(target: str) -> str:
    path, sep, query = target.partition("?")
    if path == OPENCODE_PREFIX:
        path = "/"
    elif path.startswith(OPENCODE_PREFIX + "/"):
        path = path[len(OPENCODE_PREFIX):]
    return path + (sep + query if sep else "")


def frame_csp(hd: dict[str, str], extra_ancestors: str) -> str:
    host = hd.get("host", "localhost").rsplit(":", 1)[0]
    return f"frame-ancestors 'self' http://{host}:* https://{host}:* {extra_ancestors}".strip()


def fetch_hub_html(hub_port: int, target: str) -> tuple[int, str, list[tuple[str, str]], bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", hub_port, timeout=15)
    try:
        conn.request("GET", target, headers={"Host": f"localhost:{hub_port}", "Connection": "close"})
        resp = conn.getresponse()
        body = resp.read()
        ctype = resp.getheader("Content-Type", "")
        if "text/html" in ctype.lower():
            sess = get_hub_session(hub_port)
            if sess:
                body = body.replace(b'"csrfToken":""', f'"csrfToken":"{sess}"'.encode("utf-8"), 1)
        hdrs = [
            (k, v)
            for k, v in resp.getheaders()
            if k.lower() not in ("transfer-encoding", "content-length", "connection", "content-security-policy", "cross-origin-resource-policy")
        ]
        return resp.status, resp.reason, hdrs, body
    finally:
        conn.close()


def session_cookie(data_dir: Path) -> str:
    h = (agent_jobs.runs_dir(data_dir) / ".password").read_text()
    return hashlib.sha256(("gw:" + h).encode()).hexdigest()


async def respond(w: asyncio.StreamWriter, status: str, body: bytes, ctype="text/html; charset=utf-8", extra=()):
    head = [f"HTTP/1.1 {status}", f"Content-Type: {ctype}", f"Content-Length: {len(body)}",
            "Cache-Control: no-store", "Connection: close", *extra, "", ""]
    w.write("\r\n".join(head).encode() + body)
    await w.drain()
    w.close()


async def pipe_req(cr: asyncio.StreamReader, uw: asyncio.StreamWriter):
    try:
        while data := await cr.read(65536):
            uw.write(data)
            await uw.drain()
        if uw.can_write_eof():
            uw.write_eof()
    except Exception:
        pass


async def pipe_resp(ur: asyncio.StreamReader, cw: asyncio.StreamWriter, uw: asyncio.StreamWriter,
                    allow_csp: str | None = None):
    try:
        if allow_csp is not None:
            rhead = await ur.readuntil(b"\r\n\r\n")
            rl = rhead.decode("latin-1").split("\r\n")[:-2]
            rl = [
                l
                for l in rl
                if not l.lower().startswith(("content-security-policy:", "cross-origin-resource-policy:"))
            ] + [
                "Content-Security-Policy: " + allow_csp,
                "Cross-Origin-Resource-Policy: same-origin",
            ]
            cw.write(("\r\n".join(rl) + "\r\n\r\n").encode("latin-1"))
            await cw.drain()
        while data := await ur.read(65536):
            cw.write(data)
            await cw.drain()
    except Exception:
        pass
    finally:
        for w in (cw, uw):
            try:
                w.close()
            except Exception:
                pass


def is_webui_request(target: str, hd: dict[str, str], webui_port: int) -> bool:
    if not webui_port:
        return False
    path, _, query = target.partition("?")
    if (
        path in WEBUI_PATHS
        or path == "/mcp"
        or path.startswith("/mcp/")
        or path.startswith("/.well-known/oauth-")
        or path.startswith("/api/")
        or path.startswith("/ui/")
        or path.startswith("/plugins/")
        or path == "/ttc"
        or path.startswith("/ttc/")
        or DOCUMENT_PATH.fullmatch(path)
        or path == "/solidcraft"
        or path.startswith("/solidcraft/")
    ):
        return True
    if path == "/" and hd.get("sec-fetch-dest") != "iframe" and "hostTheme=" not in query:
        return True
    return False


async def proxy_to_opencode(
    cr: asyncio.StreamReader,
    cw: asyncio.StreamWriter,
    lines: list[str],
    headers: list[tuple[str, str]],
    hd: dict[str, str],
    target: str,
    port: int,
    password: str,
    extra_ancestors: str,
    inject_html: bool = False,
):
    method, _, version = lines[0].split(" ", 2)
    upgrade = "upgrade" in hd.get("connection", "").lower()
    path = target.partition("?")[0]
    mounted = path == OPENCODE_PREFIX or path.startswith(OPENCODE_PREFIX + "/")
    routed_target = strip_opencode_prefix(target) if mounted else target
    routed_line = f"{method} {routed_target} {version}"
    auth_header = "Basic " + base64.b64encode(f"opencode:{password}".encode()).decode("ascii")
    allow_csp = None if upgrade else frame_csp(hd, extra_ancestors)

    last_segment = path.rsplit("/", 1)[-1]
    agent_tagged = hd.get("x-workshop-agent", "").lower() == "opencode"
    dest = hd.get("sec-fetch-dest", "").lower()
    accept = hd.get("accept", "").lower()
    app_path = routed_target.partition("?")[0] or "/"
    is_document = (
        method == "GET"
        and not upgrade
        and not agent_tagged
        and not app_path.startswith("/api/")
        and (dest in ("document", "iframe", "frame") or "text/html" in accept or "." not in last_segment)
    )

    if inject_html and is_document:
        # The OpenCode app is a SPA: always serve its index shell and hand the requested
        # path to the client so deep links keep working behind the prefix.
        if not app_path.startswith("/"):
            app_path = "/" + app_path
        try:
            st, reason, hdrs, body = await asyncio.to_thread(fetch_html, port, "/", auth_header)
        except OSError:
            return await respond(cw, "502 Bad Gateway", b"Upstream not reachable", "text/plain")
        ctype = next((v for k, v in hdrs if k.lower() == "content-type"), "text/html; charset=utf-8")
        if "text/html" in ctype.lower():
            body = rewrite_opencode_html(body)
            inject = opencode_inject(app_path)
            if b"<head>" in body:
                body = body.replace(b"<head>", b"<head>" + inject, 1)
            else:
                body = inject + body
        extra = tuple(f"{k}: {v}" for k, v in hdrs if k.lower() != "content-type") + (
            f"Content-Security-Policy: {allow_csp}",
            "Cross-Origin-Resource-Policy: same-origin",
        )
        return await respond(cw, f"{st} {reason}", body, ctype=ctype, extra=extra)

    try:
        ur, uw = await asyncio.open_connection("127.0.0.1", port)
    except OSError:
        return await respond(cw, "502 Bad Gateway", b"Upstream not reachable", "text/plain")

    out = [routed_line]
    for k, v in headers:
        kl = k.strip().lower()
        if kl in ("host", "origin", "connection", "keep-alive", "proxy-connection", "authorization"):
            continue
        out.append(f"{k.strip()}: {v.strip()}")
    out.append(f"Host: localhost:{port}")
    out.append(f"Authorization: {auth_header}")
    out.append("Connection: " + ("Upgrade" if upgrade else "close"))
    uw.write(("\r\n".join(out) + "\r\n\r\n").encode("latin-1"))
    await uw.drain()

    if upgrade:
        await asyncio.gather(pipe_req(cr, uw), pipe_resp(ur, cw, uw, None))
        return

    req_task = asyncio.create_task(pipe_req(cr, uw))
    resp_task = asyncio.create_task(pipe_resp(ur, cw, uw, allow_csp))
    await resp_task
    req_task.cancel()


def make_opencode_handler(
    data_dir: Path,
    opencode_port: int,
    no_auth: bool,
    extra_ancestors: str,
    password: str,
):
    """Proxy the public OpenCode listener to the loopback `opencode serve` upstream."""
    async def handle(cr: asyncio.StreamReader, cw: asyncio.StreamWriter):
        try:
            raw = await asyncio.wait_for(cr.readuntil(b"\r\n\r\n"), 30)
        except Exception:
            cw.close()
            return
        lines = raw.decode("latin-1").split("\r\n")[:-2]
        if not lines or len(lines[0].split(" ", 2)) < 3:
            cw.close()
            return
        method, target, _ = lines[0].split(" ", 2)
        headers = [tuple(l.split(":", 1)) for l in lines[1:] if ":" in l]
        hd = {k.strip().lower(): v.strip() for k, v in headers}

        if not no_auth and not agent_jobs.has_password(data_dir):
            return await respond(cw, "503 Service Unavailable",
                                 b"No agent password set. Run: python3 scripts/web_ui.py --set-agent-password",
                                 "text/plain")
        cookie_ok = no_auth or f"agyhub={session_cookie(data_dir)}" in hd.get("cookie", "")

        if not no_auth and target.startswith("/__login") and method == "POST":
            n = int(hd.get("content-length", "0"))
            body = (await cr.readexactly(n)).decode() if n else ""
            pw = parse_qs(body).get("password", [""])[0]
            if agent_jobs.check_password(data_dir, pw):
                return await respond(cw, "303 See Other", b"", extra=(
                    f"Set-Cookie: agyhub={session_cookie(data_dir)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000"
                    + ("; Secure" if hd.get("x-forwarded-proto") == "https" else ""),
                    "Location: /"))
            await asyncio.sleep(1)
            return await respond(cw, "401 Unauthorized", (LOGIN_HTML % '<p class=e>Wrong password</p>').encode())

        if not cookie_ok:
            if method == "GET" and "upgrade" not in hd:
                return await respond(cw, "200 OK", (LOGIN_HTML % "").encode())
            return await respond(cw, "401 Unauthorized", b"unauthorized", "text/plain")

        if target.startswith("/__health"):
            return await respond(cw, "200 OK", b"opencode gateway ok", "text/plain")

        await proxy_to_opencode(
            cr, cw, lines, headers, hd, target, opencode_port, password, extra_ancestors
        )

    return handle


def make_handler(
    data_dir: Path,
    hub_port: int,
    webui_port: int,
    no_auth: bool,
    extra_ancestors: str,
    opencode_port: int = 0,
    opencode_password: str = "",
):
    async def handle(cr: asyncio.StreamReader, cw: asyncio.StreamWriter):
        try:
            raw = await asyncio.wait_for(cr.readuntil(b"\r\n\r\n"), 30)
        except Exception:
            cw.close()
            return
        lines = raw.decode("latin-1").split("\r\n")[:-2]
        if not lines or len(lines[0].split(" ", 2)) < 3:
            cw.close()
            return
        method, target, _ = lines[0].split(" ", 2)
        headers = [tuple(l.split(":", 1)) for l in lines[1:] if ":" in l]
        hd = {k.strip().lower(): v.strip() for k, v in headers}

        # /mcp (incl. capability URLs and the OAuth endpoints /mcp/.well-known,
        # /mcp/register, /mcp/authorize, /mcp/token) authenticates its clients
        # itself - bearer tokens inside the Web UI backend - so it bypasses the
        # gateway's cookie login (and is safe behind an NPM location with
        # auth_basic off). Origin-level OAuth discovery paths are equally open.
        mcp_path = target.partition("?")[0]
        is_mcp = (
            mcp_path == "/mcp"
            or mcp_path.startswith("/mcp/")
            or mcp_path.startswith("/.well-known/oauth-")
        )

        if not is_mcp:
            if not no_auth and not agent_jobs.has_password(data_dir):
                return await respond(cw, "503 Service Unavailable",
                                     b"No agent password set. Run: python3 scripts/web_ui.py --set-agent-password",
                                     "text/plain")
            cookie_ok = no_auth or f"agyhub={session_cookie(data_dir)}" in hd.get("cookie", "")

            if not no_auth and target.startswith("/__login") and method == "POST":
                n = int(hd.get("content-length", "0"))
                body = (await cr.readexactly(n)).decode() if n else ""
                pw = parse_qs(body).get("password", [""])[0]
                if agent_jobs.check_password(data_dir, pw):
                    return await respond(cw, "303 See Other", b"", extra=(
                        f"Set-Cookie: agyhub={session_cookie(data_dir)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000"
                        + ("; Secure" if hd.get("x-forwarded-proto") == "https" else ""),
                        "Location: /__open"))
                await asyncio.sleep(1)
                return await respond(cw, "401 Unauthorized", (LOGIN_HTML % '<p class=e>Wrong password</p>').encode())

            if not cookie_ok:
                if method == "GET" and "upgrade" not in hd:
                    return await respond(cw, "200 OK", (LOGIN_HTML % "").encode())
                return await respond(cw, "401 Unauthorized", b"unauthorized", "text/plain")

        to_opencode = bool(opencode_port) and is_opencode_request(target, hd)
        if to_opencode:
            await proxy_to_opencode(
                cr, cw, lines, headers, hd, target, opencode_port, opencode_password,
                extra_ancestors, inject_html=True,
            )
            return

        if target.startswith("/__open"):
            if not HUB_TOKEN:
                return await respond(cw, "503 Service Unavailable", b"Hub is starting, reload in a few seconds.", "text/plain")
            host_theme = "dark"
            query = target.partition("?")[2]
            for part in query.split("&"):
                key, _, value = part.partition("=")
                if key == "hostTheme" and value in ("dark", "light"):
                    host_theme = value
            return await respond(cw, "303 See Other", b"", extra=(f"Location: /?hostTheme={host_theme}#t={HUB_TOKEN}",))

        to_webui = is_webui_request(target, hd, webui_port)
        upstream_port = webui_port if to_webui else hub_port
        upgrade = "upgrade" in hd.get("connection", "").lower()

        if not to_webui and not upgrade and method == "GET":
            req_path = target.partition("?")[0].lower()
            if not req_path.endswith(STATIC_EXTS):
                try:
                    st, reason, hdrs, body = await asyncio.to_thread(fetch_hub_html, hub_port, target)
                except OSError:
                    return await respond(cw, "502 Bad Gateway", b"Upstream not reachable", "text/plain")
                host = hd.get("host", "localhost").rsplit(":", 1)[0]
                allow_csp = f"frame-ancestors 'self' http://{host}:* https://{host}:* {extra_ancestors}".strip()
                extra = tuple(f"{k}: {v}" for k, v in hdrs if k.lower() != "content-type") + (
                    f"Content-Security-Policy: {allow_csp}",
                    "Cross-Origin-Resource-Policy: same-origin",
                )
                ctype = next((v for k, v in hdrs if k.lower() == "content-type"), "text/html; charset=utf-8")
                return await respond(cw, f"{st} {reason}", body, ctype=ctype, extra=extra)

        try:
            ur, uw = await asyncio.open_connection("127.0.0.1", upstream_port)
        except OSError:
            return await respond(cw, "502 Bad Gateway", b"Upstream not reachable", "text/plain")
        out = [lines[0]]
        for k, v in headers:
            kl = k.strip().lower()
            if kl in ("host", "origin", "connection", "keep-alive", "proxy-connection"):
                continue
            out.append(f"{k.strip()}: {v.strip()}")
        if to_webui:
            # Preserve the public Host (and Origin) so the Web UI builds correct
            # absolute URLs (OAuth discovery metadata, consent redirects).
            out.append(f"Host: {hd.get('host', f'localhost:{upstream_port}')}")
            if "origin" in hd:
                out.append(f"Origin: {hd['origin']}")
        else:
            out.append(f"Host: localhost:{upstream_port}")
            if "origin" in hd:
                out.append(f"Origin: http://localhost:{upstream_port}")
        out.append("Connection: " + ("Upgrade" if upgrade else "close"))
        uw.write(("\r\n".join(out) + "\r\n\r\n").encode("latin-1"))
        await uw.drain()

        if upgrade:
            await asyncio.gather(pipe_req(cr, uw), pipe_resp(ur, cw, uw, None))
            return

        allow_csp = None
        if not to_webui:
            host = hd.get("host", "localhost").rsplit(":", 1)[0]
            allow_csp = f"frame-ancestors 'self' http://{host}:* https://{host}:* {extra_ancestors}".strip()

        req_task = asyncio.create_task(pipe_req(cr, uw))
        resp_task = asyncio.create_task(pipe_resp(ur, cw, uw, allow_csp))
        await resp_task
        req_task.cancel()

    return handle


async def amain(args):
    global OPENCODE_PASSWORD
    data_dir = resolve_data_dir(args.data_dir)
    hub_proc = start_hub(args.hub_port)
    opencode_proc = None
    opencode_server = None
    if not args.no_opencode:
        OPENCODE_PASSWORD = opencode_password(data_dir)
        try:
            opencode_proc = start_opencode(args.opencode_upstream_port, OPENCODE_PASSWORD)
        except FileNotFoundError:
            print("WARNING: 'opencode' binary not found in PATH; OpenCode sidebar disabled.", flush=True)

    if args.no_auth:
        print("WARNING: --no-auth: authentication is expected from the reverse proxy in front "
              "(bind to 127.0.0.1/bridge or firewall this port).", flush=True)

    server = await asyncio.start_server(
        make_handler(
            data_dir, args.hub_port, args.webui_port, args.no_auth, args.frame_ancestors,
            opencode_port=args.opencode_upstream_port if opencode_proc is not None else 0,
            opencode_password=OPENCODE_PASSWORD or "",
        ),
        args.host, args.port)
    print(f"Agent gateway on http://{args.host}:{args.port} -> hub 127.0.0.1:{args.hub_port}, "
          f"webui 127.0.0.1:{args.webui_port}", flush=True)

    if opencode_proc is not None:
        opencode_server = await asyncio.start_server(
            make_opencode_handler(data_dir, args.opencode_upstream_port, args.no_auth,
                                  args.frame_ancestors, OPENCODE_PASSWORD or ""),
            args.host, args.opencode_port)
        print(f"OpenCode gateway on http://{args.host}:{args.opencode_port} -> "
              f"opencode 127.0.0.1:{args.opencode_upstream_port}", flush=True)

    async with server:
        if opencode_server is not None:
            async with opencode_server:
                while hub_proc.poll() is None or (opencode_proc and opencode_proc.poll() is None):
                    await asyncio.sleep(2)
        else:
            while hub_proc.poll() is None:
                await asyncio.sleep(2)

    if opencode_proc is not None and opencode_proc.poll() is None:
        opencode_proc.terminate()
    if hub_proc.poll() is None:
        hub_proc.terminate()
    if hub_proc.returncode not in (0, None):
        sys.exit(f"hub exited with {hub_proc.returncode}")
    if opencode_proc is not None and opencode_proc.returncode not in (0, None):
        sys.exit(f"opencode exited with {opencode_proc.returncode}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=4401)
    ap.add_argument("--hub-port", type=int, default=4400)
    ap.add_argument("--webui-port", type=int, default=8090,
                    help="Local Workshop Web UI port for unified single-domain hosting (0 to disable)")
    ap.add_argument("--opencode-port", type=int, default=4402,
                    help="Public listener port for the OpenCode web UI")
    ap.add_argument("--opencode-upstream-port", type=int, default=4499,
                    help="Loopback port used by `opencode serve` (never exposed directly)")
    ap.add_argument("--no-opencode", action="store_true",
                    help="Do not start or proxy the OpenCode web UI")
    ap.add_argument("--data-dir", default=None)
    ap.add_argument("--no-auth", action="store_true",
                    help="Skip the built-in password; rely on a reverse proxy (e.g. Nginx Proxy Manager)")
    ap.add_argument("--frame-ancestors", default="",
                    help="Extra origins allowed to embed this UI, e.g. 'https://workshop.example.com'")
    args = ap.parse_args()
    try:
        asyncio.run(amain(args))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
