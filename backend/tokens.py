"""API token store for external MCP agents.

Tokens are generated once, shown to the operator a single time, and only their
SHA-256 hash is persisted (``agent-tokens.yaml`` inside the workshop data dir).
"""

from __future__ import annotations

import hashlib
import secrets
import threading
import time
from pathlib import Path
from typing import Any

import yaml

TOKEN_FILE_NAME = "agent-tokens.yaml"
TOKEN_PREFIX = "wsk"
SCOPE_READ = "read"
SCOPE_CONTROL = "control"
SCOPE_FILES = "files"
SCOPE_SHELL = "shell"
VALID_SCOPES = (SCOPE_READ, SCOPE_CONTROL, SCOPE_FILES, SCOPE_SHELL)
_LAST_USED_WRITE_INTERVAL = 60.0


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


class TokenStore:
    """Thread-safe YAML-backed token store (hashes only, no plaintext secrets)."""

    def __init__(self, data_dir: Path) -> None:
        self._path = Path(data_dir) / TOKEN_FILE_NAME
        self._lock = threading.Lock()
        self._tokens: list[dict[str, Any]] = []
        self._dirty_since: float | None = None
        self._load()

    # -- persistence -------------------------------------------------------

    def _load(self) -> None:
        if not self._path.exists():
            self._tokens = []
            return
        try:
            raw = yaml.safe_load(self._path.read_text(encoding="utf-8")) or {}
        except Exception:
            raw = {}
        tokens = raw.get("tokens") if isinstance(raw, dict) else None
        self._tokens = [t for t in tokens if isinstance(t, dict)] if isinstance(tokens, list) else []

    def _save_locked(self) -> None:
        payload = {"schema_version": 1, "tokens": self._tokens}
        tmp = self._path.with_suffix(self._path.suffix + ".tmp")
        tmp.write_text(yaml.safe_dump(payload, sort_keys=False, allow_unicode=True), encoding="utf-8")
        tmp.replace(self._path)
        self._dirty_since = None

    # -- management --------------------------------------------------------

    def create(
        self,
        name: str,
        scopes: list[str] | None = None,
        default_session: str = "",
    ) -> tuple[str, dict[str, Any]]:
        """Create a token and return ``(plaintext_token, public_record)``."""
        clean_name = (name or "").strip()
        if not clean_name:
            raise ValueError("Token name is required")
        requested = [s for s in (scopes or [SCOPE_READ]) if s]
        bad = [s for s in requested if s not in VALID_SCOPES]
        if bad:
            raise ValueError(f"Unknown scope(s): {', '.join(bad)}")
        if SCOPE_CONTROL in requested and SCOPE_READ not in requested:
            requested.insert(0, SCOPE_READ)
        token_id = secrets.token_hex(4)
        secret = secrets.token_urlsafe(32)
        token = f"{TOKEN_PREFIX}_{token_id}_{secret}"
        record = {
            "id": token_id,
            "name": clean_name,
            "prefix": f"{TOKEN_PREFIX}_{token_id}",
            "hash": _hash_token(token),
            "scopes": requested,
            "default_session": (default_session or "").strip(),
            "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "last_used_at": None,
            "revoked": False,
        }
        with self._lock:
            self._tokens.append(record)
            self._save_locked()
        return token, self._public(record)

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            return [self._public(t) for t in self._tokens]

    def revoke(self, token_id: str) -> bool:
        with self._lock:
            for t in self._tokens:
                if t.get("id") == token_id and not t.get("revoked"):
                    t["revoked"] = True
                    self._save_locked()
                    return True
        return False

    def update_scopes(self, token_id: str, scopes: list[str] | None) -> dict[str, Any] | None:
        """Change the scopes of an existing (non-revoked) token; returns the public record."""
        requested = [s for s in (scopes or []) if s]
        bad = [s for s in requested if s not in VALID_SCOPES]
        if bad:
            raise ValueError(f"Unknown scope(s): {', '.join(bad)}")
        if SCOPE_CONTROL in requested and SCOPE_READ not in requested:
            requested.insert(0, SCOPE_READ)
        with self._lock:
            for t in self._tokens:
                if t.get("id") == token_id and not t.get("revoked"):
                    t["scopes"] = requested
                    self._save_locked()
                    return self._public(t)
        return None

    def verify(self, token: str) -> dict[str, Any] | None:
        """Return the token record (with scopes) if valid, else ``None``."""
        if not token:
            return None
        digest = _hash_token(token)
        now = time.time()
        with self._lock:
            for t in self._tokens:
                if t.get("revoked") or t.get("hash") != digest:
                    continue
                t["last_used_at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))
                if self._dirty_since is None:
                    self._dirty_since = now
                elif now - self._dirty_since >= _LAST_USED_WRITE_INTERVAL:
                    self._save_locked()
                return self._public(t)
        return None

    @staticmethod
    def _public(record: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in record.items() if k != "hash"}
