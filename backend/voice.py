"""Voice I/O bridge: serves the voice web page and runs one-shot OpenCode agent turns.

The browser handles microphone capture (Web Speech API) and speech output
(speechSynthesis) on the client. This module only forwards the recognized text to
the local OpenCode CLI and returns the agent's reply as text, so voice I/O keeps
working on any device while the agent itself runs through the configured provider.
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import tempfile
from pathlib import Path

from fastapi import APIRouter, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel

REPO_ROOT = Path(__file__).resolve().parent.parent
VOICE_PAGE_PATH = REPO_ROOT / "scripts" / "voice_ui.html"


class VoiceAskBody(BaseModel):
    text: str
    session_id: str | None = None
    continue_last: bool = False
    model: str | None = None
    auto: bool = False
    timeout: int = 180


def resolve_opencode_bin() -> str | None:
    found = shutil.which("opencode")
    if found:
        return found
    local = Path.home() / ".opencode" / "bin" / "opencode"
    return str(local) if local.exists() else None


def resolve_whisper_cli() -> str | None:
    env = os.environ.get("WHISPER_CLI")
    if env and Path(env).exists():
        return env
    for candidate in ("/opt/whisper-cpp/whisper-cli", shutil.which("whisper-cli"), shutil.which("whisper")):
        if candidate and Path(candidate).exists():
            return candidate
    return None


def resolve_whisper_model() -> Path | None:
    env = os.environ.get("WHISPER_MODEL")
    if env and Path(env).exists():
        return Path(env)
    model_dir = Path.home() / ".local/share/whisper-cpp"
    if not model_dir.is_dir():
        return None
    preferred = model_dir / "ggml-small-q5_1.bin"
    if preferred.exists():
        return preferred
    models = sorted(model_dir.glob("ggml-*.bin"))
    return models[0] if models else None


def resolve_ffmpeg() -> str | None:
    return shutil.which("ffmpeg")


def parse_json_events(raw: str) -> tuple[str, str | None]:
    """Extract concatenated text parts and the session id from `opencode run --format json`."""
    texts: list[str] = []
    session_id: str | None = None
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if session_id is None and isinstance(event.get("sessionID"), str):
            session_id = event["sessionID"]
        part = event.get("part") or {}
        if part.get("type") == "text" and isinstance(part.get("text"), str):
            texts.append(part["text"])
    return "".join(texts).strip(), session_id


def create_voice_router(get_data_dir) -> APIRouter:
    router = APIRouter(tags=["voice"])

    @router.get("/voice")
    @router.get("/api/voice/ui", include_in_schema=False)
    def voice_page():
        if not VOICE_PAGE_PATH.exists():
            raise HTTPException(status_code=404, detail="Voice UI not found")
        return FileResponse(
            path=VOICE_PAGE_PATH,
            media_type="text/html; charset=utf-8",
            headers={"Cache-Control": "no-store"},
        )

    @router.get("/api/voice/status")
    def voice_status() -> dict:
        binary = resolve_opencode_bin()
        model = resolve_whisper_model()
        whisper = resolve_whisper_cli()
        return {
            "available": bool(binary),
            "binary": binary or "",
            "transcription": bool(model and whisper and resolve_ffmpeg()),
            "transcription_model": str(model) if model else "",
        }

    @router.post("/api/voice/ask")
    async def voice_ask(body: VoiceAskBody) -> dict:
        text = body.text.strip()
        if not text:
            raise HTTPException(status_code=422, detail="text must not be empty")
        binary = resolve_opencode_bin()
        if not binary:
            raise HTTPException(status_code=503, detail="opencode binary not found")

        timeout = max(10, min(int(body.timeout), 600))
        cmd = [binary, "run", "--format", "json", "--dir", str(REPO_ROOT)]
        if body.session_id:
            cmd += ["--session", body.session_id]
        elif body.continue_last:
            cmd += ["--continue"]
        if body.model:
            cmd += ["--model", body.model]
        if body.auto:
            cmd += ["--auto"]
        cmd.append(text)

        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.communicate()
            raise HTTPException(status_code=504, detail=f"Agent did not answer within {timeout}s")

        stdout = stdout_b.decode("utf-8", errors="replace")
        stderr = stderr_b.decode("utf-8", errors="replace").strip()
        reply, session_id = parse_json_events(stdout)

        if proc.returncode != 0 or not reply:
            detail = stderr or stdout.strip() or f"opencode exited with code {proc.returncode}"
            raise HTTPException(status_code=502, detail=f"Agent run failed: {detail[-2000:]}")

        return {"ok": True, "reply": reply, "session_id": session_id}

    @router.post("/api/voice/transcribe")
    async def voice_transcribe(file: UploadFile = File(...), language: str = Form("")) -> dict:
        whisper = resolve_whisper_cli()
        model = resolve_whisper_model()
        ffmpeg = resolve_ffmpeg()
        if not (whisper and model and ffmpeg):
            raise HTTPException(
                status_code=503,
                detail="Local transcription is not configured (whisper-cli, model or ffmpeg missing)",
            )
        raw = await file.read()
        if not raw:
            raise HTTPException(status_code=422, detail="Empty audio upload")
        if len(raw) > 25 * 1024 * 1024:
            raise HTTPException(status_code=413, detail="Audio upload too large (max 25 MiB)")

        with tempfile.TemporaryDirectory(prefix="workshop-voice-") as tmp:
            source = Path(tmp) / "input"
            wav = Path(tmp) / "audio.wav"
            source.write_bytes(raw)
            conv = await asyncio.create_subprocess_exec(
                ffmpeg, "-y", "-loglevel", "error", "-i", str(source), "-ar", "16000", "-ac", "1", str(wav),
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
            _, conv_err = await conv.communicate()
            if conv.returncode != 0 or not wav.exists():
                detail = conv_err.decode("utf-8", errors="replace").strip()[-500:]
                raise HTTPException(status_code=422, detail=f"Could not decode audio: {detail}")

            threads = str(min(8, os.cpu_count() or 4))
            cmd = [whisper, "-m", str(model), "-f", str(wav), "-nt", "-np", "-t", threads]
            lang = (language or "").strip().lower().split("-")[0]
            cmd += ["-l", lang] if lang else ["-l", "auto"]
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            try:
                out_b, _ = await asyncio.wait_for(proc.communicate(), timeout=120)
            except asyncio.TimeoutError:
                proc.kill()
                await proc.communicate()
                raise HTTPException(status_code=504, detail="Transcription timed out")
            if proc.returncode != 0:
                raise HTTPException(status_code=502, detail=f"whisper-cli exited with code {proc.returncode}")

            text = " ".join(
                line.strip() for line in out_b.decode("utf-8", errors="replace").splitlines() if line.strip()
            )
            text = text.replace("[BLANK_AUDIO]", "").strip()
            return {"ok": True, "text": text}

    return router
