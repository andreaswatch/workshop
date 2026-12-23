import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  Wrench,
} from "lucide-react";
import type { PluginProps } from "../../sdk/types";
import type {
  AcpAgentId,
  AcpAgentInfo,
  AcpAgentsResponse,
  AcpChatMessage,
  AcpConfigOption,
  AcpPermissionOption,
  AcpPermissionRequest,
  AcpPlanEntry,
  AcpToolCall,
  AcpUsageInfo,
} from "./acpTypes";
import "./acp.css";

type ConnState = "idle" | "connecting" | "connected" | "error";

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

const WS_OPEN_RE = /\[([^\]]+)\]\((#ws-open\?[^)\s]+)\)/g;

function parseWsOpenParams(href: string): { pluginId: string; params: Record<string, string> } | null {
  if (!href.startsWith("#ws-open?")) return null;
  const qs = new URLSearchParams(href.slice("#ws-open?".length));
  const pluginId = qs.get("plugin");
  if (!pluginId) return null;
  const params: Record<string, string> = {};
  qs.forEach((value, key) => {
    if (key !== "plugin") params[key] = value;
  });
  return { pluginId, params };
}

function renderInlineMarkdown(
  text: string,
  onOpenPlugin: (pluginId: string, params?: Record<string, any>) => void,
  keyPrefix: string,
): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  WS_OPEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushCodeAware = (segment: string, segKey: string) => {
    const parts = segment.split(/(`[^`\n]+`)/g);
    parts.forEach((part, idx) => {
      if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
        nodes.push(
          <code key={`${segKey}-c-${idx}`} className="acp-inline-code">
            {part.slice(1, -1)}
          </code>,
        );
      } else if (part) {
        nodes.push(<React.Fragment key={`${segKey}-t-${idx}`}>{part}</React.Fragment>);
      }
    });
  };

  while ((match = WS_OPEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      pushCodeAware(text.slice(lastIndex, match.index), `${keyPrefix}-pre-${match.index}`);
    }
    const label = match[1];
    const href = match[2];
    const parsed = parseWsOpenParams(href);
    if (parsed) {
      nodes.push(
        <button
          key={`${keyPrefix}-lnk-${match.index}`}
          type="button"
          className="acp-msg-link"
          title={`Open ${parsed.pluginId}`}
          onClick={() => onOpenPlugin(parsed.pluginId, parsed.params)}
        >
          {label}
        </button>,
      );
    } else {
      nodes.push(<React.Fragment key={`${keyPrefix}-raw-${match.index}`}>{match[0]}</React.Fragment>);
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    pushCodeAware(text.slice(lastIndex), `${keyPrefix}-tail`);
  }
  return nodes;
}

function renderMessageText(
  text: string,
  onOpenPlugin: (pluginId: string, params?: Record<string, any>) => void,
): React.ReactNode {
  if (!text) return null;
  const parts = text.split(/(```[\s\S]*?```)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("```") && part.endsWith("```") && part.length >= 6) {
      const inner = part.slice(3, -3);
      const nl = inner.indexOf("\n");
      const code = nl >= 0 ? inner.slice(nl + 1) : inner;
      return (
        <code key={`b-${idx}`} className="acp-code-block">
          {code.replace(/\n$/, "")}
        </code>
      );
    }
    return <React.Fragment key={`p-${idx}`}>{renderInlineMarkdown(part, onOpenPlugin, `p-${idx}`)}</React.Fragment>;
  });
}

function extractTextFromChunk(update: any): string {
  const content = update?.content;
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c?.type === "text" && typeof c?.text === "string" ? c.text : "")).join("");
  }
  if (content.type === "text" && typeof content.text === "string") return content.text;
  return "";
}

function formatJsonPreview(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function wsUrlForAgent(agentId: AcpAgentId, cwd: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const params = new URLSearchParams({ agent: agentId });
  if (cwd) params.set("cwd", cwd);
  return `${proto}//${location.host}/api/acp/ws?${params.toString()}`;
}

export const AcpChatPlugin: React.FC<PluginProps> = ({ host, params }) => {
  const [agents, setAgents] = useState<AcpAgentInfo[]>([]);
  const [agentsLoaded, setAgentsLoaded] = useState(false);
  const [selectedAgent, setSelectedAgent] = useState<AcpAgentId>(() =>
    params?.agent === "opencode" ? "opencode" : "agy",
  );
  const [cwd, setCwd] = useState<string>("@os");
  const [repoRoot, setRepoRoot] = useState<string>("");
  const [dataDir, setDataDir] = useState<string>("");

  const [connState, setConnState] = useState<ConnState>("idle");
  const [connError, setConnError] = useState<string | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionTitle, setSessionTitle] = useState<string>("");
  const [messages, setMessages] = useState<AcpChatMessage[]>([]);
  const [plan, setPlan] = useState<AcpPlanEntry[]>([]);
  const [configOptions, setConfigOptions] = useState<AcpConfigOption[]>([]);
  const [usage, setUsage] = useState<AcpUsageInfo | null>(null);
  const [stderrLogs, setStderrLogs] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [input, setInput] = useState("");
  const [includeContext, setIncludeContext] = useState(true);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  const wsRef = useRef<WebSocket | null>(null);
  const rpcIdRef = useRef(1);
  const pendingRef = useRef<Map<number, PendingRpc>>(new Map());
  const sessionIdRef = useRef<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const currentAssistantIdRef = useRef<string | null>(null);
  const connectSeqRef = useRef(0);

  sessionIdRef.current = sessionId;

  const activeAgentInfo = useMemo(
    () => agents.find((a) => a.id === selectedAgent) ?? null,
    [agents, selectedAgent],
  );

  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [messages, plan, scrollToBottom]);

  const loadAgents = useCallback(async () => {
    try {
      const resp = await fetch("/api/acp/agents", { cache: "no-store" });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = (await resp.json()) as AcpAgentsResponse;
      setAgents(data.agents || []);
      setRepoRoot(data.defaults?.repoRoot || "");
      setDataDir(data.defaults?.dataDir || "");
      setAgentsLoaded(true);
    } catch (err) {
      setAgentsLoaded(true);
      setConnError(`Could not query /api/acp/agents: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, []);

  useEffect(() => {
    void loadAgents();
  }, [loadAgents]);

  const rejectAllPending = useCallback((reason: string) => {
    pendingRef.current.forEach((entry) => entry.reject(new Error(reason)));
    pendingRef.current.clear();
  }, []);

  const disconnect = useCallback(() => {
    connectSeqRef.current += 1;
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    rejectAllPending("Disconnected");
    setSending(false);
    setSessionId(null);
    currentAssistantIdRef.current = null;
  }, [rejectAllPending]);

  const sendRaw = useCallback((payload: Record<string, unknown>) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("ACP WebSocket is not connected");
    }
    ws.send(JSON.stringify(payload));
  }, []);

  const sendRequest = useCallback(
    (method: string, reqParams: Record<string, unknown>): Promise<any> => {
      const id = rpcIdRef.current++;
      return new Promise((resolve, reject) => {
        pendingRef.current.set(id, { resolve, reject });
        try {
          sendRaw({ jsonrpc: "2.0", id, method, params: reqParams });
        } catch (err) {
          pendingRef.current.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },
    [sendRaw],
  );

  const ensureAssistantMessage = useCallback((): string => {
    if (currentAssistantIdRef.current) return currentAssistantIdRef.current;
    const id = `a-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    currentAssistantIdRef.current = id;
    setMessages((prev) => [
      ...prev,
      {
        id,
        role: "assistant",
        text: "",
        thought: "",
        toolCalls: [],
        permissions: [],
        streaming: true,
        createdAt: Date.now(),
      },
    ]);
    return id;
  }, []);

  const handleSessionUpdate = useCallback(
    (paramsObj: any) => {
      const update = paramsObj?.update || paramsObj;
      if (!update || typeof update !== "object") return;
      const kind = String(update.sessionUpdate || update.type || "");

      if (kind === "agent_message_chunk") {
        const chunk = extractTextFromChunk(update);
        if (!chunk) return;
        const msgId = ensureAssistantMessage();
        setMessages((prev) =>
          prev.map((m) => (m.id === msgId ? { ...m, text: m.text + chunk, streaming: true } : m)),
        );
        return;
      }

      if (kind === "agent_thought_chunk") {
        const chunk = extractTextFromChunk(update);
        if (!chunk) return;
        const msgId = ensureAssistantMessage();
        setMessages((prev) =>
          prev.map((m) => (m.id === msgId ? { ...m, thought: (m.thought || "") + chunk, streaming: true } : m)),
        );
        return;
      }

      if (kind === "tool_call" || kind === "tool_call_update") {
        const tcId = String(update.toolCallId || update.id || `tc-${Date.now()}`);
        const msgId = ensureAssistantMessage();
        setMessages((prev) =>
          prev.map((m) => {
            if (m.id !== msgId) return m;
            const existingIdx = m.toolCalls.findIndex((t) => t.id === tcId);
            const existing = existingIdx >= 0 ? m.toolCalls[existingIdx] : undefined;
            const merged: AcpToolCall = {
              id: tcId,
              title: String(update.title ?? existing?.title ?? update.name ?? tcId),
              kind: update.kind ?? existing?.kind,
              status: String(update.status ?? existing?.status ?? "pending"),
              rawInput: update.rawInput !== undefined ? update.rawInput : existing?.rawInput,
              rawOutput: update.rawOutput !== undefined ? update.rawOutput : existing?.rawOutput,
              content: update.content !== undefined ? update.content : existing?.content,
              locations: update.locations !== undefined ? update.locations : existing?.locations,
            };
            const nextTools = [...m.toolCalls];
            if (existingIdx >= 0) nextTools[existingIdx] = merged;
            else nextTools.push(merged);
            return { ...m, toolCalls: nextTools };
          }),
        );
        return;
      }

      if (kind === "plan" && Array.isArray(update.entries)) {
        setPlan(update.entries as AcpPlanEntry[]);
        return;
      }

      if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
        setConfigOptions(update.configOptions as AcpConfigOption[]);
        return;
      }

      if (kind === "usage_update") {
        setUsage({
          used: typeof update.used === "number" ? update.used : undefined,
          size: typeof update.size === "number" ? update.size : undefined,
          cost: update.cost && typeof update.cost === "object" ? update.cost : undefined,
        });
        return;
      }

      if (kind === "session_info_update" && typeof update.title === "string") {
        setSessionTitle(update.title);
      }
    },
    [ensureAssistantMessage],
  );

  const handlePermissionRequest = useCallback(
    (msg: any) => {
      const reqId = msg.id;
      const p = msg.params || {};
      const options: AcpPermissionOption[] = Array.isArray(p.options)
        ? p.options.map((o: any) => ({
            optionId: String(o.optionId || o.id || "allow_once"),
            name: String(o.name || o.label || o.optionId || "Allow"),
            kind: o.kind ? String(o.kind) : undefined,
          }))
        : [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ];
      const req: AcpPermissionRequest = {
        requestId: reqId,
        sessionId: p.sessionId,
        title: String(p.toolCall?.title || p.message || "Permission required"),
        toolCall: p.toolCall
          ? {
              id: String(p.toolCall.toolCallId || p.toolCall.id || "perm"),
              title: String(p.toolCall.title || "Tool action"),
              kind: p.toolCall.kind,
              status: String(p.toolCall.status || "pending"),
              rawInput: p.toolCall.rawInput,
            }
          : undefined,
        options,
      };
      const msgId = ensureAssistantMessage();
      setMessages((prev) =>
        prev.map((m) => (m.id === msgId ? { ...m, permissions: [...m.permissions, req] } : m)),
      );
    },
    [ensureAssistantMessage],
  );

  const resolvePermission = useCallback(
    (messageId: string, requestId: number | string, optionId: string) => {
      try {
        sendRaw({
          jsonrpc: "2.0",
          id: requestId,
          result: { outcome: { outcome: "selected", optionId } },
        });
      } catch (err) {
        host.notify(`Failed to send permission response: ${err instanceof Error ? err.message : String(err)}`, "error");
        return;
      }
      setMessages((prev) =>
        prev.map((m) =>
          m.id !== messageId
            ? m
            : {
                ...m,
                permissions: m.permissions.map((perm) =>
                  perm.requestId === requestId ? { ...perm, resolvedOptionId: optionId } : perm,
                ),
              },
        ),
      );
    },
    [host, sendRaw],
  );

  const startNewSession = useCallback(
    async (explicitCwd?: string) => {
      const targetCwd = explicitCwd || (cwd === "@data" ? dataDir : repoRoot) || cwd;
      try {
        const res = await sendRequest("session/new", {
          cwd: targetCwd,
          mcpServers: [],
        });
        if (res?.sessionId) {
          setSessionId(String(res.sessionId));
          setSessionTitle("");
          setPlan([]);
          setUsage(null);
          if (Array.isArray(res.configOptions)) {
            setConfigOptions(res.configOptions as AcpConfigOption[]);
          } else {
            setConfigOptions([]);
          }
          setMessages([]);
          currentAssistantIdRef.current = null;
        }
      } catch (err) {
        setConnError(`session/new failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [cwd, dataDir, repoRoot, sendRequest],
  );

  const connect = useCallback(
    async (agentId: AcpAgentId, targetCwd: string) => {
      disconnect();
      const seq = ++connectSeqRef.current;
      setConnState("connecting");
      setConnError(null);
      setStderrLogs([]);

      const ws = new WebSocket(wsUrlForAgent(agentId, targetCwd));
      wsRef.current = ws;

      ws.onmessage = async (event) => {
        if (connectSeqRef.current !== seq) return;
        let msg: any;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;

        // Server-side bridge lifecycle notifications
        if (msg.method === "_workshop/ready") {
          const readyCwd = String(msg.params?.cwd || "");
          try {
            await sendRequest("initialize", {
              protocolVersion: 1,
              clientCapabilities: {
                fs: { readTextFile: false, writeTextFile: false },
                terminal: false,
              },
              clientInfo: { name: "workshop-os", version: "2.0.0" },
            });
            if (connectSeqRef.current !== seq) return;
            setConnState("connected");
            await startNewSession(readyCwd || undefined);
          } catch (err) {
            if (connectSeqRef.current !== seq) return;
            setConnState("error");
            setConnError(`ACP initialize failed: ${err instanceof Error ? err.message : String(err)}`);
          }
          return;
        }

        if (msg.method === "_workshop/error") {
          setConnState("error");
          setConnError(String(msg.params?.message || "ACP bridge error"));
          return;
        }

        if (msg.method === "_workshop/stderr") {
          const line = String(msg.params?.line || "");
          if (line) setStderrLogs((prev) => [...prev.slice(-199), line]);
          return;
        }

        if (msg.method === "_workshop/agent_exit") {
          setSending(false);
          setSessionId(null);
          if (currentAssistantIdRef.current) {
            const aid = currentAssistantIdRef.current;
            setMessages((prev) => prev.map((m) => (m.id === aid ? { ...m, streaming: false } : m)));
            currentAssistantIdRef.current = null;
          }
          if (msg.params?.code !== 0 && msg.params?.code !== null && msg.params?.code !== undefined) {
            setConnState("error");
            setConnError(`Agent exited with code ${msg.params.code}.`);
          } else {
            setConnState("idle");
          }
          return;
        }

        // JSON-RPC responses to our requests
        if (msg.id !== undefined && msg.method === undefined) {
          const pending = pendingRef.current.get(Number(msg.id));
          if (pending) {
            pendingRef.current.delete(Number(msg.id));
            if (msg.error) {
              const errMsg = msg.error.message || JSON.stringify(msg.error);
              pending.reject(new Error(errMsg));
            } else {
              pending.resolve(msg.result);
            }
          }
          return;
        }

        // Agent notifications & requests
        if (msg.method === "session/update") {
          handleSessionUpdate(msg.params);
          return;
        }

        if (msg.method === "session/request_permission" && msg.id !== undefined) {
          handlePermissionRequest(msg);
          return;
        }

        // Politely respond to unsupported client callbacks so the agent never stalls
        if (msg.id !== undefined && typeof msg.method === "string") {
          try {
            sendRaw({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: `Method not implemented by Workshop OS client: ${msg.method}` },
            });
          } catch {
            // ignore
          }
        }
      };

      ws.onerror = () => {
        if (connectSeqRef.current !== seq) return;
        setConnState("error");
        setConnError((prev) => prev || "WebSocket connection to /api/acp/ws failed.");
      };

      ws.onclose = () => {
        if (connectSeqRef.current !== seq) return;
        rejectAllPending("Connection closed");
        setSending(false);
        setConnState((prev) => (prev === "error" ? "error" : "idle"));
      };
    },
    [disconnect, handlePermissionRequest, handleSessionUpdate, rejectAllPending, sendRaw, sendRequest, startNewSession],
  );

  // Auto-connect when agent list loads and the selected agent is available
  useEffect(() => {
    if (!agentsLoaded) return;
    if (activeAgentInfo?.available) {
      void connect(selectedAgent, cwd);
    } else {
      disconnect();
      setConnState("idle");
      setConnError(null);
    }
    return () => {
      disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentsLoaded, selectedAgent, cwd, activeAgentInfo?.available]);

  const handleSetConfigOption = useCallback(
    async (configId: string, value: string) => {
      const sid = sessionIdRef.current;
      if (!sid) return;
      try {
        const res = await sendRequest("session/set_config_option", { sessionId: sid, configId, value });
        if (Array.isArray(res?.configOptions)) {
          setConfigOptions(res.configOptions as AcpConfigOption[]);
        } else {
          setConfigOptions((prev) =>
            prev.map((opt) => (opt.id === configId ? { ...opt, currentValue: value } : opt)),
          );
        }
      } catch (err) {
        host.notify(`Failed to update ${configId}: ${err instanceof Error ? err.message : String(err)}`, "error");
      }
    },
    [host, sendRequest],
  );

  const handleSend = useCallback(async () => {
    const trimmed = input.trim();
    const sid = sessionIdRef.current;
    if (!trimmed || !sid || sending) return;

    setInput("");
    setSending(true);
    currentAssistantIdRef.current = null;

    const userMsg: AcpChatMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      text: trimmed,
      toolCalls: [],
      permissions: [],
      createdAt: Date.now(),
    };
    setMessages((prev) => [...prev, userMsg]);

    const promptBlocks: Array<Record<string, unknown>> = [];
    if (includeContext) {
      const activePanel = (host as any).getActiveContext?.();
      if (activePanel) {
        promptBlocks.push({ type: "text", text: `[Workshop active context: ${activePanel}]` });
      }
    }
    promptBlocks.push({ type: "text", text: trimmed });

    try {
      await sendRequest("session/prompt", {
        sessionId: sid,
        prompt: promptBlocks,
      });
    } catch (err) {
      const msgId = ensureAssistantMessage();
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? { ...m, error: err instanceof Error ? err.message : String(err), streaming: false }
            : m,
        ),
      );
    } finally {
      if (currentAssistantIdRef.current) {
        const aid = currentAssistantIdRef.current;
        setMessages((prev) => prev.map((m) => (m.id === aid ? { ...m, streaming: false } : m)));
        currentAssistantIdRef.current = null;
      }
      setSending(false);
    }
  }, [ensureAssistantMessage, host, includeContext, input, sendRequest, sending]);

  const handleCancel = useCallback(() => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    try {
      sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } });
    } catch {
      // ignore
    }
  }, [sendRaw]);

  const toggleTool = (id: string) => {
    setExpandedTools((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className="acp-root">
      <div className="acp-toolbar">
        <div className="acp-toolbar-left">
          <div className="acp-agent-switch" role="tablist" aria-label="ACP agent">
            {(["agy", "opencode"] as AcpAgentId[]).map((id) => {
              const info = agents.find((a) => a.id === id);
              const Icon = id === "opencode" ? Terminal : Bot;
              const active = selectedAgent === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`acp-agent-btn ${active ? "active" : ""}`}
                  onClick={() => setSelectedAgent(id)}
                  title={info ? `${info.name} (${info.available ? "ready" : "not installed"})` : id}
                >
                  <Icon size={13} />
                  <span>{id === "agy" ? "Antigravity" : "OpenCode"}</span>
                </button>
              );
            })}
          </div>

          <span className="acp-pill" title={`ACP connection: ${connState}`}>
            <span className={`acp-status-dot ${connState}`} />
            {connState === "connected"
              ? sessionTitle || "Connected"
              : connState === "connecting"
                ? "Connecting…"
                : connState === "error"
                  ? "Error"
                  : "Offline"}
          </span>

          <select
            className="acp-select"
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            title="Agent working directory"
          >
            <option value="@os">Workshop OS repo</option>
            <option value="@data">Workshop data repo</option>
          </select>

          {configOptions.map((opt) =>
            Array.isArray(opt.options) && opt.options.length > 0 ? (
              <select
                key={opt.id}
                className="acp-select"
                value={opt.currentValue || ""}
                onChange={(e) => void handleSetConfigOption(opt.id, e.target.value)}
                title={opt.name}
              >
                {opt.options.map((v) => (
                  <option key={v.value} value={v.value}>
                    {v.name || v.value}
                  </option>
                ))}
              </select>
            ) : null,
          )}
        </div>

        <div className="acp-toolbar-right">
          {usage && (usage.used !== undefined || usage.cost?.amount !== undefined) && (
            <span className="acp-pill" title="Session usage">
              {usage.used !== undefined && usage.size
                ? `${Math.round(usage.used / 1000)}k / ${Math.round(usage.size / 1000)}k`
                : usage.used !== undefined
                  ? `${usage.used} tok`
                  : null}
              {usage.cost?.amount !== undefined ? ` · $${usage.cost.amount.toFixed(3)}` : ""}
            </span>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={connState !== "connected" || sending}
            onClick={() => void startNewSession()}
            title="Start a new ACP session"
          >
            <Plus size={13} /> New
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => void connect(selectedAgent, cwd)}
            title="Reconnect ACP session"
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      {agentsLoaded && activeAgentInfo && !activeAgentInfo.available && (
        <div className="acp-banner warn">
          <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>
              <strong>{activeAgentInfo.name} CLI not found on this host.</strong>
              <div>
                Install <code>{activeAgentInfo.command.split(" ")[0]}</code> and sign in once:{" "}
                {activeAgentInfo.loginHint} You can still use the existing iframe sidebar as a fallback.
              </div>
            </div>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void loadAgents()}>
            Recheck
          </button>
        </div>
      )}

      {connError && (
        <div className="acp-banner err">
          <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 1 }} />
            <div>{connError}</div>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void connect(selectedAgent, cwd)}
          >
            Retry
          </button>
        </div>
      )}

      {plan.length > 0 && (
        <div className="acp-plan">
          <div className="acp-plan-title">
            <Wrench size={13} /> Plan
          </div>
          {plan.map((item, i) => {
            const done = item.status === "completed";
            return (
              <div key={i} className={`acp-plan-item ${done ? "completed" : ""}`}>
                {done ? <CheckCircle2 size={13} /> : <Circle size={12} />}
                <span>{item.content}</span>
              </div>
            );
          })}
        </div>
      )}

      <div className="acp-messages">
        {messages.length === 0 && (
          <div className="acp-empty">
            <Sparkles size={26} style={{ color: "var(--accent)" }} />
            <h3>Native AI Chat (ACP)</h3>
            <p>
              Drives the official unmodified <code>agy acp</code> and <code>opencode acp</code> CLIs
              directly with your own subscriptions. Your Workshop explorer stays on the left, and{" "}
              <code>#ws-open</code> links open CAD documents straight in the viewer.
            </p>
          </div>
        )}

        {messages.map((m) => (
          <div key={m.id} className={`acp-msg ${m.role}`}>
            {m.thought && (
              <details className="acp-thought">
                <summary>Thinking</summary>
                <pre>{m.thought}</pre>
              </details>
            )}

            {m.toolCalls.map((tc) => {
              const isOpen = Boolean(expandedTools[tc.id]);
              return (
                <div key={tc.id} className="acp-tool">
                  <div className="acp-tool-head" onClick={() => toggleTool(tc.id)}>
                    <span className="acp-tool-title">
                      {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      <span>{tc.title}</span>
                    </span>
                    <span className={`acp-tool-status ${tc.status}`}>{tc.status}</span>
                  </div>
                  {isOpen && (
                    <div className="acp-tool-body">
                      {tc.rawInput !== undefined && (
                        <pre className="acp-tool-pre">{formatJsonPreview(tc.rawInput)}</pre>
                      )}
                      {tc.rawOutput !== undefined && (
                        <pre className="acp-tool-pre">{formatJsonPreview(tc.rawOutput)}</pre>
                      )}
                      {Array.isArray(tc.content) &&
                        tc.content.map((c, idx) => {
                          if (c.type === "diff") {
                            return (
                              <pre key={idx} className="acp-tool-pre">
                                {c.path ? `--- ${c.path}\n` : ""}
                                {c.oldText ? `- ${c.oldText}\n` : ""}
                                {c.newText ? `+ ${c.newText}` : ""}
                              </pre>
                            );
                          }
                          const txt = c.text || c.content?.text;
                          return txt ? (
                            <pre key={idx} className="acp-tool-pre">
                              {txt}
                            </pre>
                          ) : null;
                        })}
                    </div>
                  )}
                </div>
              );
            })}

            {m.permissions.map((perm) => (
              <div key={String(perm.requestId)} className="acp-permission">
                <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                  <ShieldAlert size={15} />
                  <span>{perm.title}</span>
                </div>
                {perm.toolCall?.rawInput !== undefined && (
                  <pre className="acp-tool-pre">{formatJsonPreview(perm.toolCall.rawInput)}</pre>
                )}
                {perm.resolvedOptionId ? (
                  <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                    Decision sent: <code>{perm.resolvedOptionId}</code>
                  </div>
                ) : (
                  <div className="acp-permission-actions">
                    {perm.options.map((opt) => (
                      <button
                        key={opt.optionId}
                        type="button"
                        className="btn btn-sm"
                        onClick={() => resolvePermission(m.id, perm.requestId, opt.optionId)}
                      >
                        {opt.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            ))}

            {(m.text || m.streaming) && (
              <div className="acp-msg-bubble">
                {renderMessageText(m.text, (pid, p) => host.openPlugin(pid, p))}
                {m.streaming && !m.text && (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--text-secondary)" }}>
                    <Loader2 size={13} className="spin" /> Thinking…
                  </span>
                )}
              </div>
            )}

            {m.error && (
              <div className="acp-banner err" style={{ margin: 0 }}>
                {m.error}
              </div>
            )}
          </div>
        ))}
        <div ref={messagesEndRef} />
      </div>

      {stderrLogs.length > 0 && (
        <details className="acp-logs">
          <summary>Agent stderr ({stderrLogs.length} lines)</summary>
          <pre>{stderrLogs.join("\n")}</pre>
        </details>
      )}

      <div className="acp-composer-wrap">
        <div className="acp-composer">
          <div className="acp-composer-meta">
            <label className="acp-context-toggle">
              <input
                type="checkbox"
                checked={includeContext}
                onChange={(e) => setIncludeContext(e.target.checked)}
              />
              Attach active Workshop context
            </label>
            <span>Enter to send · Shift+Enter for newline</span>
          </div>
          <div className="acp-input-row">
            <textarea
              className="acp-textarea"
              placeholder={
                connState === "connected"
                  ? `Ask ${selectedAgent === "agy" ? "Antigravity" : "OpenCode"}…`
                  : "Waiting for ACP agent connection…"
              }
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
              disabled={connState !== "connected" || sending}
            />
            {sending ? (
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleCancel}
                title="Cancel active turn (session/cancel)"
              >
                <Square size={14} /> Stop
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void handleSend()}
                disabled={connState !== "connected" || !input.trim()}
                title="Send prompt"
              >
                <Send size={14} /> Send
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
