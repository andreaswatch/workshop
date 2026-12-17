import React, { useEffect, useRef, useState } from "react";
import { Headphones, Mic, Send, Volume2, VolumeX } from "lucide-react";

interface VoiceBarProps {
  iframeRef: React.RefObject<HTMLIFrameElement | null>;
}

interface SpeechResultAlternative {
  transcript: string;
}

interface SpeechResult {
  isFinal: boolean;
  [index: number]: SpeechResultAlternative;
}

interface SpeechResultEvent {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechResult;
  };
}

interface SpeechErrorEvent {
  error: string;
}

interface RecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start: () => void;
  stop: () => void;
  onresult: ((event: SpeechResultEvent) => void) | null;
  onerror: ((event: SpeechErrorEvent) => void) | null;
  onend: (() => void) | null;
}

type RecognitionCtor = new () => RecognitionLike;

function recognitionCtor(): RecognitionCtor | null {
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function sameOriginDocument(frame: HTMLIFrameElement | null): Document | null {
  if (!frame) return null;
  try {
    return frame.contentDocument ?? null;
  } catch {
    return null;
  }
}

function findComposer(doc: Document): HTMLElement | null {
  const nodes = Array.from(
    doc.querySelectorAll<HTMLElement>('textarea, [contenteditable="true"], [contenteditable=""]'),
  );
  const visible = nodes.filter(
    (el) =>
      el.getClientRects().length > 0 &&
      el.getAttribute("aria-hidden") !== "true" &&
      !(el as HTMLTextAreaElement).disabled,
  );
  return visible.length ? visible[visible.length - 1] : null;
}

function writeComposer(doc: Document, el: HTMLElement, value: string): void {
  el.focus();
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
    if (setter) setter.call(el, value);
    else (el as HTMLTextAreaElement).value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  const selection = doc.getSelection();
  const range = doc.createRange();
  range.selectNodeContents(el);
  selection?.removeAllRanges();
  selection?.addRange(range);
  doc.execCommand("insertText", false, value);
  el.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
}

function pressEnter(el: HTMLElement): void {
  const init = { key: "Enter", code: "Enter", bubbles: true, cancelable: true } as KeyboardEventInit;
  Object.assign(init, { keyCode: 13, which: 13 });
  el.dispatchEvent(new KeyboardEvent("keydown", init));
  el.dispatchEvent(new KeyboardEvent("keyup", init));
}

function isIgnoredElement(el: Element | null): boolean {
  if (!el) return true;
  if (["SCRIPT", "STYLE", "NOSCRIPT"].includes(el.tagName)) return true;
  return Boolean(el.closest('textarea, input, [contenteditable="true"], [contenteditable=""], [aria-hidden="true"]'));
}

function bestRecorderMime(): string {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  for (const type of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(type)) return type;
  }
  return "";
}

const LANG_OPTIONS = ["de-DE", "en-US", "fr-FR", "es-ES", "it-IT", "nl-NL", "pl-PL", "pt-BR"];

function normalizeLang(value: string): string {
  const base = (value || "").slice(0, 2).toLowerCase();
  return LANG_OPTIONS.find((option) => option.toLowerCase().startsWith(base)) ?? "auto";
}

const WAKE_RE = /(hey|hi|ok|okay|hallo|hello)[\s,]+(workshop|agent|opencode|subq|assistant)/i;
const STOP_RE = /^(stop|stopp|cancel|abbrechen|never ?mind|das war'?s|that'?s all)[.!\s]*$/i;

const HANDS_FREE_LABEL: Record<"off" | "waiting" | "listening" | "thinking" | "speaking", string> = {
  off: "",
  waiting: 'say "Hey Workshop"',
  listening: "listening…",
  thinking: "thinking…",
  speaking: "speaking…",
};

interface VadSession {
  stream: MediaStream;
  ctx: AudioContext;
  analyser: AnalyserNode;
}

function captureUtterance(session: VadSession, shouldContinue: () => boolean): Promise<Blob | null> {
  return new Promise((resolve) => {
    const { analyser, stream } = session;
    const samples = new Float32Array(analyser.fftSize);
    const mimeType = bestRecorderMime();
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    const chunks: Blob[] = [];
    let recording = false;
    let speechMs = 0;
    let silenceMs = 0;
    let noiseFloor = 0.008;
    let recordStartedAt = 0;
    let raf = 0;
    let last = performance.now();

    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };
    recorder.onstop = () => {
      cancelAnimationFrame(raf);
      const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
      resolve(blob.size > 1200 ? blob : null);
    };

    const tick = () => {
      if (!shouldContinue()) {
        if (recording) recorder.stop();
        else {
          cancelAnimationFrame(raf);
          resolve(null);
        }
        return;
      }
      const now = performance.now();
      const delta = Math.min(now - last, 100);
      last = now;
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
      const rms = Math.sqrt(sum / samples.length);
      const speaking = rms > Math.max(0.012, noiseFloor * 3);
      if (!speaking) noiseFloor = noiseFloor * 0.95 + rms * 0.05;
      if (speaking) {
        speechMs += delta;
        silenceMs = 0;
      } else {
        silenceMs += delta;
        speechMs = Math.max(0, speechMs - delta);
      }
      if (!recording && speechMs > 180) {
        recording = true;
        recordStartedAt = now;
        recorder.start();
      }
      if (recording) {
        if (speaking) silenceMs = 0;
        if (silenceMs > 900 || now - recordStartedAt > 30000) {
          recorder.stop();
          return;
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
  });
}

export const VoiceBar: React.FC<VoiceBarProps> = ({ iframeRef }) => {
  const [listening, setListening] = useState(false);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [text, setText] = useState("");
  const [speakReplies, setSpeakReplies] = useState(false);
  const [status, setStatus] = useState("");
  const [transcriptionAvailable, setTranscriptionAvailable] = useState(false);
  const [handsFree, setHandsFree] = useState(false);
  const [handsFreeState, setHandsFreeState] = useState<"off" | "waiting" | "listening" | "thinking" | "speaking">("off");
  const [language, setLanguage] = useState<string>(() => {
    try {
      return normalizeLang(localStorage.getItem("ws_voice_lang") || navigator.language || "de-DE");
    } catch {
      return normalizeLang(navigator.language || "de-DE");
    }
  });

  const recognitionRef = useRef<RecognitionLike | null>(null);
  const finalTextRef = useRef("");
  const listeningRef = useRef(false);
  const hadResultRef = useRef(false);
  const restartsRef = useRef(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const observerRef = useRef<MutationObserver | null>(null);
  const speakTimerRef = useRef<number | null>(null);
  const speechBufferRef = useRef("");
  const statusTimerRef = useRef<number | null>(null);
  const handsFreeRef = useRef(false);
  const vadSessionRef = useRef<VadSession | null>(null);
  const languageRef = useRef(language);
  const sessionIdRef = useRef<string | null>(null);

  const supported = typeof window !== "undefined" && recognitionCtor() !== null;
  const canRecord = typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);

  const announce = (message: string) => {
    setStatus(message);
    if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
    statusTimerRef.current = window.setTimeout(() => setStatus(""), 6000);
  };

  const appendText = (chunk: string) => {
    const cleaned = chunk.trim();
    if (!cleaned) return;
    setText((previous) => {
      const merged = previous ? `${previous} ${cleaned}` : cleaned;
      finalTextRef.current = merged;
      return merged;
    });
  };

  const pickTtsVoice = (): SpeechSynthesisVoice | null => {
    const synth = window.speechSynthesis;
    if (!synth) return null;
    const voices = synth.getVoices();
    const lang = languageRef.current === "auto" ? navigator.language || "de-DE" : languageRef.current;
    return (
      voices.find((v) => v.lang.replace("_", "-") === lang) ??
      voices.find((v) => v.lang.replace("_", "-").startsWith(lang.slice(0, 2))) ??
      voices[0] ??
      null
    );
  };

  const speak = (chunk: string) => {
    const synth = window.speechSynthesis;
    if (!synth || typeof SpeechSynthesisUtterance === "undefined") return;
    const utterance = new SpeechSynthesisUtterance(chunk);
    const voice = pickTtsVoice();
    utterance.lang = voice ? voice.lang : navigator.language || "de-DE";
    if (voice) utterance.voice = voice;
    synth.speak(utterance);
  };

  const speakAsync = (chunk: string) =>
    new Promise<void>((resolve) => {
      const synth = window.speechSynthesis;
      if (!synth || typeof SpeechSynthesisUtterance === "undefined") {
        resolve();
        return;
      }
      const utterance = new SpeechSynthesisUtterance(chunk);
      const voice = pickTtsVoice();
      utterance.lang = voice ? voice.lang : navigator.language || "de-DE";
      if (voice) utterance.voice = voice;
      utterance.onend = () => resolve();
      utterance.onerror = () => resolve();
      synth.speak(utterance);
    });

  useEffect(() => {
    languageRef.current = language;
  }, [language]);

  useEffect(() => {
    fetch("/api/voice/status")
      .then((response) => response.json())
      .then((data: { transcription?: boolean }) => setTranscriptionAvailable(Boolean(data.transcription)))
      .catch(() => setTranscriptionAvailable(false));
  }, []);

  const stopSpeech = () => {
    listeningRef.current = false;
    setListening(false);
    try {
      recognitionRef.current?.stop();
    } catch {
      /* ignore */
    }
  };

  const startSpeech = () => {
    const recognition = recognitionRef.current;
    if (!recognition) return false;
    if (!window.isSecureContext) announce("Microphone needs localhost or HTTPS");
    finalTextRef.current = text ? `${text} ` : "";
    hadResultRef.current = false;
    restartsRef.current = 0;
    listeningRef.current = true;
    try {
      recognition.lang = language === "auto" ? navigator.language || "de-DE" : language;
      recognition.start();
      setListening(true);
      return true;
    } catch {
      listeningRef.current = false;
      return false;
    }
  };

  const requestTranscription = async (blob: Blob): Promise<string | null> => {
    const form = new FormData();
    form.append("file", blob, "audio.webm");
    form.append("language", languageRef.current === "auto" ? "" : languageRef.current);
    const response = await fetch("/api/voice/transcribe", { method: "POST", body: form });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.detail || `transcription failed: ${response.status}`);
    return (data.text as string) || null;
  };

  const transcribe = async (blob: Blob) => {
    setTranscribing(true);
    announce("Transcribing locally…");
    try {
      const heard = await requestTranscription(blob);
      if (heard) {
        appendText(heard);
        announce("Transcribed locally");
      } else {
        announce("No speech detected");
      }
    } catch (error) {
      announce(String((error as Error).message || error));
    } finally {
      setTranscribing(false);
    }
  };

  const stopRecording = () => {
    try {
      recorderRef.current?.stop();
    } catch {
      /* ignore */
    }
  };

  const startRecording = async () => {
    if (!canRecord) {
      announce("Microphone is not available in this browser");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      chunksRef.current = [];
      const mimeType = bestRecorderMime();
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        streamRef.current?.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
        setRecording(false);
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || "audio/webm" });
        chunksRef.current = [];
        if (blob.size > 0) void transcribe(blob);
      };
      recorderRef.current = recorder;
      recorder.start();
      setRecording(true);
      announce("Recording… click the mic again to stop");
    } catch (error) {
      announce(`Microphone error: ${(error as Error).message || error}`);
    }
  };

  const ensureTranscriptionAvailable = async (): Promise<boolean> => {
    if (transcriptionAvailable) return true;
    try {
      const response = await fetch("/api/voice/status");
      const data = (await response.json()) as { transcription?: boolean };
      const available = Boolean(data.transcription);
      setTranscriptionAvailable(available);
      return available;
    } catch {
      return false;
    }
  };

  const fallbackToRecording = async (reason: string) => {
    stopSpeech();
    const available = await ensureTranscriptionAvailable();
    if (available) {
      announce(`${reason} - switching to local transcription`);
      await startRecording();
    } else {
      announce(`${reason} - type instead (reload after a server restart, or configure local transcription)`);
    }
  };

  useEffect(() => {
    const Ctor = recognitionCtor();
    if (!Ctor) return;
    const recognition = new Ctor();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = navigator.language || "de-DE";
    recognition.onresult = (event) => {
      hadResultRef.current = true;
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        const chunk = result[0]?.transcript ?? "";
        if (result.isFinal) finalTextRef.current += `${chunk} `;
        else interim += chunk;
      }
      setText((finalTextRef.current + interim).trim());
    };
    recognition.onerror = (event) => {
      if (event.error === "no-speech" || event.error === "aborted") return;
      if (["network", "service-not-allowed", "not-allowed"].includes(event.error)) {
        fallbackToRecording(`Browser speech service: ${event.error}`);
        return;
      }
      announce(`Speech error: ${event.error}`);
    };
    recognition.onend = () => {
      if (!listeningRef.current) {
        setListening(false);
        return;
      }
      if (!hadResultRef.current && restartsRef.current >= 2) {
        fallbackToRecording("Browser speech recognition is not answering");
        return;
      }
      restartsRef.current += 1;
      try {
        recognition.start();
      } catch {
        /* ignore */
      }
    };
    recognitionRef.current = recognition;
    return () => {
      listeningRef.current = false;
      try {
        recognition.stop();
      } catch {
        /* ignore */
      }
      recognitionRef.current = null;
    };
  }, []);

  useEffect(() => {
    return () => {
      observerRef.current?.disconnect();
      if (speakTimerRef.current) window.clearTimeout(speakTimerRef.current);
      if (statusTimerRef.current) window.clearTimeout(statusTimerRef.current);
      streamRef.current?.getTracks().forEach((track) => track.stop());
      handsFreeRef.current = false;
      vadSessionRef.current?.stream.getTracks().forEach((track) => track.stop());
      if (vadSessionRef.current) void vadSessionRef.current.ctx.close();
      vadSessionRef.current = null;
      window.speechSynthesis?.cancel();
    };
  }, []);

  const armReplyWatcher = (doc: Document) => {
    observerRef.current?.disconnect();
    speechBufferRef.current = "";
    const ignoreUntil = Date.now() + 1000;
    const deadline = Date.now() + 90000;
    const flush = () => {
      const chunk = speechBufferRef.current.replace(/\s+/g, " ").trim();
      speechBufferRef.current = "";
      if (chunk.length >= 2) speak(chunk);
    };
    const observer = new MutationObserver((records) => {
      const now = Date.now();
      if (now < ignoreUntil) return;
      if (now > deadline) {
        observer.disconnect();
        return;
      }
      let changed = false;
      for (const record of records) {
        if (record.type === "characterData") {
          const parent = (record.target as Text).parentElement;
          if (!isIgnoredElement(parent)) {
            speechBufferRef.current += `${record.target.textContent ?? ""} `;
            changed = true;
          }
          continue;
        }
        record.addedNodes.forEach((node) => {
          if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.TEXT_NODE) return;
          if (isIgnoredElement(node.parentElement)) return;
          const content = node.textContent;
          if (content) {
            speechBufferRef.current += `${content} `;
            changed = true;
          }
        });
      }
      if (changed) {
        if (speakTimerRef.current) window.clearTimeout(speakTimerRef.current);
        speakTimerRef.current = window.setTimeout(flush, 1500);
      }
    });
    observer.observe(doc.body, { subtree: true, childList: true, characterData: true });
    observerRef.current = observer;
  };

  const sendToOpencode = () => {
    const value = text.trim();
    if (!value) return;
    const doc = sameOriginDocument(iframeRef.current);
    if (!doc) {
      navigator.clipboard?.writeText(value).catch(() => {});
      announce("Panel is cross-origin: text copied, paste with Ctrl+V");
      return;
    }
    const composer = findComposer(doc);
    if (!composer) {
      navigator.clipboard?.writeText(value).catch(() => {});
      announce("Composer not found: text copied, paste with Ctrl+V");
      return;
    }
    writeComposer(doc, composer, value);
    pressEnter(composer);
    setText("");
    finalTextRef.current = "";
    announce("Sent to OpenCode");
    if (speakReplies) armReplyWatcher(doc);
  };

  const toggleSpeak = () => {
    setSpeakReplies((previous) => {
      const next = !previous;
      if (!next) {
        observerRef.current?.disconnect();
        observerRef.current = null;
        if (speakTimerRef.current) window.clearTimeout(speakTimerRef.current);
        window.speechSynthesis?.cancel();
      }
      return next;
    });
  };

  const askAgent = async (prompt: string): Promise<string> => {
    const response = await fetch("/api/voice/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: prompt, session_id: sessionIdRef.current, timeout: 180 }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.detail || `agent failed: ${response.status}`);
    if (data.session_id) sessionIdRef.current = data.session_id;
    return (data.reply as string) || "";
  };

  const stopHandsFree = () => {
    handsFreeRef.current = false;
    setHandsFree(false);
    setHandsFreeState("off");
    const session = vadSessionRef.current;
    vadSessionRef.current = null;
    session?.stream.getTracks().forEach((track) => track.stop());
    if (session) void session.ctx.close();
    window.speechSynthesis?.cancel();
  };

  const runHandsFreeLoop = async () => {
    const session = vadSessionRef.current;
    if (!session) return;
    const shouldContinue = () => handsFreeRef.current && vadSessionRef.current === session;
    let awake = false;
    let lastTurn = 0;
    while (shouldContinue()) {
      setHandsFreeState(awake ? "listening" : "waiting");
      while (window.speechSynthesis?.speaking && shouldContinue()) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const blob = await captureUtterance(session, shouldContinue);
      if (!blob || !shouldContinue()) continue;
      setHandsFreeState("thinking");
      let heard: string | null = null;
      try {
        heard = await requestTranscription(blob);
      } catch (error) {
        announce(String((error as Error).message || error));
      }
      if (!heard || !shouldContinue()) continue;
      if (awake && Date.now() - lastTurn > 60000) awake = false;
      if (!awake) {
        if (WAKE_RE.test(heard)) {
          awake = true;
          lastTurn = Date.now();
          await speakAsync("Yes?");
        }
        continue;
      }
      if (STOP_RE.test(heard.trim())) {
        window.speechSynthesis?.cancel();
        awake = false;
        await speakAsync("Okay.");
        continue;
      }
      lastTurn = Date.now();
      let reply = "";
      try {
        reply = await askAgent(heard);
      } catch (error) {
        reply = `Error: ${(error as Error).message || error}`;
      }
      setHandsFreeState("speaking");
      if (reply) await speakAsync(reply);
    }
  };

  const startHandsFree = async () => {
    if (handsFreeRef.current) return;
    if (!canRecord) {
      announce("Microphone is not available in this browser");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
      const ctx = new AudioContext();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      vadSessionRef.current = { stream, ctx, analyser };
      handsFreeRef.current = true;
      setHandsFree(true);
      setHandsFreeState("waiting");
      announce('Hands-free on - say "Hey Workshop"');
      void runHandsFreeLoop();
    } catch (error) {
      announce(`Microphone error: ${(error as Error).message || error}`);
    }
  };

  const micClick = () => {
    if (handsFree) return;
    if (listening) stopSpeech();
    else if (recording) stopRecording();
    else if (transcribing) return;
    else if (supported) startSpeech();
    else void startRecording();
  };

  const micTitle = listening
    ? "Stop listening"
    : recording
      ? "Stop recording and transcribe"
      : transcribing
        ? "Transcribing…"
        : supported
          ? "Dictate"
          : "Record and transcribe locally";

  return (
    <div className="ws-voice-bar">
      <button
        type="button"
        className={`btn btn-ghost btn-icon ${listening || recording ? "ws-voice-listening" : ""}`}
        title={micTitle}
        onClick={micClick}
        disabled={(!supported && !canRecord) || transcribing || handsFree}
      >
        <Mic size={15} />
      </button>
      <select
        className="ws-voice-lang"
        value={language}
        onChange={(event) => {
          const value = event.target.value;
          setLanguage(value);
          languageRef.current = value;
          try {
            localStorage.setItem("ws_voice_lang", value);
          } catch {
            /* ignore */
          }
        }}
        title="Speech language"
        aria-label="Speech language"
      >
        <option value="auto">AUTO</option>
        {LANG_OPTIONS.map((option) => (
          <option key={option} value={option}>
            {option.slice(0, 2).toUpperCase()}
          </option>
        ))}
      </select>
      <input
        className="ws-voice-input"
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          finalTextRef.current = event.target.value;
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            sendToOpencode();
          }
        }}
        placeholder={recording ? "Recording… click mic to stop" : "Dictate or type…"}
        aria-label="Voice transcript"
      />
      <button
        type="button"
        className="btn btn-ghost btn-icon"
        title="Send to OpenCode"
        onClick={sendToOpencode}
        disabled={!text.trim()}
      >
        <Send size={15} />
      </button>
      <button
        type="button"
        className={`btn btn-ghost btn-icon ${speakReplies ? "ws-voice-speaking" : ""}`}
        title={speakReplies ? "Mute replies" : "Speak replies"}
        onClick={toggleSpeak}
      >
        {speakReplies ? <Volume2 size={15} /> : <VolumeX size={15} />}
      </button>
      <button
        type="button"
        className={`btn btn-ghost btn-icon ${handsFree ? "ws-voice-speaking" : ""}`}
        title={handsFree ? "Stop hands-free mode" : "Hands-free mode (wake word + conversation)"}
        onClick={handsFree ? stopHandsFree : startHandsFree}
      >
        <Headphones size={15} />
      </button>
      {handsFree ? (
        <span className="ws-voice-status" title="Hands-free mode">
          {HANDS_FREE_LABEL[handsFreeState]}
        </span>
      ) : (
        status && (
          <span className="ws-voice-status" title={status}>
            {status}
          </span>
        )
      )}
    </div>
  );
};
