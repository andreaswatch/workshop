"""Interactive OS shell over WebSocket, backed by a local PTY.

Each WebSocket connection spawns its own interactive shell in a pseudo
terminal, so the browser gets a real tty (prompt, colours, job control) while
the frontend renders it with a terminal emulator.

Protocol (JSON text frames in both directions):

Client -> server:
    {"type": "input", "data": "ls\\r"}          raw keystrokes
    {"type": "resize", "cols": 120, "rows": 30} terminal size
    {"type": "ping"}                          keepalive

Server -> client:
    {"type": "output", "data": "..."}          shell output (UTF-8 text)
    {"type": "exit", "code": 0}                shell has exited
    {"type": "pong"}                          keepalive answer

The endpoint intentionally exposes a full shell on the Workshop OS host. The
Web UI itself is the security boundary: keep it access-controlled.
"""

from __future__ import annotations

import asyncio
import codecs
import fcntl
import json
import os
import pty
import signal
import struct
import subprocess
import termios
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

DEFAULT_COLS = 100
DEFAULT_ROWS = 30
MAX_COLS = 500
MAX_ROWS = 300
READ_CHUNK = 65536


def _default_shell() -> str:
    candidates = [os.environ.get("SHELL", ""), "/bin/bash", "/bin/sh"]
    for candidate in candidates:
        if candidate and Path(candidate).is_file():
            return candidate
    return "/bin/sh"


class PtySession:
    """An interactive shell process attached to a pseudo terminal."""

    def __init__(self, cwd: Path, cols: int = DEFAULT_COLS, rows: int = DEFAULT_ROWS) -> None:
        master_fd, slave_fd = pty.openpty()
        self.master_fd = master_fd
        self._pending_input = bytearray()
        self._winsize(cols, rows)
        env = dict(os.environ)
        env.setdefault("TERM", "xterm-256color")
        env.setdefault("COLORTERM", "truecolor")

        def _child_setup() -> None:
            # Own session plus the pty slave as controlling terminal, so the
            # shell gets job control and Ctrl-C/Ctrl-Z reach the foreground job.
            os.setsid()
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)

        try:
            self.process = subprocess.Popen(
                [_default_shell(), "-i"],
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                cwd=str(cwd),
                env=env,
                preexec_fn=_child_setup,
                close_fds=True,
            )
        except BaseException:
            os.close(master_fd)
            raise
        finally:
            os.close(slave_fd)
        os.set_blocking(self.master_fd, False)

    def _winsize(self, cols: int, rows: int) -> None:
        cols = max(1, min(int(cols or DEFAULT_COLS), MAX_COLS))
        rows = max(1, min(int(rows or DEFAULT_ROWS), MAX_ROWS))
        try:
            fcntl.ioctl(self.master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        except OSError:
            pass

    def resize(self, cols: int, rows: int) -> None:
        self._winsize(cols, rows)

    def write(self, data: bytes) -> bool:
        """Queue input and try to flush it; returns False if bytes are still pending."""
        if data:
            self._pending_input.extend(data)
        return self.flush()

    def flush(self) -> bool:
        while self._pending_input:
            try:
                written = os.write(self.master_fd, self._pending_input)
            except BlockingIOError:
                return False
            except OSError:
                self._pending_input.clear()
                return True
            del self._pending_input[:written]
        return True

    def read(self) -> bytes | None:
        """Return available output, b"" if none, or None once the PTY is gone."""
        try:
            return os.read(self.master_fd, READ_CHUNK)
        except BlockingIOError:
            return b""
        except OSError:
            return None

    def exit_code(self) -> int | None:
        return self.process.poll()

    def close(self) -> None:
        try:
            os.killpg(self.process.pid, signal.SIGHUP)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            self.process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(self.process.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
            try:
                self.process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
        try:
            os.close(self.master_fd)
        except OSError:
            pass


def _resolve_cwd(raw: str | None, data_dir: Path, repo_root: Path) -> Path:
    """Resolve the requested working directory, defaulting to the data dir."""
    if raw:
        candidate = Path(raw).expanduser()
        if not candidate.is_absolute():
            candidate = data_dir / candidate
        candidate = candidate.resolve()
        if candidate.is_dir():
            return candidate
    if data_dir.is_dir():
        return data_dir
    return repo_root


def create_terminal_router(
    get_data_dir: Callable[[], Path],
    get_repo_root: Callable[[], Path] | None = None,
) -> APIRouter:
    router = APIRouter(tags=["terminal"])

    @router.websocket("/api/terminal/ws")
    async def terminal_ws(
        websocket: WebSocket,
        cwd: str | None = None,
        cols: int = DEFAULT_COLS,
        rows: int = DEFAULT_ROWS,
    ) -> None:
        await websocket.accept()
        data_dir = get_data_dir()
        repo_root = get_repo_root() if get_repo_root else data_dir
        session = PtySession(_resolve_cwd(cwd, data_dir, repo_root), cols, rows)

        loop = asyncio.get_running_loop()
        chunks: asyncio.Queue[bytes | None] = asyncio.Queue()
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        send_lock = asyncio.Lock()

        async def send_json(payload: dict) -> None:
            async with send_lock:
                await websocket.send_json(payload)

        def on_readable() -> None:
            data = session.read()
            chunks.put_nowait(data)
            if data is None:
                loop.remove_reader(session.master_fd)

        def on_writable() -> None:
            if session.flush():
                loop.remove_writer(session.master_fd)

        def write_input(data: bytes) -> None:
            if not data:
                return
            if not session.write(data):
                loop.add_writer(session.master_fd, on_writable)

        loop.add_reader(session.master_fd, on_readable)

        async def pump_output() -> None:
            try:
                while True:
                    data = await chunks.get()
                    if data is None:
                        tail = decoder.decode(b"", final=True)
                        if tail:
                            await send_json({"type": "output", "data": tail})
                        await send_json({"type": "exit", "code": session.exit_code()})
                        await websocket.close()
                        break
                    if data:
                        text = decoder.decode(data)
                        if text:
                            await send_json({"type": "output", "data": text})
            except (WebSocketDisconnect, RuntimeError, OSError):
                pass

        output_task = asyncio.create_task(pump_output())
        try:
            while True:
                message = await websocket.receive()
                if message.get("type") == "websocket.disconnect":
                    break
                raw = message.get("bytes")
                if raw is not None:
                    write_input(raw)
                    continue
                text = message.get("text")
                if not text:
                    continue
                try:
                    payload = json.loads(text)
                except ValueError:
                    write_input(text.encode("utf-8"))
                    continue
                kind = payload.get("type")
                if kind == "input":
                    write_input(str(payload.get("data", "")).encode("utf-8"))
                elif kind == "resize":
                    session.resize(int(payload.get("cols") or DEFAULT_COLS), int(payload.get("rows") or DEFAULT_ROWS))
                elif kind == "ping":
                    await send_json({"type": "pong"})
        except (WebSocketDisconnect, RuntimeError, OSError):
            pass
        finally:
            try:
                loop.remove_reader(session.master_fd)
            except (KeyError, ValueError, OSError):
                pass
            try:
                loop.remove_writer(session.master_fd)
            except (KeyError, ValueError, OSError):
                pass
            output_task.cancel()
            try:
                await output_task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass
            session.close()
            try:
                await websocket.close()
            except (RuntimeError, OSError):
                pass

    return router
