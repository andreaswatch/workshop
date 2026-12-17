import React, { useMemo, useRef } from "react";
import {
  ArrowLeftRight,
  Bot,
  ExternalLink,
  GripVertical,
  PanelLeftClose,
  PanelRightClose,
  RefreshCw,
  X,
} from "lucide-react";
import { SidebarDockTabs } from "./SidebarChrome";
import type { SidebarId, SidebarSide } from "./sidebarLayout";
import type { BridgeStatus } from "./useBridge";

interface AiSidebarProps {
  agentsBaseUrl: string;
  isMobile: boolean;
  open: boolean;
  width: number;
  side?: SidebarSide;
  dockPeers?: SidebarId[];
  hasOppositeSidebar?: boolean;
  draggingResizer?: boolean;
  bridgeStatus: BridgeStatus;
  activeContextLabel: string;
  onClose: () => void;
  onSelectDockTab?: (id: SidebarId) => void;
  onSwapWithOpposite?: () => void;
  onMoveToOpposite?: () => void;
  onStartDrag?: (id: SidebarId, e: React.PointerEvent) => void;
  onOpenContextMenu?: (id: SidebarId, e: React.MouseEvent) => void;
}

export const AiSidebar: React.FC<AiSidebarProps> = ({
  agentsBaseUrl,
  isMobile,
  open,
  width,
  side = "right",
  dockPeers = ["ai"],
  hasOppositeSidebar = true,
  draggingResizer = false,
  bridgeStatus,
  activeContextLabel,
  onClose,
  onSelectDockTab,
  onSwapWithOpposite,
  onMoveToOpposite,
  onStartDrag,
  onOpenContextMenu,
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

  const oppositeSide = side === "left" ? "right" : "left";
  const cls = isMobile
    ? `ws-ai-sidebar mobile-drawer ${open ? "open" : ""}`
    : `ws-ai-sidebar ws-sidebar side-${side} ${open ? "" : "collapsed-desktop"} ${draggingResizer ? "no-transition" : ""}`;

  return (
    <aside
      id="ai-sidebar"
      className={cls}
      style={
        isMobile
          ? undefined
          : {
              width: open ? `${width}px` : "0px",
              order: side === "left" ? 10 : 30,
            }
      }
      aria-label="Antigravity AI Sidebar"
    >
      {!isMobile && onSelectDockTab && onStartDrag && onOpenContextMenu && (
        <SidebarDockTabs
          side={side}
          peers={dockPeers}
          activeId="ai"
          onSelect={onSelectDockTab}
          onStartDrag={onStartDrag}
          onOpenContextMenu={onOpenContextMenu}
        />
      )}

      <div
        className="ws-ai-header"
        onContextMenu={!isMobile && onOpenContextMenu ? (e) => onOpenContextMenu("ai", e) : undefined}
      >
        <div
          className={`ws-ai-title ${!isMobile ? "ws-sidebar-drag-handle" : ""}`}
          title={!isMobile ? "Drag to swap or move Antigravity sidebar to the other side (right-click for options)" : undefined}
          onPointerDown={!isMobile && onStartDrag ? (e) => onStartDrag("ai", e) : undefined}
        >
          {!isMobile && <GripVertical size={13} className="ws-drag-grip" />}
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
        <div className="plugin-toolbar-group" style={{ flexWrap: "nowrap", gap: 2 }}>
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
          {!isMobile && (onSwapWithOpposite || onMoveToOpposite) && (
            <button
              id="btn-move-ai-sidebar"
              className="btn btn-ghost btn-icon"
              title={
                hasOppositeSidebar
                  ? `Swap with ${oppositeSide} sidebar (Shift+click to dock together on ${oppositeSide})`
                  : `Move Antigravity sidebar to ${oppositeSide}`
              }
              onClick={(e) => {
                if (e.shiftKey && onMoveToOpposite) {
                  onMoveToOpposite();
                } else if (onSwapWithOpposite) {
                  onSwapWithOpposite();
                } else if (onMoveToOpposite) {
                  onMoveToOpposite();
                }
              }}
            >
              <ArrowLeftRight size={13} />
            </button>
          )}
          <button
            id="btn-close-ai-sidebar"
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
          src={hubUrl}
          className="ws-ai-iframe"
          title="Antigravity Agent Hub"
          allow="clipboard-read; clipboard-write; microphone"
        />
      </div>
    </aside>
  );
};
