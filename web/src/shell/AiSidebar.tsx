import React, { useMemo, useRef } from "react";
import {
  ArrowLeftRight,
  Bot,
  ExternalLink,
  GripVertical,
  MessageSquare,
  Mic,
  PanelLeftClose,
  PanelRightClose,
  RefreshCw,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import type { SidebarId, SidebarSide } from "./sidebarLayout";
import { getTheme } from "./theme";
import type { BridgeStatus } from "./useBridge";
import { attachPluginLinkInterceptor, frameDocument } from "./pluginLinks";

export type AgentSidebarId = "ai" | "opencode";

interface AgentSidebarProps {
  agentId: AgentSidebarId;
  agentsBaseUrl: string;
  opencodeBaseUrl: string;
  isMobile: boolean;
  open: boolean;
  width: number;
  side?: SidebarSide;
  draggingResizer?: boolean;
  bridgeStatus: BridgeStatus;
  activeContextLabel: string;
  voiceOpen?: boolean;
  onToggleVoice?: () => void;
  onClose: () => void;
  onMoveToOpposite?: () => void;
  onStartDrag?: (id: SidebarId, e: React.PointerEvent) => void;
  onOpenContextMenu?: (id: SidebarId, e: React.MouseEvent) => void;
  onOpenPlugin?: (pluginId: string, params?: Record<string, any>) => void;
}

const SIDE_BAR_TEXT: Record<AgentSidebarId, { title: string; shortTitle: string; frameTitle: string; reload: string; openTab: string; drag: string; aria: string }> = {
  ai: {
    title: "Antigravity",
    shortTitle: "Antigravity",
    frameTitle: "Antigravity Agent Hub",
    reload: "Reload Antigravity Hub",
    openTab: "Open Antigravity in new tab",
    drag: "Drag to move Antigravity sidebar to the other side (right-click for options)",
    aria: "Antigravity AI Sidebar",
  },
  opencode: {
    title: "OpenCode",
    shortTitle: "OpenCode",
    frameTitle: "OpenCode Agent Web UI",
    reload: "Reload OpenCode Web UI",
    openTab: "Open OpenCode in new tab",
    drag: "Drag to move OpenCode sidebar to the other side (right-click for options)",
    aria: "OpenCode AI Sidebar",
  },
};

function directBackendPort(): boolean {
  return location.port === "8090" || location.port === "8080" || location.port === "5173";
}

export const AgentSidebar: React.FC<AgentSidebarProps> = ({
  agentId,
  agentsBaseUrl,
  opencodeBaseUrl,
  isMobile,
  open,
  width,
  side = "right",
  draggingResizer = false,
  bridgeStatus,
  activeContextLabel,
  voiceOpen = false,
  onToggleVoice,
  onClose,
  onMoveToOpposite,
  onStartDrag,
  onOpenContextMenu,
  onOpenPlugin,
}) => {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const text = SIDE_BAR_TEXT[agentId];
  const theme = getTheme();

  const iframeUrl = useMemo(() => {
    if (agentId === "opencode") {
      let base = opencodeBaseUrl.trim();
      if (!base) {
        base = directBackendPort()
          ? `${location.protocol}//${location.hostname}:4401/__opencode/`
          : `${location.origin}/__opencode/`;
      }
      return base.replace(/\/?$/, "/");
    }
    let base = (agentsBaseUrl || "").trim();
    if (!base) {
      // When served behind agent_gateway.py on a single HTTPS domain (e.g. NPM),
      // prefer same-origin /__open; otherwise fall back to :4401 on LAN.
      base = directBackendPort()
        ? `${location.protocol}//${location.hostname}:4401/`
        : `${location.origin}/`;
    }
    return `${base.replace(/\/?$/, "/")}__open?hostTheme=${theme}`;
  }, [agentId, agentsBaseUrl, opencodeBaseUrl, theme]);

  const oppositeSide = side === "left" ? "right" : "left";
  const cls = isMobile
    ? `ws-ai-sidebar mobile-drawer ${open ? "open" : ""}`
    : `ws-ai-sidebar ws-sidebar side-${side} ${open ? "" : "collapsed-desktop"} ${draggingResizer ? "no-transition" : ""}`;

  const Icon = agentId === "opencode" ? Terminal : Bot;

  return (
    <aside
      id={agentId === "opencode" ? "opencode-sidebar" : "ai-sidebar"}
      className={cls}
      style={
        isMobile
          ? undefined
          : {
              width: open ? `${width}px` : "0px",
              order: side === "left" ? 10 : 30,
            }
      }
      aria-label={text.aria}
    >
      <div
        className="ws-ai-header"
        onContextMenu={!isMobile && onOpenContextMenu ? (e) => onOpenContextMenu(agentId, e) : undefined}
      >
        <div
          className={`ws-ai-title ${!isMobile ? "ws-sidebar-drag-handle" : ""}`}
          title={!isMobile ? text.drag : undefined}
          onPointerDown={!isMobile && onStartDrag ? (e) => onStartDrag(agentId, e) : undefined}
        >
          {!isMobile && <GripVertical size={13} className="ws-drag-grip" />}
          <span
            className={`ws-dot ${bridgeStatus === "online" ? "online" : bridgeStatus === "connecting" ? "connecting" : ""}`}
            title={`MCP Control Bridge: ${bridgeStatus}`}
          />
          <Icon size={15} />
          <span>{text.title}</span>
          {activeContextLabel && (
            <span className="ws-ai-context" title={`Active UI context: ${activeContextLabel}`}>
              {activeContextLabel}
            </span>
          )}
        </div>
        <div className="plugin-toolbar-group" style={{ flexWrap: "nowrap", gap: 2 }}>
          {agentId === "opencode" && onToggleVoice && (
            <button
              id="btn-toggle-voice-overlay"
              className={`btn btn-ghost btn-icon ${voiceOpen ? "active" : ""}`}
              title={voiceOpen ? "Close Voice Chat" : "Open Voice Chat"}
              aria-pressed={voiceOpen}
              onClick={onToggleVoice}
            >
              <Mic size={14} />
            </button>
          )}
          {onOpenPlugin && (
            <>
              <button
                className="btn btn-ghost btn-icon"
                title="Open embedded Open WebUI tab"
                onClick={() => onOpenPlugin("openwebui")}
              >
                <MessageSquare size={14} />
              </button>
              <button
                className="btn btn-ghost btn-icon"
                title={`Open ${text.shortTitle} in native AI Chat (ACP) tab`}
                onClick={() => onOpenPlugin("acp", { agent: agentId === "opencode" ? "opencode" : "agy" })}
              >
                <Sparkles size={14} />
              </button>
            </>
          )}
          <button
            className="btn btn-ghost btn-icon"
            title={text.reload}
            onClick={() => {
              if (iframeRef.current) iframeRef.current.src = iframeUrl;
            }}
          >
            <RefreshCw size={14} />
          </button>
          <a
            className="btn btn-ghost btn-icon"
            href={iframeUrl}
            target="_blank"
            rel="noopener noreferrer"
            title={text.openTab}
          >
            <ExternalLink size={14} />
          </a>
          {!isMobile && onMoveToOpposite && (
            <button
              id={agentId === "opencode" ? "btn-move-opencode-sidebar" : "btn-move-ai-sidebar"}
              className="btn btn-ghost btn-icon"
              title={`Move ${text.shortTitle} sidebar to ${oppositeSide}`}
              onClick={onMoveToOpposite}
            >
              <ArrowLeftRight size={13} />
            </button>
          )}
          <button
            id={agentId === "opencode" ? "btn-close-opencode-sidebar" : "btn-close-ai-sidebar"}
            className="btn btn-ghost btn-icon"
            title={isMobile ? "Back to workspace" : "Collapse sidebar"}
            onClick={onClose}
          >
            {isMobile ? <X size={16} /> : side === "left" ? <PanelLeftClose size={15} /> : <PanelRightClose size={15} />}
          </button>
        </div>
      </div>

      <div className="ws-ai-frame-wrap">
        <iframe
          ref={iframeRef}
          src={iframeUrl}
          className="ws-ai-iframe"
          title={text.frameTitle}
          allow="clipboard-read; clipboard-write; microphone"
          onLoad={() => {
            if (onOpenPlugin) attachPluginLinkInterceptor(frameDocument(iframeRef.current), onOpenPlugin);
          }}
        />
      </div>
    </aside>
  );
};
