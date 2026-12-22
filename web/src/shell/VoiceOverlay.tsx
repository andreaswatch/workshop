import React, { useCallback, useEffect, useRef, useState } from "react";
import { Mic, MicOff, Pause, Play, RefreshCw, X } from "lucide-react";
import { MicVAD } from "@ricky0123/vad-web";

type VoiceState = "connecting" | "listening" | "thinking" | "speaking" | "paused" | "error";

interface VoiceSessionItem {
  id: string;
  title: string;
  directory: string;
  updated: number;
}

interface VoiceOverlayProps {
  open: boolean;
  onClose: () => void;
}

const VAD_ASSET_BASE = "/api/ui/vad/";
const VAD_SAMPLE_RATE = 16000;
const DEFAULT_TTS_SAMPLE_RATE = 22050;

function encodeWav16k(samples: Float32Array): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, VAD_SAMPLE_RATE, true);
  view.setUint32(28, VAD_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

function wsUrl(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/api/voice/ws`;
}

const STATE_LABEL: Record<VoiceState, string> = {
  connecting: "Connecting…",
  listening: "Listening",
  thinking: "Thinking…",
  speaking: "Speaking",
  paused: "Paused",
  error: "Error",
};

export const VoiceOverlay: React.FC<VoiceOverlayProps> = ({ open, onClose }) => {
  const [state, setState] = useState<VoiceState>("connecting");
  const [paused, setPaused] = useState(false);
  const [transcript, setTranscript] = useState("");
  const [assistantLine, setAssistantLine] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [sessions, setSessions] = useState<VoiceSessionItem[]>([]);
  const [selectedSession, setSelectedSession] = useState<string>("");
  const [activeSessionId, setActiveSessionId] = useState<string>("");

  const wsRef = useRef<WebSocket | null>(null);
  const vadRef = useRef<MicVAD | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sampleRateRef = useRef(DEFAULT_TTS_SAMPLE_RATE);
  const nextPlayTimeRef = useRef(0);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const pausedRef = useRef(false);

  const loadSessions = useCallback(async () => {
    try {
      const resp = await fetch("/api/voice/sessions");
      if (!resp.ok) return;
      const data = (await resp.json()) as { sessions?: VoiceSessionItem[] };
      if (Array.isArray(data.sessions)) setSessions(data.sessions);
    } catch {
      // Ignore transient network errors while loading sessions.
    }
  }, []);

  const clearPlayback = useCallback(() => {
    for (const source of sourcesRef.current) {
      try {
        source.stop();
      } catch {
        // Already stopped
      }
    }
    sourcesRef.current.clear();
    const ctx = audioCtxRef.current;
    nextPlayTimeRef.current = ctx ? ctx.currentTime : 0;
  }, []);

  const enqueuePcmChunk = useCallback((raw: ArrayBuffer) => {
    const ctx = audioCtxRef.current;
    if (!ctx || raw.byteLength < 2) return;
    if (ctx.state === "suspended") void ctx.resume();

    const int16 = new Int16Array(raw, 0, Math.floor(raw.byteLength / 2));
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 0x8000;

    const buffer = ctx.createBuffer(1, float32.length, sampleRateRef.current);
    buffer.copyToChannel(float32, 0);

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);

    const startAt = Math.max(ctx.currentTime + 0.02, nextPlayTimeRef.current);
    nextPlayTimeRef.current = startAt + buffer.duration;
    sourcesRef.current.add(source);
    source.onended = () => {
      sourcesRef.current.delete(source);
    };
    source.start(startAt);
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setState("connecting");
    setError(null);
    setPaused(false);
    pausedRef.current = false;
    void loadSessions();

    const ctx = new AudioContext();
    audioCtxRef.current = ctx;
    nextPlayTimeRef.current = ctx.currentTime;

    const ws = new WebSocket(wsUrl());
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    ws.onmessage = (event) => {
      if (cancelled) return;
      if (event.data instanceof ArrayBuffer) {
        enqueuePcmChunk(event.data);
        return;
      }
      try {
        const msg = JSON.parse(String(event.data)) as Record<string, any>;
        if (msg.type === "ready") {
          if (typeof msg.sample_rate === "number" && msg.sample_rate > 0) {
            sampleRateRef.current = msg.sample_rate;
          }
          if (typeof msg.session_id === "string") setActiveSessionId(msg.session_id);
          setState(pausedRef.current ? "paused" : "listening");
        } else if (msg.type === "session") {
          if (typeof msg.session_id === "string") setActiveSessionId(msg.session_id);
          if (msg.created && typeof msg.session_id === "string") {
            setSelectedSession(msg.session_id);
            void loadSessions();
          }
        } else if (msg.type === "state" && !pausedRef.current) {
          if (msg.state === "listening" || msg.state === "thinking" || msg.state === "speaking") {
            setState(msg.state);
          }
        } else if (msg.type === "transcript" && typeof msg.text === "string") {
          setTranscript(msg.text);
        } else if (msg.type === "assistant_sentence" && typeof msg.text === "string") {
          setAssistantLine(msg.text);
        } else if (msg.type === "error" && typeof msg.message === "string") {
          setError(msg.message);
          setState("error");
        }
      } catch {
        // Ignore malformed messages
      }
    };

    ws.onerror = () => {
      if (!cancelled) {
        setError("Voice WebSocket connection failed");
        setState("error");
      }
    };

    ws.onclose = () => {
      if (!cancelled) setState("paused");
    };

    void (async () => {
      try {
        const vad = await MicVAD.new({
          baseAssetPath: VAD_ASSET_BASE,
          onnxWASMBasePath: VAD_ASSET_BASE,
          model: "v5",
          ortConfig: (ort) => {
            ort.env.wasm.numThreads = 1;
            ort.env.wasm.wasmPaths = VAD_ASSET_BASE;
          },
          getStream: () =>
            navigator.mediaDevices.getUserMedia({
              audio: {
                echoCancellation: true,
                noiseSuppression: true,
                autoGainControl: true,
              },
            }),
          onSpeechStart: () => {
            if (cancelled || pausedRef.current) return;
            if (sourcesRef.current.size > 0) {
              clearPlayback();
              if (wsRef.current?.readyState === WebSocket.OPEN) {
                wsRef.current.send(JSON.stringify({ type: "barge_in" }));
              }
            }
          },
          onSpeechEnd: (audio: Float32Array) => {
            if (cancelled || pausedRef.current) return;
            if (wsRef.current?.readyState === WebSocket.OPEN && audio.length > 0) {
              wsRef.current.send(encodeWav16k(audio));
            }
          },
        });
        if (cancelled) {
          await vad.destroy();
          return;
        }
        vadRef.current = vad;
        await vad.start();
        if (!cancelled && !pausedRef.current) setState("listening");
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setState("error");
        }
      }
    })();

    return () => {
      cancelled = true;
      clearPlayback();
      const vad = vadRef.current;
      vadRef.current = null;
      if (vad) void vad.destroy();
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      if (audioCtxRef.current) {
        void audioCtxRef.current.close();
        audioCtxRef.current = null;
      }
    };
  }, [open, clearPlayback, enqueuePcmChunk, loadSessions]);

  const handleSessionChange = useCallback((event: React.ChangeEvent<HTMLSelectElement>) => {
    const value = event.target.value;
    if (value !== "new") setSelectedSession(value);
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "config", session_id: value }));
    }
  }, []);

  const togglePause = useCallback(() => {
    const next = !pausedRef.current;
    pausedRef.current = next;
    setPaused(next);
    if (next) {
      clearPlayback();
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: "barge_in" }));
      }
      void vadRef.current?.pause();
      setState("paused");
    } else {
      void vadRef.current?.start();
      setState("listening");
    }
  }, [clearPlayback]);

  if (!open) return null;

  const activeTitle = sessions.find((s) => s.id === activeSessionId)?.title;

  return (
    <div className={`ws-voice-overlay state-${state}`} role="dialog" aria-label="Voice Chat">
      <div className="ws-voice-overlay-head">
        <div className="ws-voice-overlay-status">
          <span className={`ws-voice-dot state-${state}`} />
          {paused ? <MicOff size={14} /> : <Mic size={14} />}
          <span>{STATE_LABEL[state]}</span>
        </div>
        <div className="ws-voice-overlay-actions">
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            title={paused ? "Resume listening" : "Pause listening"}
            onClick={togglePause}
          >
            {paused ? <Play size={13} /> : <Pause size={13} />}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            title="Close Voice Chat"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="ws-voice-session-row">
        <select
          className="ws-voice-session-select"
          value={selectedSession}
          onChange={handleSessionChange}
          aria-label="Target OpenCode session"
          title={activeSessionId ? `Active session: ${activeSessionId}` : "Target OpenCode session"}
        >
          <option value="">
            {activeTitle ? `Auto: ${activeTitle}` : "Auto (latest updated)"}
          </option>
          {sessions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
          <option value="new">+ New session</option>
        </select>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          title="Refresh sessions"
          onClick={() => void loadSessions()}
        >
          <RefreshCw size={12} />
        </button>
      </div>

      {error && <div className="ws-voice-overlay-error">{error}</div>}
      {transcript && (
        <div className="ws-voice-overlay-line user">
          <strong>You:</strong> {transcript}
        </div>
      )}
      {assistantLine && (
        <div className="ws-voice-overlay-line assistant">
          <strong>OpenCode:</strong> {assistantLine}
        </div>
      )}
    </div>
  );
};
