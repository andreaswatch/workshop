"""Full-duplex local voice bridge for Workshop Web OS.

Wires Silero VAD audio segments from the browser directly to:
  1. A warm Faster-Whisper (`small`, CPU int8) singleton for STT.
  2. The running `opencode serve` HTTP/SSE API (`127.0.0.1:4499`).
  3. Sentence-streaming Piper TTS (`de_DE-thorsten-medium.onnx`).
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import os
import re
import shutil
import threading
import wave
from pathlib import Path
from typing import Any, Callable

import httpx
from fastapi import APIRouter, WebSocket, WebSocketDisconnect

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OPENCODE_URL = "http://127.0.0.1:4499"
DEFAULT_LANGUAGE = "de"
DEFAULT_STT_MODEL = "small"
DEFAULT_STT_THREADS = 6
DEFAULT_PIPER_SAMPLE_RATE = 22050
DEFAULT_PIPER_MODEL_NAME = "de_DE-thorsten-medium.onnx"
CODE_BLOCK_NOTE = "Code-Änderung durchgeführt."

# Warm Faster-Whisper singleton guarded by a lock so concurrent sessions share one model.
_stt_lock = threading.Lock()
_stt_model: Any = None
_stt_error: str | None = None

_FENCED_CODE_RE = re.compile(r"```[\s\S]*?```", re.MULTILINE)
_INLINE_CODE_RE = re.compile(r"`([^`]+)`")
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_MD_IMAGE_RE = re.compile(r"!\[([^\]]*)\]\([^)]+\)")
_MD_HEADING_RE = re.compile(r"^\s{0,3}#{1,6}\s+", re.MULTILINE)
_MD_BULLET_RE = re.compile(r"^\s*[-*+]\s+", re.MULTILINE)
_MD_ORDERED_RE = re.compile(r"^\s*\d+\.\s+", re.MULTILINE)
_MD_BLOCKQUOTE_RE = re.compile(r"^\s*>\s?", re.MULTILINE)
_MD_EMPHASIS_RE = re.compile(r"(\*\*|__|\*|_|~~)")
_MD_HR_RE = re.compile(r"^\s*[-*_]{3,}\s*$", re.MULTILINE)
_MULTI_SPACE_RE = re.compile(r"[ \t]+")
_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+|\n+")


def opencode_base_url() -> str:
    return os.environ.get("OPENCODE_SERVE_URL", DEFAULT_OPENCODE_URL).rstrip("/")


def opencode_auth_header(data_dir: Path) -> str | None:
    """Build the Basic Auth header matching `scripts/agent_gateway.py`."""
    try:
        from scripts import agent_gateway  # type: ignore[import-not-found]

        password = agent_gateway.opencode_password(data_dir)
    except Exception:
        pw_file = data_dir / ".agent_runs" / ".password"
        if not pw_file.exists():
            return None
        pw_hash = pw_file.read_text(encoding="utf-8").strip()
        password = hashlib.sha256(("oc:" + pw_hash).encode("utf-8")).hexdigest()
    token = base64.b64encode(f"opencode:{password}".encode("utf-8")).decode("ascii")
    return f"Basic {token}"


def resolve_piper_bin() -> str | None:
    env = os.environ.get("PIPER_BIN")
    if env and Path(env).exists():
        return env
    for candidate in ("/usr/local/bin/piper", shutil.which("piper")):
        if candidate and Path(candidate).exists():
            return candidate
    return None


def resolve_piper_model() -> Path | None:
    env = os.environ.get("PIPER_MODEL")
    if env and Path(env).exists():
        return Path(env)
    model_dir = Path.home() / ".local" / "share" / "piper"
    if not model_dir.is_dir():
        return None
    preferred = model_dir / DEFAULT_PIPER_MODEL_NAME
    if preferred.exists():
        return preferred
    models = sorted(model_dir.glob("*.onnx"))
    return models[0] if models else None


def get_piper_sample_rate(model_path: Path | None) -> int:
    if not model_path:
        return DEFAULT_PIPER_SAMPLE_RATE
    meta = model_path.with_suffix(model_path.suffix + ".json")
    if meta.exists():
        try:
            data = json.loads(meta.read_text(encoding="utf-8"))
            rate = int(data.get("audio", {}).get("sample_rate", DEFAULT_PIPER_SAMPLE_RATE))
            if rate > 0:
                return rate
        except (OSError, ValueError, TypeError):
            pass
    return DEFAULT_PIPER_SAMPLE_RATE


def faster_whisper_available() -> bool:
    try:
        import faster_whisper  # noqa: F401

        return True
    except ImportError:
        return False


def get_stt_model() -> Any:
    """Lazily load and cache the Faster-Whisper CPU int8 model."""
    global _stt_model, _stt_error
    if _stt_model is not None:
        return _stt_model
    with _stt_lock:
        if _stt_model is not None:
            return _stt_model
        try:
            from faster_whisper import WhisperModel

            model_name = os.environ.get("WHISPER_MODEL_NAME", DEFAULT_STT_MODEL)
            threads = int(os.environ.get("WHISPER_CPU_THREADS", str(DEFAULT_STT_THREADS)))
            _stt_model = WhisperModel(
                model_name,
                device="cpu",
                compute_type="int8",
                cpu_threads=max(1, threads),
            )
            _stt_error = None
        except Exception as exc:
            _stt_error = str(exc)
            raise
        return _stt_model


def transcribe_wav_bytes(wav_bytes: bytes, language: str = DEFAULT_LANGUAGE) -> str:
    """Decode a 16 kHz mono WAV (or PCM16) payload and transcribe via Faster-Whisper."""
    import numpy as np

    model = get_stt_model()
    if wav_bytes[:4] == b"RIFF":
        with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
            raw = wf.readframes(wf.getnframes())
            sample_width = wf.getsampwidth()
            channels = wf.getnchannels()
    else:
        raw = wav_bytes
        sample_width = 2
        channels = 1

    if sample_width == 2:
        audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif sample_width == 4:
        audio = np.frombuffer(raw, dtype=np.float32)
    else:
        return ""

    if channels > 1:
        audio = audio.reshape(-1, channels).mean(axis=1)
    if audio.size == 0:
        return ""

    lang = (language or DEFAULT_LANGUAGE).strip().lower().split("-")[0] or DEFAULT_LANGUAGE
    segments, _ = model.transcribe(
        audio,
        language=lang,
        beam_size=1,
        vad_filter=False,
        condition_on_previous_text=False,
    )
    text = " ".join(seg.text.strip() for seg in segments if seg.text and seg.text.strip())
    return text.strip()


def strip_markdown_for_speech(text: str) -> str:
    """Strip Markdown syntax and replace fenced code blocks with a brief spoken note."""
    if not text:
        return ""

    def _replace_code(match: re.Match[str]) -> str:
        block = match.group(0)
        return f" {CODE_BLOCK_NOTE} " if len(block) >= 60 or "\n" in block else " "

    cleaned = _FENCED_CODE_RE.sub(_replace_code, text)
    cleaned = _MD_IMAGE_RE.sub(r"\1", cleaned)
    cleaned = _MD_LINK_RE.sub(r"\1", cleaned)
    cleaned = _INLINE_CODE_RE.sub(r"\1", cleaned)
    cleaned = _MD_HR_RE.sub(" ", cleaned)
    cleaned = _MD_HEADING_RE.sub("", cleaned)
    cleaned = _MD_BLOCKQUOTE_RE.sub("", cleaned)
    cleaned = _MD_BULLET_RE.sub("", cleaned)
    cleaned = _MD_ORDERED_RE.sub("", cleaned)
    cleaned = _MD_EMPHASIS_RE.sub("", cleaned)
    cleaned = _MULTI_SPACE_RE.sub(" ", cleaned)
    return cleaned.strip()


def extract_complete_sentences(buffer: str, *, flush: bool = False) -> tuple[list[str], str]:
    """Split a streaming text buffer into speakable complete sentences plus remainder.

    Fenced code blocks spanning multiple chunks are held until closed so partial code
    is never read aloud.
    """
    if not buffer:
        return [], ""

    if flush:
        cleaned = strip_markdown_for_speech(buffer)
        if not cleaned:
            return [], ""
        parts = [p.strip() for p in _SENTENCE_SPLIT_RE.split(cleaned) if p.strip()]
        return parts, ""

    # Wait for closing fence if a code block is currently open.
    if buffer.count("```") % 2 == 1:
        head, sep, tail = buffer.partition("```")
        if head.strip():
            sentences, rem = extract_complete_sentences(head, flush=False)
            return sentences, rem + sep + tail
        return [], buffer

    # Collapse any complete fenced code blocks before splitting on sentence boundaries.
    normalized = _FENCED_CODE_RE.sub(
        lambda m: f"\n{CODE_BLOCK_NOTE}\n" if len(m.group(0)) >= 60 or "\n" in m.group(0) else " ",
        buffer,
    )

    parts = _SENTENCE_SPLIT_RE.split(normalized)
    if len(parts) <= 1:
        return [], normalized

    ready: list[str] = []
    for part in parts[:-1]:
        spoken = strip_markdown_for_speech(part)
        if spoken:
            ready.append(spoken)
    return ready, parts[-1]


async def check_opencode_reachable(data_dir: Path, timeout: float = 1.5) -> bool:
    headers: dict[str, str] = {}
    auth = opencode_auth_header(data_dir)
    if auth:
        headers["Authorization"] = auth
    url = opencode_base_url()
    try:
        async with httpx.AsyncClient(timeout=timeout, headers=headers) as client:
            for path in ("/global/health", "/session"):
                resp = await client.get(f"{url}{path}")
                if resp.status_code < 500:
                    return True
    except httpx.HTTPError:
        return False
    return False


async def list_opencode_sessions(
    client: httpx.AsyncClient,
    directory: str | None = None,
    limit: int = 40,
) -> list[dict[str, Any]]:
    """List OpenCode sessions sorted most-recently-updated first."""
    target_dir = directory or str(REPO_ROOT)
    resp = await client.get("/session", params={"directory": target_dir})
    resp.raise_for_status()
    sessions = resp.json()
    if not isinstance(sessions, list):
        return []

    def _sort_key(item: dict[str, Any]) -> float:
        time_info = item.get("time") or {}
        return float(time_info.get("updated") or time_info.get("created") or 0)

    valid = [s for s in sessions if isinstance(s, dict) and s.get("id")]
    same_dir = [s for s in valid if s.get("directory") == target_dir]
    pool = same_dir or valid
    pool.sort(key=_sort_key, reverse=True)
    return [
        {
            "id": str(s["id"]),
            "title": str(s.get("title") or "").strip() or str(s["id"])[:8],
            "directory": str(s.get("directory") or ""),
            "updated": _sort_key(s),
        }
        for s in pool[:limit]
    ]


async def create_opencode_session(
    client: httpx.AsyncClient,
    title: str = "Voice Chat",
    directory: str | None = None,
) -> str:
    """Create a new OpenCode session for the workshop directory."""
    target_dir = directory or str(REPO_ROOT)
    resp = await client.post("/session", params={"directory": target_dir}, json={"title": title})
    resp.raise_for_status()
    created = resp.json()
    return str(created["id"])


async def resolve_opencode_session(
    client: httpx.AsyncClient,
    requested_id: str | None = None,
    directory: str | None = None,
) -> str:
    """Attach to the requested session, the latest workshop session, or create a new one."""
    if requested_id:
        return requested_id
    sessions = await list_opencode_sessions(client, directory=directory, limit=1)
    if sessions:
        return sessions[0]["id"]
    return await create_opencode_session(client, directory=directory)


class PiperStreamController:
    """Manages active Piper subprocess synthesis so barge-in can kill it immediately."""

    def __init__(self, piper_bin: str | None, model_path: Path | None) -> None:
        self.piper_bin = piper_bin
        self.model_path = model_path
        self._proc: asyncio.subprocess.Process | None = None
        self._cancelled = False

    def reset(self) -> None:
        self._cancelled = False

    async def cancel(self) -> None:
        self._cancelled = True
        proc = self._proc
        if proc is not None and proc.returncode is None:
            try:
                proc.terminate()
                await asyncio.wait_for(proc.wait(), timeout=1.0)
            except (ProcessLookupError, asyncio.TimeoutError):
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
        self._proc = None

    async def synthesize_and_send(self, ws: WebSocket, sentence: str) -> None:
        if self._cancelled or not sentence or not self.piper_bin or not self.model_path:
            return
        await ws.send_json({"type": "assistant_sentence", "text": sentence})
        proc = await asyncio.create_subprocess_exec(
            self.piper_bin,
            "-m",
            str(self.model_path),
            "--output-raw",
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        self._proc = proc
        try:
            assert proc.stdin is not None and proc.stdout is not None
            proc.stdin.write((sentence + "\n").encode("utf-8"))
            await proc.stdin.drain()
            proc.stdin.close()
            while not self._cancelled:
                chunk = await proc.stdout.read(4096)
                if not chunk:
                    break
                await ws.send_bytes(chunk)
        finally:
            if proc.returncode is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
            await proc.wait()
            if self._proc is proc:
                self._proc = None


async def _abort_opencode_session(client: httpx.AsyncClient, session_id: str) -> None:
    try:
        await client.post(
            f"/session/{session_id}/abort",
            params={"directory": str(REPO_ROOT)},
            timeout=5.0,
        )
    except httpx.HTTPError:
        pass


async def _stream_opencode_turn(
    client: httpx.AsyncClient,
    session_id: str,
    prompt: str,
    on_sentence: Callable[[str], Any],
    cancel_event: asyncio.Event,
) -> None:
    """Send a prompt to `opencode serve` and stream assistant sentences from `/event`."""
    params = {"directory": str(REPO_ROOT)}
    seen_assistant_ids: set[str] = set()
    part_lengths: dict[str, int] = {}
    text_buffer = ""

    async with client.stream("GET", "/event", params=params, timeout=None) as sse:
        sse.raise_for_status()
        await client.post(
            f"/session/{session_id}/prompt_async",
            params=params,
            json={"parts": [{"type": "text", "text": prompt}]},
            timeout=15.0,
        )

        event_lines: list[str] = []
        async for raw_line in sse.aiter_lines():
            if cancel_event.is_set():
                return
            if raw_line.startswith("data:"):
                event_lines.append(raw_line[5:].lstrip())
                continue
            if raw_line != "" or not event_lines:
                continue

            payload_str = "\n".join(event_lines)
            event_lines.clear()
            try:
                event = json.loads(payload_str)
            except json.JSONDecodeError:
                continue

            ev_type = event.get("type", "")
            props = event.get("properties") or {}
            ev_session = props.get("sessionID") or (props.get("part") or {}).get("sessionID") or (props.get("info") or {}).get("sessionID")
            if ev_session and ev_session != session_id:
                continue

            if ev_type == "message.updated":
                info = props.get("info") or {}
                if info.get("role") == "assistant" and info.get("id"):
                    seen_assistant_ids.add(str(info["id"]))
                continue

            if ev_type == "message.part.updated":
                part = props.get("part") or {}
                if part.get("type") != "text":
                    continue
                msg_id = str(part.get("messageID") or "")
                if msg_id and seen_assistant_ids and msg_id not in seen_assistant_ids:
                    continue
                part_id = str(part.get("id") or msg_id or "default")
                delta = props.get("delta")
                if isinstance(delta, str) and delta:
                    text_buffer += delta
                    part_lengths[part_id] = part_lengths.get(part_id, 0) + len(delta)
                else:
                    full_text = part.get("text")
                    if isinstance(full_text, str):
                        prev_len = part_lengths.get(part_id, 0)
                        if len(full_text) > prev_len:
                            text_buffer += full_text[prev_len:]
                            part_lengths[part_id] = len(full_text)

                sentences, text_buffer = extract_complete_sentences(text_buffer, flush=False)
                for sentence in sentences:
                    if cancel_event.is_set():
                        return
                    await on_sentence(sentence)
                continue

            if ev_type == "message.part.delta":
                if props.get("field") != "text":
                    continue
                msg_id = str(props.get("messageID") or "")
                if msg_id and seen_assistant_ids and msg_id not in seen_assistant_ids:
                    continue
                delta = props.get("delta")
                if isinstance(delta, str) and delta:
                    part_id = str(props.get("partID") or msg_id or "default")
                    text_buffer += delta
                    part_lengths[part_id] = part_lengths.get(part_id, 0) + len(delta)
                    sentences, text_buffer = extract_complete_sentences(text_buffer, flush=False)
                    for sentence in sentences:
                        if cancel_event.is_set():
                            return
                        await on_sentence(sentence)
                continue

            if ev_type == "session.idle" or (
                ev_type == "session.status" and (props.get("status") or {}).get("type") == "idle"
            ):
                tail_sentences, _ = extract_complete_sentences(text_buffer, flush=True)
                for sentence in tail_sentences:
                    if cancel_event.is_set():
                        return
                    await on_sentence(sentence)
                return


def create_voice_router(get_data_dir: Callable[[], Path]) -> APIRouter:
    router = APIRouter(tags=["voice"])

    @router.get("/api/voice/status")
    async def voice_status() -> dict[str, Any]:
        piper_bin = resolve_piper_bin()
        piper_model = resolve_piper_model()
        fw_installed = faster_whisper_available()
        oc_reachable = await check_opencode_reachable(get_data_dir())
        return {
            "ready": bool(fw_installed and piper_bin and piper_model and oc_reachable),
            "faster_whisper": {
                "installed": fw_installed,
                "loaded": _stt_model is not None,
                "model": os.environ.get("WHISPER_MODEL_NAME", DEFAULT_STT_MODEL),
                "error": _stt_error,
            },
            "piper": {
                "available": bool(piper_bin and piper_model),
                "binary": piper_bin or "",
                "model": str(piper_model) if piper_model else "",
                "sample_rate": get_piper_sample_rate(piper_model),
            },
            "opencode": {
                "reachable": oc_reachable,
                "url": opencode_base_url(),
            },
        }

    @router.get("/api/voice/sessions")
    async def voice_sessions() -> dict[str, Any]:
        headers: dict[str, str] = {}
        auth = opencode_auth_header(get_data_dir())
        if auth:
            headers["Authorization"] = auth
        try:
            async with httpx.AsyncClient(base_url=opencode_base_url(), headers=headers, timeout=5.0) as client:
                sessions = await list_opencode_sessions(client)
            return {"sessions": sessions}
        except httpx.HTTPError as exc:
            return {"sessions": [], "error": str(exc)}

    @router.post("/api/voice/sessions")
    async def voice_create_session() -> dict[str, Any]:
        headers: dict[str, str] = {}
        auth = opencode_auth_header(get_data_dir())
        if auth:
            headers["Authorization"] = auth
        async with httpx.AsyncClient(base_url=opencode_base_url(), headers=headers, timeout=10.0) as client:
            session_id = await create_opencode_session(client)
        return {"id": session_id}

    @router.websocket("/api/voice/ws")
    async def voice_ws(ws: WebSocket) -> None:
        await ws.accept()
        data_dir = get_data_dir()
        piper_bin = resolve_piper_bin()
        piper_model = resolve_piper_model()
        sample_rate = get_piper_sample_rate(piper_model)
        piper = PiperStreamController(piper_bin, piper_model)

        language = DEFAULT_LANGUAGE
        # None = auto-follow most recently updated session on every turn.
        selected_session_id: str | None = None
        active_session_id: str | None = None
        active_turn: asyncio.Task[None] | None = None
        cancel_event = asyncio.Event()

        headers: dict[str, str] = {}
        auth = opencode_auth_header(data_dir)
        if auth:
            headers["Authorization"] = auth

        async def cancel_active_turn(client: httpx.AsyncClient, *, notify_abort: bool) -> None:
            nonlocal active_turn
            cancel_event.set()
            await piper.cancel()
            if active_turn is not None and not active_turn.done():
                active_turn.cancel()
                try:
                    await active_turn
                except (asyncio.CancelledError, Exception):
                    pass
            active_turn = None
            if notify_abort and active_session_id:
                await _abort_opencode_session(client, active_session_id)

        async with httpx.AsyncClient(base_url=opencode_base_url(), headers=headers) as client:
            try:
                active_session_id = await resolve_opencode_session(client)
            except httpx.HTTPError:
                active_session_id = None

            await ws.send_json(
                {
                    "type": "ready",
                    "session_id": active_session_id,
                    "selected_session_id": selected_session_id or "",
                    "language": language,
                    "sample_rate": sample_rate,
                    "stt_loaded": _stt_model is not None,
                    "piper_ready": bool(piper_bin and piper_model),
                }
            )

            async def handle_audio_turn(audio_bytes: bytes) -> None:
                nonlocal active_session_id
                try:
                    await ws.send_json({"type": "state", "state": "thinking"})
                    transcript = await asyncio.to_thread(transcribe_wav_bytes, audio_bytes, language)
                    if cancel_event.is_set() or not transcript:
                        await ws.send_json({"type": "state", "state": "listening"})
                        return

                    await ws.send_json({"type": "transcript", "text": transcript})
                    active_session_id = await resolve_opencode_session(client, requested_id=selected_session_id)
                    await ws.send_json({"type": "session", "session_id": active_session_id})

                    piper.reset()
                    speaking_sent = False

                    async def on_sentence(sentence: str) -> None:
                        nonlocal speaking_sent
                        if cancel_event.is_set():
                            return
                        if not speaking_sent:
                            speaking_sent = True
                            await ws.send_json({"type": "state", "state": "speaking"})
                        await piper.synthesize_and_send(ws, sentence)

                    await _stream_opencode_turn(client, active_session_id, transcript, on_sentence, cancel_event)
                    if not cancel_event.is_set():
                        await ws.send_json({"type": "turn_done"})
                        await ws.send_json({"type": "state", "state": "listening"})
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    await ws.send_json({"type": "error", "message": str(exc)})
                    await ws.send_json({"type": "state", "state": "listening"})

            try:
                while True:
                    msg = await ws.receive()
                    if msg["type"] == "websocket.disconnect":
                        break

                    if msg.get("text") is not None:
                        try:
                            data = json.loads(msg["text"])
                        except json.JSONDecodeError:
                            continue
                        msg_type = data.get("type")
                        if msg_type == "ping":
                            await ws.send_json({"type": "pong"})
                        elif msg_type == "config":
                            if isinstance(data.get("language"), str) and data["language"].strip():
                                language = data["language"].strip()
                            if "session_id" in data:
                                raw_sid = str(data.get("session_id") or "").strip()
                                if raw_sid == "new":
                                    try:
                                        new_id = await create_opencode_session(client)
                                        selected_session_id = new_id
                                        active_session_id = new_id
                                        await ws.send_json({"type": "session", "session_id": new_id, "created": True})
                                    except httpx.HTTPError as exc:
                                        await ws.send_json({"type": "error", "message": str(exc)})
                                elif raw_sid:
                                    selected_session_id = raw_sid
                                    active_session_id = raw_sid
                                    await ws.send_json({"type": "session", "session_id": raw_sid})
                                else:
                                    selected_session_id = None
                                    await ws.send_json({"type": "session", "session_id": active_session_id, "auto": True})
                        elif msg_type == "barge_in":
                            await cancel_active_turn(client, notify_abort=True)
                            await ws.send_json({"type": "state", "state": "listening"})
                        continue

                    audio_bytes = msg.get("bytes")
                    if audio_bytes:
                        await cancel_active_turn(client, notify_abort=True)
                        cancel_event = asyncio.Event()
                        active_turn = asyncio.create_task(handle_audio_turn(audio_bytes))
            except WebSocketDisconnect:
                pass
            finally:
                await cancel_active_turn(client, notify_abort=False)

    return router
