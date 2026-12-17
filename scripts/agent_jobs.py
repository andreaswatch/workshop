#!/usr/bin/env python3
"""Agent password storage (scrypt hash in <data>/agent-runs/.password) shared by the
Workshop Web UI and the agent gateway."""

from __future__ import annotations

import hashlib
import secrets
from pathlib import Path

def runs_dir(data_dir: Path) -> Path:
    d = data_dir / "agent-runs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def set_password(data_dir: Path, password: str) -> None:
    salt = secrets.token_bytes(16)
    h = hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1)
    f = runs_dir(data_dir) / ".password"
    f.write_text(salt.hex() + ":" + h.hex())
    f.chmod(0o600)


def has_password(data_dir: Path) -> bool:
    return (runs_dir(data_dir) / ".password").exists()


def check_password(data_dir: Path, password: str) -> bool:
    f = runs_dir(data_dir) / ".password"
    if not f.exists():
        return False
    salt_hex, h_hex = f.read_text().strip().split(":")
    h = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt_hex), n=2**14, r=8, p=1)
    return secrets.compare_digest(h.hex(), h_hex)
