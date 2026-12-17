import React, { useMemo, useRef } from "react";
import { Bot, ExternalLink, PanelRightClose, RefreshCw, X } from "lucide-react";
import type { BridgeStatus } from "./useBridge";

interface AiSidebarProps {
  agentsBaseUrl: string;
  isMobile: boolean;
  open: boolean;
  width: number;
  draggingResizer?: boolean;
  bridgeStatus: BridgeStatus;
  activeContextLabel: string;
  onClose: () => void;
}

export const AiSidebar: React.FC<AiSidebarProps> = ({
  agentsBaseUrl,
  isMobile,
  open,
  width,
  draggingResizer = false,
  bridgeStatus,
  activeContextLabel,
  onClose,
}) => {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const hubUrl = useMemo(() => {
    let base = (agentsBaseUrl || "").trim();
    if (!base) {
      // When served behind agent_gateway.py on a single HTTPS domain (e.g. NPM),
      // prefer same-origin /__open; otherwise fall back to :4401 on LAN.
      const isDirectBackendPort = location.port === "8090" || location.port === "8080" || location.port === "5173";
      base = isDirectBackendPort
        ? `${location.protocol}//${location.hostname}:4401/`
        : `${location.origin}/`;
    }
    return base.replace(/\/?$/, "/") + "__open";
  }, [agentsBaseUrl]);

  const cls = isMobile
    ? `ws-ai-sidebar mobile-drawer ${open ? "open" : ""}`
    : `ws-ai-sidebar ${open ? "" : "collapsed-desktop"} ${draggingResizer ? "no-transition" : ""}`;

  return (
    <aside
      id="ai-sidebar"
      className={cls}
      style={isMobile ? undefined : { width: open ? `${width}px` : "0px" }}
      aria-label="Antigravity AI Sidebar"
    >
      <div className="ws-ai-header">
        <div className="ws-ai-title">
          <span
            className={`ws-dot ${bridgeStatus === "online" ? "online" : bridgeStatus === "connecting" ? "connecting" : ""}`}
            title={`MCP Control Bridge: ${bridgeStatus}`}
          />
          <Bot size={15} />
          <span>Antigravity</span>
          {activeContextLabel && (
            <span className="ws-ai-context" title={`Active UI context: ${activeContextLabel}`}>
              {activeContextLabel}
            </span>
          )}
        </div>
        <div className="plugin-toolbar-group">
          <button
            className="btn btn-ghost btn-icon"
            title="Reload Antigravity Hub"
            onClick={() => {
              if (iframeRef.current) iframeRef.current.src = hubUrl;
            }}
          >
            <RefreshCw size={14} />
          </button>
          <a
            className="btn btn-ghost btn-icon"
            href={hubUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Open Antigravity in new tab"
          >
            <ExternalLink size={14} />
          </a>
          <button
            id="btn-close-ai-sidebar"
            className="btn btn-ghost btn-icon"
            title={isMobile ? "Back to workspace" : "Collapse sidebar"}
            onClick={onClose}
          >
            {isMobile ? <X size={16} /> : <PanelRightClose size={15} />}
          </button>
        </div>
      </div>

      <div className="ws-ai-frame-wrap">
        <iframe
          ref={iframeRef}
          src={hubUrl}
          className="ws-ai-iframe"
          title="Antigravity Agent Hub"
          allow="clipboard-read; clipboard-write; microphone"
        />
      </div>
    </aside>
  );
};
