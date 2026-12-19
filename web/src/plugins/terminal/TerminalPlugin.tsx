import React, { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { ClipboardPaste, Eraser, RotateCcw, Terminal as TerminalIcon } from "lucide-react";
import type { PluginProps } from "../../sdk/types";
import { getTheme, onThemeChange, type Theme } from "../../shell/theme";

type SessionStatus = "connecting" | "open" | "closed";

const FONT_FAMILY = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

function terminalTheme(theme: Theme) {
  return theme === "dark"
    ? {
        background: "#0b0e14",
        foreground: "#d7dee8",
        cursor: "#38bdf8",
        cursorAccent: "#0b0e14",
        selectionBackground: "rgba(56, 189, 248, 0.28)",
        black: "#1b2230",
        red: "#f87171",
        green: "#4ade80",
        yellow: "#fbbf24",
        blue: "#60a5fa",
        magenta: "#c084fc",
        cyan: "#22d3ee",
        white: "#d7dee8",
        brightBlack: "#5b6b82",
        brightRed: "#fca5a5",
        brightGreen: "#86efac",
        brightYellow: "#fde68a",
        brightBlue: "#93c5fd",
        brightMagenta: "#d8b4fe",
        brightCyan: "#67e8f9",
        brightWhite: "#f3f6fa",
      }
    : {
        background: "#fbfcfe",
        foreground: "#1c2430",
        cursor: "#0284c7",
        cursorAccent: "#fbfcfe",
        selectionBackground: "rgba(2, 132, 199, 0.22)",
        black: "#1c2430",
        red: "#dc2626",
        green: "#15803d",
        yellow: "#b45309",
        blue: "#1d4ed8",
        magenta: "#7e22ce",
        cyan: "#0e7490",
        white: "#e2e8f0",
        brightBlack: "#64748b",
        brightRed: "#ef4444",
        brightGreen: "#16a34a",
        brightYellow: "#d97706",
        brightBlue: "#2563eb",
        brightMagenta: "#9333ea",
        brightCyan: "#0891b2",
        brightWhite: "#0f172a",
      };
}

/** Map a printable character to its Ctrl-<char> control code. */
function ctrlChar(ch: string): string {
  if (ch === " ") return "\x00";
  if (ch === "?") return "\x7f";
  const upper = ch.toUpperCase();
  const code = upper.charCodeAt(0);
  if (code >= 0x40 && code <= 0x5f) return String.fromCharCode(code - 0x40);
  return ch;
}

function useTouchCapable(): boolean {
  const query = "(pointer: coarse)";
  const [touch, setTouch] = useState(
    () => typeof window !== "undefined" && (navigator.maxTouchPoints > 0 || window.matchMedia?.(query).matches)
  );
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const onChange = () => setTouch(navigator.maxTouchPoints > 0 || mq.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);
  return touch;
}

interface TouchKey {
  label: string;
  seq?: string;
  modifier?: "ctrl" | "alt";
}

const TOUCH_KEYS: TouchKey[] = [
  { label: "Esc", seq: "\x1b" },
  { label: "Tab", seq: "\t" },
  { label: "Ctrl", modifier: "ctrl" },
  { label: "Alt", modifier: "alt" },
  { label: "←", seq: "\x1b[D" },
  { label: "↑", seq: "\x1b[A" },
  { label: "↓", seq: "\x1b[B" },
  { label: "→", seq: "\x1b[C" },
  { label: "Home", seq: "\x1b[H" },
  { label: "End", seq: "\x1b[F" },
  { label: "PgUp", seq: "\x1b[5~" },
  { label: "PgDn", seq: "\x1b[6~" },
  { label: "^C", seq: "\x03" },
  { label: "^D", seq: "\x04" },
  { label: "^Z", seq: "\x1a" },
];

export const TerminalPlugin: React.FC<PluginProps> = ({ host, plugin, params, isMobile }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const reconnectRef = useRef<() => void>(() => {});
  const suppressTapRef = useRef(false);
  const modifiersRef = useRef({ ctrl: false, alt: false });
  const [status, setStatus] = useState<SessionStatus>("connecting");
  const [generation, setGeneration] = useState(0);
  const [ctrlArmed, setCtrlArmed] = useState(false);
  const [altArmed, setAltArmed] = useState(false);
  const touchCapable = useTouchCapable();

  modifiersRef.current = { ctrl: ctrlArmed, alt: altArmed };

  const requestedCwd = typeof params.cwd === "string" ? params.cwd : "";

  const sendInput = useCallback((data: string) => {
    const socket = socketRef.current;
    if (socket && socket.readyState === WebSocket.OPEN && data) {
      socket.send(JSON.stringify({ type: "input", data }));
    }
  }, []);

  const clearTerminal = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    term.clear();
    term.write("\x1b[2J\x1b[H");
  }, []);

  const readBuffer = useCallback((lines = 200): string => {
    const term = termRef.current;
    if (!term) return "";
    const buffer = term.buffer.active;
    const end = buffer.baseY + buffer.cursorY;
    const start = Math.max(0, end - Math.max(1, lines) + 1);
    const out: string[] = [];
    for (let i = start; i <= end; i++) {
      const line = buffer.getLine(i);
      out.push(line ? line.translateToString(true) : "");
    }
    return out.join("\n");
  }, []);

  const pasteFromClipboard = useCallback(async () => {
    try {
      const text = await navigator.clipboard?.readText();
      if (text) sendInput(text);
    } catch (err: any) {
      host.notify(`Clipboard unavailable: ${err?.message || err}`, "warning");
    }
  }, [host, sendInput]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      fontFamily: FONT_FAMILY,
      fontSize: isMobile ? 12 : 13,
      lineHeight: 1.2,
      cursorBlink: true,
      scrollback: 8000,
      theme: terminalTheme(getTheme()),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);
    termRef.current = term;
    fitRef.current = fit;
    try {
      fit.fit();
    } catch {
      // Container may not be laid out yet.
    }

    // Soft keyboards should not autocorrect or capitalize shell commands.
    const textarea = term.textarea;
    if (textarea) {
      textarea.setAttribute("autocapitalize", "off");
      textarea.setAttribute("autocorrect", "off");
      textarea.setAttribute("autocomplete", "off");
      textarea.setAttribute("spellcheck", "false");
      textarea.setAttribute("enterkeyhint", "send");
    }

    const inputSub = term.onData((data) => {
      const mods = modifiersRef.current;
      let out = data;
      if ((mods.ctrl || mods.alt) && data.length === 1) {
        if (mods.ctrl) out = ctrlChar(data);
        if (mods.alt) out = `\x1b${out}`;
        setCtrlArmed(false);
        setAltArmed(false);
      }
      const socket = socketRef.current;
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "input", data: out }));
      }
    });

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            try {
              fit.fit();
            } catch {
              return;
            }
            const socket = socketRef.current;
            if (socket && socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
            }
          })
        : null;
    resizeObserver?.observe(container);

    const unsubscribeTheme = onThemeChange((theme) => {
      term.options.theme = terminalTheme(theme);
    });

    return () => {
      unsubscribeTheme();
      resizeObserver?.disconnect();
      inputSub.dispose();
      socketRef.current?.close();
      socketRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, []);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = isMobile ? 12 : 13;
    try {
      fitRef.current?.fit();
    } catch {
      // ignore layout races
    }
  }, [isMobile]);

  // Touch scrolling: the xterm viewport cannot be panned reliably on touch
  // screens, so translate finger movement into buffer scrolling. In the
  // alternate buffer (vim, less, htop) send arrow keys instead.
  useEffect(() => {
    const container = containerRef.current;
    const term = termRef.current;
    if (!container || !term) return;

    let tracking = false;
    let lastY = 0;
    let lastX = 0;
    let lastT = 0;
    let velocity = 0;
    let accumulator = 0;
    let raf = 0;

    const lineHeight = () => (term.rows > 0 ? Math.max(8, container.clientHeight / term.rows) : 16);

    const stopMomentum = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    };

    const applyDelta = (dy: number) => {
      accumulator += dy;
      const lh = lineHeight();
      const lines = Math.trunc(accumulator / lh);
      if (!lines) return;
      accumulator -= lines * lh;
      if (term.buffer.active.type === "alternate") {
        // Swiping up reveals later content, which is a Down arrow in pager/editor TUIs.
        const seq = lines > 0 ? "\x1b[B" : "\x1b[A";
        sendInput(seq.repeat(Math.min(Math.abs(lines), 5)));
      } else {
        term.scrollLines(lines);
      }
    };

    const momentum = () => {
      raf = 0;
      if (Math.abs(velocity) < 0.5 || term.buffer.active.type === "alternate") return;
      applyDelta(velocity);
      velocity *= 0.92;
      raf = requestAnimationFrame(momentum);
    };

    const onTouchStart = (e: TouchEvent) => {
      stopMomentum();
      if (e.touches.length !== 1) {
        tracking = false;
        return;
      }
      tracking = true;
      lastY = e.touches[0].clientY;
      lastX = e.touches[0].clientX;
      lastT = performance.now();
      velocity = 0;
      accumulator = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!tracking || e.touches.length !== 1) return;
      const touch = e.touches[0];
      const dy = lastY - touch.clientY;
      const dx = touch.clientX - lastX;
      if (Math.abs(dy) < Math.abs(dx) && Math.abs(dy) < 4) {
        lastX = touch.clientX;
        return;
      }
      if (Math.abs(dy) > 6 || Math.abs(dx) > 6) suppressTapRef.current = true;
      lastY = touch.clientY;
      lastX = touch.clientX;
      const now = performance.now();
      const dt = Math.max(1, now - lastT);
      lastT = now;
      velocity = 0.8 * (dy / dt) * 16 + 0.2 * velocity;
      velocity = Math.max(-40, Math.min(40, velocity));
      applyDelta(dy);
      e.preventDefault();
    };

    const onTouchEnd = () => {
      tracking = false;
      if (Math.abs(velocity) > 2) raf = requestAnimationFrame(momentum);
      window.setTimeout(() => {
        suppressTapRef.current = false;
      }, 400);
    };

    container.addEventListener("touchstart", onTouchStart, { passive: true });
    container.addEventListener("touchmove", onTouchMove, { passive: false });
    container.addEventListener("touchend", onTouchEnd, { passive: true });
    container.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      stopMomentum();
      container.removeEventListener("touchstart", onTouchStart);
      container.removeEventListener("touchmove", onTouchMove);
      container.removeEventListener("touchend", onTouchEnd);
      container.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [sendInput]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const query = new URLSearchParams({
      cols: String(term.cols || 100),
      rows: String(term.rows || 30),
    });
    if (requestedCwd) query.set("cwd", requestedCwd);

    const socket = new WebSocket(`${proto}//${window.location.host}/api/terminal/ws?${query.toString()}`);
    socketRef.current = socket;
    setStatus("connecting");

    socket.onopen = () => {
      setStatus("open");
      // Do not pop the soft keyboard open on touch devices; a tap focuses it.
      if (!touchCapable) term.focus();
      socket.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    };

    socket.onmessage = (event) => {
      let payload: any;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }
      if (payload.type === "output" && typeof payload.data === "string") {
        term.write(payload.data);
      } else if (payload.type === "exit") {
        setStatus("closed");
        term.write("\r\n\x1b[90m[shell exited]\x1b[0m\r\n");
      }
    };

    socket.onerror = () => {
      setStatus((prev) => (prev === "closed" ? prev : "closed"));
    };

    socket.onclose = () => {
      if (socketRef.current === socket) {
        setStatus((prev) => (prev === "closed" ? prev : "closed"));
      }
    };

    reconnectRef.current = () => setGeneration((n) => n + 1);
    return () => {
      reconnectRef.current = () => {};
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.close();
      if (socketRef.current === socket) socketRef.current = null;
    };
  }, [requestedCwd, generation, touchCapable]);

  useEffect(() => {
    return host.registerActionHandler(plugin.id, async (action, actionParams) => {
      switch (action) {
        case "run": {
          const command = String(actionParams.command ?? actionParams.text ?? "");
          if (!command) throw new Error("command is required");
          sendInput(command.endsWith("\n") || command.endsWith("\r") ? command : `${command}\r`);
          return { ok: true, command };
        }
        case "send": {
          const data = String(actionParams.data ?? "");
          if (!data) throw new Error("data is required");
          sendInput(data);
          return { ok: true };
        }
        case "read": {
          const lines = Number(actionParams.lines) || 200;
          return { output: readBuffer(lines), status };
        }
        case "clear": {
          clearTerminal();
          return { ok: true };
        }
        case "restart": {
          reconnectRef.current();
          return { ok: true };
        }
        default:
          throw new Error(`Unsupported terminal action '${action}'`);
      }
    });
  }, [host, plugin.id, readBuffer, sendInput, clearTerminal, status]);

  const handleHostMouseDown = () => {
    if (suppressTapRef.current) {
      suppressTapRef.current = false;
      return;
    }
    termRef.current?.focus();
  };

  const sendKey = (key: TouchKey) => {
    if (key.modifier === "ctrl") {
      setCtrlArmed((v) => !v);
      return;
    }
    if (key.modifier === "alt") {
      setAltArmed((v) => !v);
      return;
    }
    if (key.seq) sendInput(key.seq);
    setCtrlArmed(false);
    setAltArmed(false);
  };

  const statusLabel = status === "open" ? "Shell running" : status === "connecting" ? "Connecting…" : "Session ended";

  return (
    <div className="plugin-root terminal-plugin">
      <div className="plugin-toolbar terminal-toolbar">
        <div className="plugin-toolbar-group">
          <TerminalIcon size={14} />
          <span className="terminal-title">{requestedCwd ? `Terminal · ${requestedCwd}` : "Terminal"}</span>
          <span className={`badge terminal-status terminal-status-${status}`}>{statusLabel}</span>
          {(ctrlArmed || altArmed) && (
            <span className="badge terminal-modifier-armed">
              {[ctrlArmed ? "Ctrl" : "", altArmed ? "Alt" : ""].filter(Boolean).join(" + ")} armed
            </span>
          )}
        </div>
        <div className="plugin-toolbar-group">
          <button className="btn btn-ghost btn-icon" title="Paste from clipboard" onClick={pasteFromClipboard}>
            <ClipboardPaste size={14} />
          </button>
          <button className="btn btn-ghost btn-icon" title="Clear terminal" onClick={clearTerminal}>
            <Eraser size={14} />
          </button>
          <button
            className="btn btn-ghost btn-icon"
            title="Restart shell session"
            onClick={() => reconnectRef.current()}
          >
            <RotateCcw size={14} />
          </button>
        </div>
      </div>
      <div className="terminal-host" ref={containerRef} onMouseDown={handleHostMouseDown} />
      {touchCapable && (
        <div className="terminal-touchbar" role="toolbar" aria-label="Terminal keys">
          {TOUCH_KEYS.map((key) => {
            const armed = (key.modifier === "ctrl" && ctrlArmed) || (key.modifier === "alt" && altArmed);
            return (
              <button
                key={key.label}
                type="button"
                className={`terminal-touchkey ${armed ? "armed" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => sendKey(key)}
              >
                {key.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
