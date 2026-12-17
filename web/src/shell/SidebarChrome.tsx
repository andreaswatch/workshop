import React, { useEffect, useRef } from "react";
import {
  ArrowLeftRight,
  Bot,
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  PanelRightClose,
  RotateCcw,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  getActiveSidebarOnSide,
  getOppositeSide,
  getSidebarSide,
  getSidebarsOnSide,
  isSidebarVisible,
  SIDEBAR_BY_ID,
  type SidebarId,
  type SidebarLayoutState,
  type SidebarSide,
} from "./sidebarLayout";

export type SidebarDropAction = "swap" | "dock-left" | "dock-right" | null;

export interface SidebarDragState {
  sidebarId: SidebarId;
  sourceSide: SidebarSide;
  clientX: number;
  clientY: number;
  activeDrop: SidebarDropAction;
}

export interface SidebarContextMenuState {
  sidebarId: SidebarId;
  x: number;
  y: number;
}

export const SidebarIcon: React.FC<{ id: SidebarId; size?: number; color?: string }> = ({
  id,
  size = 15,
  color,
}) => {
  if (id === "explorer") return <Wrench size={size} color={color} />;
  if (id === "opencode") return <Terminal size={size} color={color} />;
  return <Bot size={size} color={color} />;
};

interface SidebarDockTabsProps {
  side: SidebarSide;
  peers: SidebarId[];
  activeId: SidebarId;
  onSelect: (id: SidebarId) => void;
  onStartDrag: (id: SidebarId, e: React.PointerEvent) => void;
  onOpenContextMenu: (id: SidebarId, e: React.MouseEvent) => void;
}

/**
 * Shown at the top of a desktop sidebar when 2+ sidebars are docked on the same side.
 * Lets the user switch between docked sidebars or drag any tab back to the opposite side.
 */
export const SidebarDockTabs: React.FC<SidebarDockTabsProps> = ({
  side,
  peers,
  activeId,
  onSelect,
  onStartDrag,
  onOpenContextMenu,
}) => {
  if (peers.length <= 1) return null;

  return (
    <div
      className="ws-sidebar-dock-tabs"
      role="tablist"
      aria-label={`${side === "left" ? "Left" : "Right"} docked sidebars`}
    >
      {peers.map((peerId) => {
        const def = SIDEBAR_BY_ID[peerId];
        const isActive = peerId === activeId;
        return (
          <button
            key={peerId}
            type="button"
            role="tab"
            aria-selected={isActive}
            className={`ws-sidebar-dock-tab ${isActive ? "active" : ""}`}
            title={`${def.title} — click to switch, drag to move to ${side === "left" ? "right" : "left"}, right-click for options`}
            onClick={() => onSelect(peerId)}
            onPointerDown={(e) => onStartDrag(peerId, e)}
            onContextMenu={(e) => onOpenContextMenu(peerId, e)}
          >
            <SidebarIcon id={peerId} size={13} color={peerId === "explorer" && isActive ? "var(--accent)" : undefined} />
            <span>{def.shortTitle}</span>
          </button>
        );
      })}
    </div>
  );
};

interface SidebarDragOverlayProps {
  drag: SidebarDragState;
  layout: SidebarLayoutState;
}

/**
 * Translucent drop-zone overlay and floating drag badge displayed while dragging any sidebar.
 */
export const SidebarDragOverlay: React.FC<SidebarDragOverlayProps> = ({ drag, layout }) => {
  const draggedDef = SIDEBAR_BY_ID[drag.sidebarId];
  const targetSide = getOppositeSide(drag.sourceSide);
  const targetPeers = getSidebarsOnSide(layout, targetSide);
  const targetActive = getActiveSidebarOnSide(layout, targetSide) ?? targetPeers[0] ?? null;
  const targetActiveDef = targetActive ? SIDEBAR_BY_ID[targetActive] : null;
  const dockAction: SidebarDropAction = targetSide === "left" ? "dock-left" : "dock-right";
  const hasOpposite = targetPeers.length > 0;

  return (
    <>
      <div className="ws-sidebar-drop-layer" aria-hidden="true">
        <div className={`ws-sidebar-drop-column side-${targetSide}`}>
          {hasOpposite ? (
            <>
              <div
                data-sidebar-drop="swap"
                className={`ws-sidebar-drop-zone primary ${drag.activeDrop === "swap" ? "hovered" : ""}`}
              >
                <div className="ws-sidebar-drop-card">
                  <ArrowLeftRight size={22} />
                  <strong>Swap with {targetActiveDef?.shortTitle || "opposite sidebar"}</strong>
                  <span>
                    Move {draggedDef.shortTitle} to {targetSide} &amp; {targetActiveDef?.shortTitle} to {drag.sourceSide}
                  </span>
                </div>
              </div>
              <div
                data-sidebar-drop={dockAction}
                className={`ws-sidebar-drop-zone secondary ${drag.activeDrop === dockAction ? "hovered" : ""}`}
              >
                <div className="ws-sidebar-drop-card">
                  {targetSide === "left" ? <PanelLeft size={18} /> : <PanelRight size={18} />}
                  <strong>Dock together on {targetSide}</strong>
                  <span>Keep both as tabs on the {targetSide} side</span>
                </div>
              </div>
            </>
          ) : (
            <div
              data-sidebar-drop={dockAction}
              className={`ws-sidebar-drop-zone full ${drag.activeDrop === dockAction ? "hovered" : ""}`}
            >
              <div className="ws-sidebar-drop-card">
                {targetSide === "left" ? <PanelLeft size={22} /> : <PanelRight size={22} />}
                <strong>Move to {targetSide} sidebar</strong>
                <span>Dock {draggedDef.shortTitle} on the {targetSide} side</span>
              </div>
            </div>
          )}
        </div>
      </div>

      <div
        className="ws-sidebar-drag-ghost"
        style={{
          transform: `translate3d(${Math.round(drag.clientX + 14)}px, ${Math.round(drag.clientY + 14)}px, 0)`,
        }}
      >
        <SidebarIcon id={drag.sidebarId} size={14} color={drag.sidebarId === "explorer" ? "var(--accent)" : undefined} />
        <span>{draggedDef.shortTitle}</span>
      </div>
    </>
  );
};

interface SidebarContextMenuProps {
  menu: SidebarContextMenuState;
  layout: SidebarLayoutState;
  onClose: () => void;
  onSwapWithOpposite: (id: SidebarId) => void;
  onMoveToSide: (id: SidebarId, targetSide: SidebarSide) => void;
  onToggleSidebar: (id: SidebarId) => void;
  onResetLayout: () => void;
}

export const SidebarContextMenu: React.FC<SidebarContextMenuProps> = ({
  menu,
  layout,
  onClose,
  onSwapWithOpposite,
  onMoveToSide,
  onToggleSidebar,
  onResetLayout,
}) => {
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const side = getSidebarSide(layout, menu.sidebarId);
  const oppositeSide = getOppositeSide(side);
  const oppositePeers = getSidebarsOnSide(layout, oppositeSide);
  const oppositeActive = getActiveSidebarOnSide(layout, oppositeSide) ?? oppositePeers[0] ?? null;
  const visible = isSidebarVisible(layout, menu.sidebarId);
  const def = SIDEBAR_BY_ID[menu.sidebarId];

  const clampedX = Math.max(8, Math.min(menu.x, window.innerWidth - 250));
  const clampedY = Math.max(8, Math.min(menu.y, window.innerHeight - 210));

  return (
    <div
      ref={menuRef}
      className="ws-context-menu"
      style={{ left: clampedX, top: clampedY }}
      role="menu"
      aria-label={`${def.title} placement menu`}
    >
      <div className="ws-context-menu-title">
        <SidebarIcon id={menu.sidebarId} size={13} color={menu.sidebarId === "explorer" ? "var(--accent)" : undefined} />
        <span>{def.shortTitle}</span>
        <span className="ws-context-menu-side">{side}</span>
      </div>

      {oppositePeers.length > 0 && (
        <button
          type="button"
          className="ws-context-menu-item"
          role="menuitem"
          onClick={() => {
            onSwapWithOpposite(menu.sidebarId);
            onClose();
          }}
        >
          <ArrowLeftRight size={14} />
          <span>Swap with {oppositeActive ? SIDEBAR_BY_ID[oppositeActive].shortTitle : `${oppositeSide} sidebar`}</span>
        </button>
      )}

      <button
        type="button"
        className="ws-context-menu-item"
        role="menuitem"
        onClick={() => {
          onMoveToSide(menu.sidebarId, oppositeSide);
          onClose();
        }}
      >
        {oppositeSide === "left" ? <PanelLeft size={14} /> : <PanelRight size={14} />}
        <span>
          {oppositePeers.length > 0
            ? `Dock on ${oppositeSide} (tabs)`
            : `Move to ${oppositeSide} sidebar`}
        </span>
      </button>

      <button
        type="button"
        className="ws-context-menu-item"
        role="menuitem"
        onClick={() => {
          onToggleSidebar(menu.sidebarId);
          onClose();
        }}
      >
        {visible ? (
          side === "left" ? <PanelLeftClose size={14} /> : <PanelRightClose size={14} />
        ) : side === "left" ? (
          <PanelLeft size={14} />
        ) : (
          <PanelRight size={14} />
        )}
        <span>{visible ? "Collapse sidebar" : "Open sidebar"}</span>
      </button>

      <div className="ws-context-menu-sep" />

      <button
        type="button"
        className="ws-context-menu-item"
        role="menuitem"
        onClick={() => {
          onResetLayout();
          onClose();
        }}
      >
        <RotateCcw size={13} />
        <span>Reset sidebar layout</span>
      </button>
    </div>
  );
};
