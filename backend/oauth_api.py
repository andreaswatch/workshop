"""Minimal OAuth 2.1 authorization server for MCP clients (RFC 8414 / RFC 7591 / RFC 7636).

Lets OAuth-only MCP clients (Gemini web custom apps, and similar) connect to /mcp:
they register dynamically, the user approves once on a consent page (authorized with
the stored agent password), and the issued access token is a regular Workshop agent
token - so scope, default session, and revocation work exactly like manual tokens.

Routes (Gemini-compatible: discovery is served *inside* the resource path as
Google's Connected Apps docs specify, so the existing NPM `/mcp` location covers
everything; origin-level well-known aliases are kept for spec-compliant clients):
  GET  /mcp/.well-known/oauth-authorization-server      - RFC 8414 metadata (Gemini probe #1)
  GET  /mcp/.well-known/openid-configuration             - Gemini probe #2 alias
  GET  /.well-known/oauth-authorization-server[/mcp]     - origin-level aliases
  GET  /.well-known/oauth-protected-resource[/mcp]       - RFC 9728 metadata
  POST /mcp/register                                      - dynamic client registration
  GET  /mcp/authorize                                     - consent page (agent password)
  POST /mcp/authorize                                     - approve -> 302 with auth code
  POST /mcp/token                                         - code + PKCE -> bearer token
"""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import sys
import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Form, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse

from backend.tokens import SCOPE_CONTROL, SCOPE_READ, TokenStore

_SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))
import agent_jobs  # noqa: E402

CODE_TTL_SECONDS = 600
CLIENTS_FILE_NAME = "oauth-clients.json"

CONSENT_HTML = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Workshop OS - Authorize {client}</title>
<style>
body{{font-family:system-ui,sans-serif;background:#0b0e14;color:#eef2f6;display:grid;place-items:center;min-height:100vh;margin:0}}
.card{{background:#121822;border:1px solid #2b364a;border-radius:12px;padding:28px;width:min(420px,92vw)}}
h1{{font-size:1.1rem;margin:0 0 6px}}
p{{color:#9fb0c3;font-size:.9rem;line-height:1.5}}
.badge{{display:inline-block;background:#192230;border-radius:6px;padding:2px 8px;font-size:.8rem;margin:2px 2px 2px 0}}
input{{width:100%;padding:11px;border-radius:8px;border:1px solid #2b364a;background:#0e131b;color:inherit;font-size:1rem;margin:10px 0 14px;box-sizing:border-box}}
button{{width:100%;padding:12px;border:0;border-radius:8px;background:#4c8dff;color:#fff;font-size:1rem;cursor:pointer}}
.e{{color:#ff7b7b}}
code{{background:#192230;padding:1px 5px;border-radius:4px}}
</style></head>
<body><form class="card" method="post" action="/mcp/authorize">
<h1>Authorize &quot;{client}&quot;</h1>
<p>The application above wants to connect to your <strong>Workshop Web OS</strong>
as an external agent and use the MCP tools below.</p>
<div>{scopes}</div>
{extra}
<p>Enter your <strong>Workshop agent password</strong> to approve the connection
(this is the password of the Workshop Agents gateway).</p>
<input type="password" name="password" placeholder="Agent password" autofocus required>
{hidden}
<button>Approve access</button>
</form></body></html>"""


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _pkce_matches(challenge: str, method: str, verifier: str) -> bool:
    if method != "S256":
        return False
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return secrets.compare_digest(_b64url(digest), challenge)


class _ClientStore:
    """Persisted dynamic client registrations (client_id -> name, redirect_uris)."""

    def __init__(self, data_dir: Path) -> None:
        self._path = data_dir / CLIENTS_FILE_NAME
        try:
            self._clients: dict[str, dict[str, Any]] = json.loads(self._path.read_text(encoding="utf-8"))
        except Exception:
            self._clients = {}

    def register(self, name: str, redirect_uris: list[str]) -> dict[str, Any]:
        client_id = "wsoc_" + secrets.token_hex(8)
        record = {
            "name": name,
            "redirect_uris": redirect_uris,
            "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        self._clients[client_id] = record
        self._save()
        return {"client_id": client_id, **record}

    def get(self, client_id: str) -> dict[str, Any] | None:
        return self._clients.get(client_id)

    def _save(self) -> None:
        tmp = self._path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._clients, indent=2), encoding="utf-8")
        tmp.replace(self._path)


def _base_url(request: Request) -> str:
    scheme = request.headers.get("x-forwarded-proto") or request.url.scheme
    host = request.headers.get("host") or request.url.netloc
    return f"{scheme}://{host}".rstrip("/")


def _public_base(request: Request, data_dir: Path) -> str:
    """Public origin override; falls back to the forwarded request base."""
    override_file = data_dir / "oauth-public-base.txt"
    try:
        return override_file.read_text(encoding="utf-8").strip() or _base_url(request)
    except FileNotFoundError:
        return _base_url(request)


def create_oauth_router(token_store: TokenStore, data_dir: Path) -> APIRouter:
    router = APIRouter(tags=["oauth"])
    clients = _ClientStore(data_dir)
    pending_codes: dict[str, dict[str, Any]] = {}

    def _metadata(request: Request) -> dict[str, Any]:
        base = _public_base(request, data_dir)
        return {
            "issuer": f"{base}/mcp",
            "authorization_endpoint": f"{base}/mcp/authorize",
            "token_endpoint": f"{base}/mcp/token",
            "registration_endpoint": f"{base}/mcp/register",
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code"],
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": ["none"],
            "scopes_supported": [SCOPE_READ, SCOPE_CONTROL],
            "resource": f"{base}/mcp",
        }

    def _protected_resource(request: Request) -> dict[str, Any]:
        base = _public_base(request, data_dir)
        return {
            "resource": f"{base}/mcp",
            "authorization_servers": [f"{base}/mcp"],
            "scopes_supported": [SCOPE_READ, SCOPE_CONTROL],
        }

    @router.get("/.well-known/oauth-authorization-server")
    @router.get("/.well-known/oauth-authorization-server/mcp")
    @router.get("/mcp/.well-known/oauth-authorization-server")
    @router.get("/mcp/.well-known/openid-configuration")
    def well_known_as(request: Request) -> dict[str, Any]:
        return _metadata(request)

    @router.get("/.well-known/oauth-protected-resource")
    @router.get("/.well-known/oauth-protected-resource/mcp")
    @router.get("/mcp/.well-known/oauth-protected-resource")
    def well_known_pr(request: Request) -> dict[str, Any]:
        return _protected_resource(request)

    @router.post("/mcp/register")
    def register_client(body: dict[str, Any]) -> JSONResponse:
        name = str(body.get("client_name") or "").strip() or "Unnamed MCP client"
        raw_uris = body.get("redirect_uris") or []
        if not isinstance(raw_uris, list) or not raw_uris:
            raise HTTPException(status_code=400, detail="redirect_uris is required")
        redirect_uris = [str(u).strip() for u in raw_uris if str(u).strip().startswith("https://")]
        if not redirect_uris:
            raise HTTPException(status_code=400, detail="redirect_uris must be https URLs")
        record = clients.register(name, redirect_uris)
        return JSONResponse(
            content={
                **record,
                "token_endpoint_auth_method": "none",
                "client_id_issued_at": int(time.time()),
            }
        )

    def _authorize_params(request: Request, form: dict[str, str]) -> tuple[dict[str, str], str]:
        client_id = form.get("client_id", "")
        redirect_uri = form.get("redirect_uri", "")
        challenge = form.get("code_challenge", "")
        client = clients.get(client_id)
        if client is None or redirect_uri not in client.get("redirect_uris", []):
            raise HTTPException(status_code=400, detail="Unknown client_id or redirect_uri not registered")
        if not challenge:
            raise HTTPException(status_code=400, detail="code_challenge (PKCE S256) is required")
        if form.get("code_challenge_method", "S256") != "S256":
            raise HTTPException(status_code=400, detail="only code_challenge_method=S256 is supported")
        return client, redirect_uri  # type: ignore[return-value]

    def _hidden_fields(form: dict[str, str]) -> str:
        names = ("response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope")
        return "".join(
            f'<input type="hidden" name="{n}" value="{_html_escape(form.get(n, ""))}">' for n in names
        )

    def _render_page(client: dict[str, str], scopes: list[str], error: str, form: dict[str, str]) -> HTMLResponse:
        html = _render_consent(client["name"], scopes, error, _hidden_fields(form))
        return HTMLResponse(html, status_code=401 if error else 200)

    @router.get("/mcp/authorize")
    def authorize_page(
        request: Request,
        response_type: str = "code",
        client_id: str = "",
        redirect_uri: str = "",
        code_challenge: str = "",
        code_challenge_method: str = "S256",
        state: str = "",
        scope: str = "",
    ) -> HTMLResponse:
        form = {
            "response_type": response_type,
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "code_challenge": code_challenge,
            "code_challenge_method": code_challenge_method,
            "state": state,
            "scope": scope,
        }
        if response_type != "code":
            raise HTTPException(status_code=400, detail="only response_type=code is supported")
        client, _ = _authorize_params(request, form)
        scopes = _parse_scope(scope)
        return _render_page(client, scopes, "", form)

    @router.post("/mcp/authorize")
    async def authorize_submit(
        request: Request,
        response_type: str = Form("code"),
        client_id: str = Form(""),
        redirect_uri: str = Form(""),
        code_challenge: str = Form(""),
        code_challenge_method: str = Form("S256"),
        state: str = Form(""),
        scope: str = Form(""),
        password: str = Form(""),
    ) -> Response:
        form = {
            "response_type": response_type,
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "code_challenge": code_challenge,
            "code_challenge_method": code_challenge_method,
            "state": state,
            "scope": scope,
        }
        if response_type != "code":
            raise HTTPException(status_code=400, detail="only response_type=code is supported")
        client, redirect_uri = _authorize_params(request, form)
        scopes = _parse_scope(scope)

        if not agent_jobs.check_password(Path(data_dir), password):
            await _brief_pause()
            return _render_page(client, scopes, "Wrong password.", form)

        code = secrets.token_urlsafe(24)
        pending_codes[code] = {
            "client_id": client_id,
            "redirect_uri": redirect_uri,
            "code_challenge": code_challenge,
            "scopes": scopes,
            "expires": time.time() + CODE_TTL_SECONDS,
        }
        sep = "&" if "?" in redirect_uri else "?"
        location = f"{redirect_uri}{sep}code={_b64url(code.encode())}"
        if state:
            location += f"&state={state}"
        return RedirectResponse(url=location, status_code=302)

    @router.post("/mcp/token")
    async def token_exchange(
        request: Request,
        grant_type: str = Form(""),
        code: str = Form(""),
        redirect_uri: str = Form(""),
        client_id: str = Form(""),
        code_verifier: str = Form(""),
    ) -> JSONResponse:
        if grant_type != "authorization_code":
            return JSONResponse(status_code=400, content={"error": "unsupported_grant_type"})
        raw = code.encode("ascii", errors="ignore") if code else b""
        padded = raw + b"=" * (-len(raw) % 4)
        try:
            auth_code = base64.urlsafe_b64decode(padded).decode("utf-8")
        except Exception:
            return JSONResponse(status_code=400, content={"error": "invalid_grant"})
        entry = pending_codes.pop(auth_code, None)
        if entry is None or entry["expires"] < time.time() or entry["client_id"] != client_id:
            return JSONResponse(status_code=400, content={"error": "invalid_grant"})
        if entry["redirect_uri"] != redirect_uri or not code_verifier:
            return JSONResponse(status_code=400, content={"error": "invalid_grant"})
        if not _pkce_matches(entry["code_challenge"], "S256", code_verifier):
            return JSONResponse(status_code=400, content={"error": "invalid_grant"})

        client = clients.get(client_id) or {}
        try:
            access_token, record = token_store.create(
                str(client.get("name") or client_id),
                entry["scopes"],
                "",
            )
        except ValueError as exc:
            return JSONResponse(status_code=400, content={"error": f"invalid_scope: {exc}"})
        return JSONResponse(
            content={
                "access_token": access_token,
                "token_type": "Bearer",
                "scope": " ".join(record["scopes"]),
                "created_token_id": record["id"],
            }
        )

    return router


def _parse_scope(scope: str) -> list[str]:
    requested = [s for s in (scope or "").replace(",", " ").split() if s]
    if SCOPE_CONTROL in requested and SCOPE_READ not in requested:
        requested.insert(0, SCOPE_READ)
    return requested or [SCOPE_READ]


def _html_escape(value: str) -> str:
    return (
        value.replace("&", "&amp;")
        .replace('"', "&quot;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
    )


def _render_consent(client_name: str, scopes: list[str], error: str, hidden: str) -> str:
    badges = "".join(f'<span class="badge">{s}</span>' for s in scopes)
    extra = '<p class="e">Wrong password.</p>' if error else ""
    return CONSENT_HTML.format(client=client_name, scopes=badges, extra=extra, hidden=hidden)


async def _brief_pause() -> None:
    import asyncio

    await asyncio.sleep(1.0)
