import React, { useRef } from "react";
import {
  ArrowLeftRight,
  FilePlus2,
  FolderPlus,
  GitBranch,
  GripVertical,
  PanelLeftClose,
  PanelRightClose,
  RefreshCw,
  Search,
  Upload,
  Wrench,
} from "lucide-react";
import type { SidebarId, SidebarSide } from "../../shell/sidebarLayout";
import { ExplorerTree } from "./ExplorerTree";
import { useWorkshop } from "./WorkshopContext";

interface WorkshopSidebarProps {
  isMobile: boolean;
  open: boolean;
  width: number;
  side?: SidebarSide;
  draggingResizer?: boolean;
  onCollapse: () => void;
  onMoveToOpposite?: () => void;
  onStartDrag?: (id: SidebarId, e: React.PointerEvent) => void;
  onOpenContextMenu?: (id: SidebarId, e: React.MouseEvent) => void;
}

/**
 * Persistent Workshop browser sidebar (can dock on either the left or right side on desktop).
 * Houses search, file/folder/upload creation, Workshop/Files explorer tree, and Git status.
 */
export const WorkshopSidebar: React.FC<WorkshopSidebarProps> = ({
  isMobile,
  open,
  width,
  side = "left",
  draggingResizer = false,
  onCollapse,
  onMoveToOpposite,
  onStartDrag,
  onOpenContextMenu,
}) => {
  const {
    inventory,
    fsTree,
    osTree,
    osAvailable,
    gitStatus,
    warnings,
    treeMode,
    setTreeMode,
    query,
    setQuery,
    expandedKeys,
    toggleExpand,
    activeSelection,
    targetDir,
    setFocusedDir,
    bySpecFile,
    singleEntityBySpecFile,
    projectByDir,
    gitChangedPaths,
    loadAll,
    openSelection,
    createFile,
    createFolder,
    uploadFile,
    openGitModal,
  } = useWorkshop();

  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  const handleUploadChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    await uploadFile(file);
  };

  const oppositeSide = side === "left" ? "right" : "left";
  const cls = isMobile
    ? "ws-left-sidebar ws-sidebar mobile-explorer"
    : `ws-left-sidebar ws-sidebar side-${side} ${open ? "" : "collapsed-desktop"} ${draggingResizer ? "no-transition" : ""}`;

  return (
    <aside
      id="workshop-sidebar"
      className={cls}
      style={
        isMobile
          ? undefined
          : {
              width: open ? `${width}px` : "0px",
              order: side === "left" ? 10 : 30,
            }
      }
      aria-label="Workshop Explorer Sidebar"
    >
      {/* Sidebar Header (36px height on desktop to align with Dockview tab bar & sibling sidebar) */}
      <div
        className="ws-sidebar-header"
        onContextMenu={!isMobile && onOpenContextMenu ? (e) => onOpenContextMenu("explorer", e) : undefined}
      >
        <div
          className={`ws-sidebar-title ${!isMobile ? "ws-sidebar-drag-handle" : ""}`}
          title={!isMobile ? "Drag to move Workshop sidebar to the other side (right-click for options)" : undefined}
          onPointerDown={!isMobile && onStartDrag ? (e) => onStartDrag("explorer", e) : undefined}
        >
          {!isMobile && <GripVertical size={13} className="ws-drag-grip" />}
          <Wrench size={14} color="var(--accent)" />
          <span>Workshop</span>
        </div>
        <div className="ws-sidebar-actions">
          <button
            className="btn btn-ghost btn-icon"
            title={`New file in /${targetDir}`}
            onClick={createFile}
          >
            <FilePlus2 size={14} />
          </button>
          <button
            className="btn btn-ghost btn-icon"
            title={`New folder in /${targetDir}`}
            onClick={createFolder}
          >
            <FolderPlus size={14} />
          </button>
          <button
            className="btn btn-ghost btn-icon"
            title={`Upload file into /${targetDir}`}
            onClick={() => uploadInputRef.current?.click()}
          >
            <Upload size={14} />
          </button>
          <input ref={uploadInputRef} type="file" style={{ display: "none" }} onChange={handleUploadChange} />
          <button
            className="btn btn-ghost btn-icon"
            title="Reload inventory & files"
            onClick={loadAll}
          >
            <RefreshCw size={13} />
          </button>
          {!isMobile && onMoveToOpposite && (
            <button
              id="btn-move-explorer-sidebar"
              className="btn btn-ghost btn-icon"
              title={`Move Workshop sidebar to ${oppositeSide}`}
              onClick={onMoveToOpposite}
            >
              <ArrowLeftRight size={13} />
            </button>
          )}
          {!isMobile && (
            <button
              id="btn-close-explorer-sidebar"
              className="btn btn-ghost btn-icon"
              title="Collapse Workshop sidebar"
              onClick={onCollapse}
            >
              {side === "left" ? <PanelLeftClose size={15} /> : <PanelRightClose size={15} />}
            </button>
          )}
        </div>
      </div>

      {/* Search Bar */}
      <div className="ws-sidebar-search">
        <Search size={13} className="ws-sidebar-search-icon" />
        <input
          id="ws-search-input"
          className="input ws-sidebar-search-input"
          type="search"
          placeholder="Search ID, name, specs, files..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {/* Workshop / Files Tree */}
      <ExplorerTree
        treeMode={treeMode}
        onChangeTreeMode={setTreeMode}
        inventory={inventory}
        fsTree={fsTree}
        osTree={osTree}
        osAvailable={osAvailable}
        selection={activeSelection}
        expandedKeys={expandedKeys}
        onToggleExpand={toggleExpand}
        onSelect={(sel) => openSelection(sel)}
        onFocusDir={setFocusedDir}
        bySpecFile={bySpecFile}
        singleEntityBySpecFile={singleEntityBySpecFile}
        projectByDir={projectByDir}
        gitChangedPaths={gitChangedPaths}
        query={query}
        targetDir={targetDir}
        hideFooter
      />

      {/* Non-fatal subsystem failures, surfaced instead of silently missing features */}
      {warnings.length > 0 && (
        <div
          style={{
            margin: "0 10px 8px",
            padding: "8px 10px",
            borderRadius: 8,
            background: "var(--amber-soft)",
            border: "1px solid var(--amber)",
            color: "var(--text-secondary)",
            fontSize: 11,
            lineHeight: 1.5,
            display: "flex",
            flexDirection: "column",
            gap: 4,
          }}
        >
          {warnings.map((w) => (
            <div key={w} style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
              <span style={{ color: "var(--amber)", lineHeight: "16px" }}>!</span>
              <span>{w}</span>
            </div>
          ))}
          <button className="btn btn-ghost" style={{ alignSelf: "flex-start", padding: "2px 8px" }} onClick={() => loadAll()}>
            <span style={{ fontSize: 11 }}>Retry</span>
          </button>
        </div>
      )}

      {/* Footer: Target directory + Git status button */}
      <div className="tree-footer">
        <span className="tree-footer-label">DIR</span>
        <code className="tree-footer-path" title={`/${targetDir}`}>
          /{targetDir}
        </code>
        {gitStatus?.is_git && (
          <button
            id="btn-git-status"
            className={`btn ws-git-pill ${gitStatus.clean ? "" : "badge-warn"}`}
            onClick={openGitModal}
            title="Inspect Git status and commit changes in workshop-data"
          >
            <GitBranch size={12} />
            <span>{gitStatus.branch || "git"}</span>
            {!gitStatus.clean && <span className="mono">({gitStatus.changes.length})</span>}
          </button>
        )}
      </div>
    </aside>
  );
};
