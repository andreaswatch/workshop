import React, { useMemo } from "react";
import {
  ArrowUpRight,
  Box,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Cpu,
  File as FileIcon,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  Home,
  Image as ImageIcon,
  Layers,
  ListTree,
  Monitor,
  Package,
  Wrench,
} from "lucide-react";
import type { FsTreeNode, InventoryPayload } from "../../sdk/types";
import {
  type EntityKind,
  type ExplorerSelection,
  findTreeNode,
  isCadPath,
  isImagePath,
  isMarkdownPath,
  isYamlPath,
  OS_PREFIX,
  parentDirOf,
  type Section,
  SECTION_DEFAULT_DIRS,
  type TreeMode,
  type VirtualYamlItem,
} from "./types";

interface ExplorerTreeProps {
  treeMode: TreeMode;
  onChangeTreeMode: (mode: TreeMode) => void;
  inventory: InventoryPayload | null;
  fsTree: FsTreeNode | null;
  osTree?: FsTreeNode | null;
  osAvailable?: boolean;
  selection: ExplorerSelection;
  expandedKeys: Set<string>;
  onToggleExpand: (key: string) => void;
  onSelect: (sel: ExplorerSelection) => void;
  onFocusDir?: (dir: string | null) => void;
  bySpecFile: Map<string, VirtualYamlItem[]>;
  singleEntityBySpecFile: Map<string, { entityKind: EntityKind; id: string; name: string }>;
  projectByDir: Map<string, Record<string, any>>;
  gitChangedPaths: Set<string>;
  query: string;
  targetDir: string;
  hideFooter?: boolean;
}

function fileIconFor(path: string, isMultiYaml: boolean) {
  if (isCadPath(path)) return <Box size={13} color="var(--accent)" />;
  if (isImagePath(path)) return <ImageIcon size={13} color="#a78bfa" />;
  if (isMultiYaml) return <ListTree size={13} color="var(--accent)" />;
  if (isYamlPath(path)) return <FileCode2 size={13} color="var(--accent)" />;
  if (isMarkdownPath(path)) {
    return path.toLowerCase().endsWith("tasks.md") ? (
      <CheckSquare size={13} color="var(--green)" />
    ) : (
      <FileText size={13} color="var(--text-secondary)" />
    );
  }
  return <FileIcon size={13} color="var(--text-muted)" />;
}

function isSelectionMatch(sel: ExplorerSelection, target: ExplorerSelection): boolean {
  if (sel.kind !== target.kind) return false;
  switch (sel.kind) {
    case "section":
      return target.kind === "section" && sel.section === target.section;
    case "project":
      return target.kind === "project" && sel.projectId === target.projectId;
    case "entity":
      return target.kind === "entity" && sel.entityKind === target.entityKind && sel.id === target.id;
    case "dir":
      return target.kind === "dir" && sel.path === target.path;
    case "file":
      return target.kind === "file" && sel.path === target.path;
  }
}

function subtreeMatchesQuery(
  node: FsTreeNode,
  q: string,
  bySpecFile: Map<string, VirtualYamlItem[]>
): boolean {
  if (!q) return true;
  if (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q)) return true;
  const virtualItems = bySpecFile.get(node.path);
  if (
    virtualItems &&
    virtualItems.some(
      (it) =>
        it.id.toLowerCase().includes(q) ||
        it.name.toLowerCase().includes(q) ||
        (it.category || "").toLowerCase().includes(q)
    )
  ) {
    return true;
  }
  if (node.children) {
    return node.children.some((c) => subtreeMatchesQuery(c, q, bySpecFile));
  }
  return false;
}

export const ExplorerTree: React.FC<ExplorerTreeProps> = ({
  treeMode,
  onChangeTreeMode,
  inventory,
  fsTree,
  osTree = null,
  osAvailable = true,
  selection,
  expandedKeys,
  onToggleExpand,
  onSelect,
  onFocusDir,
  bySpecFile,
  singleEntityBySpecFile,
  projectByDir,
  gitChangedPaths,
  query,
  targetDir,
  hideFooter = false,
}) => {
  const q = query.trim().toLowerCase();

  // Group accessories and furniture by their spec_file for semantic tree
  const accessoryFiles = useMemo(() => {
    const groups = new Map<string, { specFile: string; label: string; domain: string; items: VirtualYamlItem[] }>();
    for (const [specFile, items] of bySpecFile.entries()) {
      if (!specFile.startsWith("specs/accessories/")) continue;
      const fileName = specFile.split("/").pop() || specFile;
      groups.set(specFile, {
        specFile,
        label: fileName,
        domain: items[0]?.domain || fileName.replace(/\.yaml$/, ""),
        items,
      });
    }
    return Array.from(groups.values()).sort((a, b) => a.label.localeCompare(b.label));
  }, [bySpecFile]);

  const furnitureFiles = useMemo(() => {
    const groups = new Map<string, { specFile: string; label: string; domain: string; items: VirtualYamlItem[] }>();
    for (const [specFile, items] of bySpecFile.entries()) {
      if (!specFile.startsWith("specs/furniture/")) continue;
      const fileName = specFile.split("/").pop() || specFile;
      groups.set(specFile, {
        specFile,
        label: fileName,
        domain: items[0]?.domain || fileName.replace(/\.yaml$/, ""),
        items,
      });
    }
    return Array.from(groups.values()).sort((a, b) => a.label.localeCompare(b.label));
  }, [bySpecFile]);

  const renderVirtualChildren = (specFile: string, items: VirtualYamlItem[], depth: number) => {
    const filtered = q
      ? items.filter(
          (it) =>
            it.id.toLowerCase().includes(q) ||
            it.name.toLowerCase().includes(q) ||
            (it.category || "").toLowerCase().includes(q) ||
            specFile.toLowerCase().includes(q)
        )
      : items;

    return filtered.map((it) => {
      const target: ExplorerSelection = { kind: "entity", entityKind: it.entityKind, id: it.id };
      const selected = isSelectionMatch(selection, target);
      return (
        <div
          key={`${specFile}::${it.id}`}
          className={`tree-row tree-row-virtual ${selected ? "selected" : ""}`}
          style={{ paddingLeft: 10 + depth * 14 }}
          title={`${it.id} · ${it.name}${it.lineStart ? ` (L${it.lineStart}–${it.lineEnd})` : ""}`}
          onClick={() => onSelect(target)}
        >
          <span className="tree-id-pill">{it.id}</span>
          <span className="tree-row-label">{it.name}</span>
        </div>
      );
    });
  };

  const renderFsNode = (node: FsTreeNode, depth = 0): React.ReactNode => {
    if (q && !subtreeMatchesQuery(node, q, bySpecFile)) return null;

    if (node.type === "dir") {
      const key = `fs:${node.path}`;
      const isOpen = Boolean(q) || expandedKeys.has(key);
      const proj = projectByDir.get(node.path);
      const dirTarget: ExplorerSelection = proj
        ? { kind: "project", projectId: proj.id }
        : { kind: "dir", path: node.path };
      const selected = isSelectionMatch(selection, dirTarget);

      // Synthetic roots (data "" and OS "@os") render their children without a row of their own
      if (node.path === "" || node.path === OS_PREFIX) {
        return (
          <div key={`__fs_root_${node.path || "data"}`}>
            {(node.children || []).map((child) => renderFsNode(child, 0))}
          </div>
        );
      }

      return (
        <div key={key}>
          <div
            className={`tree-row ${selected ? "selected" : ""}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            title={`${proj ? `${proj.id} · ${proj.title || proj.name}` : node.path} (right-click or ↗ to open tab)`}
            onClick={() => {
              onToggleExpand(key);
              onFocusDir?.(node.path);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              onSelect(dirTarget);
            }}
          >
            <span className="tree-chevron">
              {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </span>
            {isOpen ? <FolderOpen size={14} color="var(--accent)" /> : <Folder size={14} />}
            {proj && <span className="tree-id-pill">{proj.id}</span>}
            <span className="tree-row-label">{proj ? proj.title || proj.name : node.name}</span>
            <button
              type="button"
              className="tree-open-btn"
              title={proj ? `Open ${proj.id} overview in tab (or right-click)` : `Open /${node.path} overview in tab (or right-click)`}
              aria-label={`Open ${proj ? proj.id : node.name} in tab`}
              onClick={(e) => {
                e.stopPropagation();
                onSelect(dirTarget);
              }}
            >
              <ArrowUpRight size={13} />
            </button>
          </div>
          {isOpen && (node.children || []).map((child) => renderFsNode(child, depth + 1))}
        </div>
      );
    }

    // File node: check if it is a multi-item YAML or single-entity YAML
    const virtualItems = bySpecFile.get(node.path);
    const singleEntity = singleEntityBySpecFile.get(node.path);
    const isMultiYaml = Boolean(virtualItems && virtualItems.length > 0);
    const key = `yaml:${node.path}`;
    const isOpen = isMultiYaml && (Boolean(q) || expandedKeys.has(key));
    const isGitDirty = gitChangedPaths.has(node.path);

    const fileTarget: ExplorerSelection = singleEntity
      ? { kind: "entity", entityKind: singleEntity.entityKind, id: singleEntity.id }
      : { kind: "file", path: node.path };
    const selected = isSelectionMatch(selection, fileTarget);

    return (
      <div key={`file:${node.path}`}>
        <div
          className={`tree-row ${selected ? "selected" : ""}`}
          style={{ paddingLeft: (isMultiYaml ? 8 : 22) + depth * 14 }}
          title={isMultiYaml ? `${node.path} (right-click or ↗ to open tab)` : node.path}
          onClick={() => {
            if (isMultiYaml) {
              onToggleExpand(key);
              onFocusDir?.(parentDirOf(node.path));
            } else {
              onSelect(fileTarget);
            }
          }}
          onContextMenu={
            isMultiYaml
              ? (e) => {
                  e.preventDefault();
                  onSelect(fileTarget);
                }
              : undefined
          }
        >
          {isMultiYaml && (
            <span className="tree-chevron">
              {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </span>
          )}
          {fileIconFor(node.path, isMultiYaml)}
          {singleEntity && <span className="tree-id-pill">{singleEntity.id}</span>}
          <span className={`tree-row-label ${singleEntity ? "" : "mono"}`} style={{ fontSize: singleEntity ? 12.5 : 12 }}>
            {singleEntity ? singleEntity.name : node.name}
          </span>
          {isMultiYaml && <span className="tree-count-pill">{virtualItems!.length}</span>}
          {isGitDirty && <span className="tree-git-dot" title="Modified in Git" />}
          {isMultiYaml && (
            <button
              type="button"
              className="tree-open-btn"
              title={`Open ${node.name} in tab (or right-click)`}
              aria-label={`Open ${node.name} in tab`}
              onClick={(e) => {
                e.stopPropagation();
                onSelect(fileTarget);
              }}
            >
              <ArrowUpRight size={13} />
            </button>
          )}
        </div>
        {isMultiYaml && isOpen && renderVirtualChildren(node.path, virtualItems!, depth + 2)}
      </div>
    );
  };

  const renderSectionGroup = (
    section: Section,
    label: string,
    count: number | undefined,
    Icon: React.ComponentType<{ size?: number }>,
    children: React.ReactNode
  ) => {
    const key = `sec:${section}`;
    const isOpen = Boolean(q) || expandedKeys.has(key);
    const selected = isSelectionMatch(selection, { kind: "section", section });
    return (
      <div key={key} className="tree-section-group">
        <div
          id={`ws-tree-section-${section}`}
          className={`tree-row tree-row-section ${selected ? "selected" : ""}`}
          title={`${label} (right-click or ↗ to open overview tab)`}
          onClick={() => {
            onToggleExpand(key);
            onFocusDir?.(SECTION_DEFAULT_DIRS[section]);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            onSelect({ kind: "section", section });
          }}
        >
          <span className="tree-chevron">
            {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
          <Icon size={14} />
          <span className="tree-row-label">{label}</span>
          {count !== undefined && <span className="tree-count-pill">{count}</span>}
          <button
            type="button"
            className="tree-open-btn"
            title={`Open ${label} overview in tab (or right-click)`}
            aria-label={`Open ${label} overview in tab`}
            onClick={(e) => {
              e.stopPropagation();
              onSelect({ kind: "section", section });
            }}
          >
            <ArrowUpRight size={13} />
          </button>
        </div>
        {isOpen && <div className="tree-section-children">{children}</div>}
      </div>
    );
  };

  const extraRootChildren = useMemo(() => {
    if (!fsTree?.children) return [];
    return fsTree.children.filter((c) => c.path !== "projects" && c.path !== "specs");
  }, [fsTree]);

  const roomsAssetsNode = useMemo(() => findTreeNode(fsTree, "specs/rooms/assets"), [fsTree]);

  return (
    <div className="files-tree-pane" aria-label="Workshop Explorer">
      {/* Mode switcher: Workshop (semantic + sub-YAML) vs Files (raw data FS) vs OS (Workshop OS repo FS) */}
      <div className="tree-mode-bar">
        <div className="segmented-control" role="tablist" aria-label="Explorer tree mode">
          <button
            id="tree-mode-workshop"
            role="tab"
            aria-selected={treeMode === "workshop"}
            className={`segmented-btn ${treeMode === "workshop" ? "active" : ""}`}
            onClick={() => onChangeTreeMode("workshop")}
          >
            <Wrench size={12} />
            <span>Workshop</span>
          </button>
          <button
            id="tree-mode-files"
            role="tab"
            aria-selected={treeMode === "files"}
            className={`segmented-btn ${treeMode === "files" ? "active" : ""}`}
            onClick={() => onChangeTreeMode("files")}
          >
            <FolderTree size={12} />
            <span>Files</span>
          </button>
          {osAvailable && (
            <button
              id="tree-mode-os"
              role="tab"
              aria-selected={treeMode === "os"}
              className={`segmented-btn ${treeMode === "os" ? "active" : ""}`}
              title="Workshop OS repository files (backend, web, scripts, docs, ...)"
              onClick={() => onChangeTreeMode("os")}
            >
              <Monitor size={12} />
              <span>OS</span>
            </button>
          )}
        </div>
      </div>

      {/* Tree Content */}
      <div className="files-tree-scroll">
        {treeMode === "os" ? (
          osTree ? (
            renderFsNode(osTree)
          ) : (
            <div className="empty-state">Loading Workshop OS files...</div>
          )
        ) : treeMode === "files" ? (
          fsTree ? (
            renderFsNode(fsTree)
          ) : (
            <div className="empty-state">Loading files...</div>
          )
        ) : (
          <>
            {/* PROJECTS */}
            {renderSectionGroup(
              "projects",
              "Projects",
              inventory?.counts.projects,
              Layers,
              (inventory?.projects || [])
                .filter((p) => {
                  if (!q) return true;
                  if (JSON.stringify({ id: p.id, title: p.title, name: p.name, status: p.status }).toLowerCase().includes(q)) {
                    return true;
                  }
                  const dirNode = p.dir_path ? findTreeNode(fsTree, p.dir_path) : null;
                  return dirNode ? subtreeMatchesQuery(dirNode, q, bySpecFile) : false;
                })
                .map((p) => {
                  const dirNode = p.dir_path ? findTreeNode(fsTree, p.dir_path) : null;
                  const key = `proj:${p.id}`;
                  const isOpen = Boolean(q) || expandedKeys.has(key);
                  const target: ExplorerSelection = { kind: "project", projectId: p.id };
                  const selected = isSelectionMatch(selection, target);
                  const hasChildren = Boolean(dirNode?.children && dirNode.children.length > 0);
                  return (
                    <div key={key}>
                      <div
                        className={`tree-row ${selected ? "selected" : ""}`}
                        style={{ paddingLeft: 18 }}
                        title={
                          hasChildren
                            ? `${p.id} · ${p.title || p.name} (right-click or ↗ to open overview tab)`
                            : `${p.id} · ${p.title || p.name}`
                        }
                        onClick={() => {
                          if (hasChildren) {
                            onToggleExpand(key);
                            if (p.dir_path) onFocusDir?.(p.dir_path);
                          } else {
                            onSelect(target);
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          onSelect(target);
                        }}
                      >
                        <span className="tree-chevron">
                          {hasChildren ? (isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />) : <span style={{ width: 13 }} />}
                        </span>
                        <span className="tree-id-pill">{p.id}</span>
                        <span className="tree-row-label">{p.title || p.name}</span>
                        {hasChildren && (
                          <button
                            type="button"
                            className="tree-open-btn"
                            title={`Open ${p.id} overview in tab (or right-click)`}
                            aria-label={`Open ${p.id} overview in tab`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelect(target);
                            }}
                          >
                            <ArrowUpRight size={13} />
                          </button>
                        )}
                      </div>
                      {isOpen &&
                        dirNode?.children?.map((child) => renderFsNode(child, 2))}
                    </div>
                  );
                })
            )}

            {/* MACHINES */}
            {renderSectionGroup(
              "machines",
              "Machines",
              inventory?.counts.machines,
              Cpu,
              (inventory?.machines || [])
                .filter((m) => !q || `${m.id} ${m.name} ${m.category || ""}`.toLowerCase().includes(q))
                .map((m) => {
                  const target: ExplorerSelection = { kind: "entity", entityKind: "machine", id: m.id };
                  const selected = isSelectionMatch(selection, target);
                  const dirty = Boolean(m.spec_file && gitChangedPaths.has(m.spec_file));
                  return (
                    <div
                      key={m.id}
                      className={`tree-row ${selected ? "selected" : ""}`}
                      style={{ paddingLeft: 26 }}
                      title={`${m.id} · ${m.name}`}
                      onClick={() => onSelect(target)}
                    >
                      <span className="tree-id-pill">{m.id}</span>
                      <span className="tree-row-label">{m.name}</span>
                      {dirty && <span className="tree-git-dot" title="Modified in Git" />}
                    </div>
                  );
                })
            )}

            {/* PARTS / ACCESSORIES (Grouped by Multi-Item YAML, expandable to virtual A-xxx nodes) */}
            {renderSectionGroup(
              "accessories",
              "Parts & Tooling",
              inventory?.counts.accessories,
              Package,
              accessoryFiles
                .filter((grp) => {
                  if (!q) return true;
                  return (
                    grp.label.toLowerCase().includes(q) ||
                    grp.domain.toLowerCase().includes(q) ||
                    grp.items.some(
                      (it) =>
                        it.id.toLowerCase().includes(q) ||
                        it.name.toLowerCase().includes(q) ||
                        (it.category || "").toLowerCase().includes(q)
                    )
                  );
                })
                .map((grp) => {
                  const key = `yaml:${grp.specFile}`;
                  const isOpen = Boolean(q) || expandedKeys.has(key);
                  const target: ExplorerSelection = { kind: "file", path: grp.specFile };
                  const selected = isSelectionMatch(selection, target);
                  const dirty = gitChangedPaths.has(grp.specFile);
                  return (
                    <div key={key}>
                      <div
                        className={`tree-row ${selected ? "selected" : ""}`}
                        style={{ paddingLeft: 18 }}
                        title={`${grp.specFile} — ${grp.domain} (right-click or ↗ to open tab)`}
                        onClick={() => {
                          onToggleExpand(key);
                          onFocusDir?.(parentDirOf(grp.specFile));
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          onSelect(target);
                        }}
                      >
                        <span className="tree-chevron">
                          {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        </span>
                        <ListTree size={13} color="var(--accent)" />
                        <span className="tree-row-label mono" style={{ fontSize: 12 }}>
                          {grp.label}
                        </span>
                        <span className="tree-count-pill">{grp.items.length}</span>
                        {dirty && <span className="tree-git-dot" title="Modified in Git" />}
                        <button
                          type="button"
                          className="tree-open-btn"
                          title={`Open ${grp.label} in tab (or right-click)`}
                          aria-label={`Open ${grp.label} in tab`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelect(target);
                          }}
                        >
                          <ArrowUpRight size={13} />
                        </button>
                      </div>
                      {isOpen && renderVirtualChildren(grp.specFile, grp.items, 3)}
                    </div>
                  );
                })
            )}

            {/* FURNITURE (Expandable Multi-Item YAML -> F-xxx) */}
            {renderSectionGroup(
              "furniture",
              "Furniture",
              inventory?.counts.furniture,
              Wrench,
              furnitureFiles
                .filter((grp) => {
                  if (!q) return true;
                  return (
                    grp.label.toLowerCase().includes(q) ||
                    grp.items.some((it) => it.id.toLowerCase().includes(q) || it.name.toLowerCase().includes(q))
                  );
                })
                .map((grp) => {
                  const key = `yaml:${grp.specFile}`;
                  const isOpen = Boolean(q) || expandedKeys.has(key);
                  const target: ExplorerSelection = { kind: "file", path: grp.specFile };
                  const selected = isSelectionMatch(selection, target);
                  const dirty = gitChangedPaths.has(grp.specFile);
                  return (
                    <div key={key}>
                      <div
                        className={`tree-row ${selected ? "selected" : ""}`}
                        style={{ paddingLeft: 18 }}
                        title={`${grp.specFile} (right-click or ↗ to open tab)`}
                        onClick={() => {
                          onToggleExpand(key);
                          onFocusDir?.(parentDirOf(grp.specFile));
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          onSelect(target);
                        }}
                      >
                        <span className="tree-chevron">
                          {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        </span>
                        <ListTree size={13} color="var(--accent)" />
                        <span className="tree-row-label mono" style={{ fontSize: 12 }}>
                          {grp.label}
                        </span>
                        <span className="tree-count-pill">{grp.items.length}</span>
                        {dirty && <span className="tree-git-dot" title="Modified in Git" />}
                        <button
                          type="button"
                          className="tree-open-btn"
                          title={`Open ${grp.label} in tab (or right-click)`}
                          aria-label={`Open ${grp.label} in tab`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelect(target);
                          }}
                        >
                          <ArrowUpRight size={13} />
                        </button>
                      </div>
                      {isOpen && renderVirtualChildren(grp.specFile, grp.items, 3)}
                    </div>
                  );
                })
            )}

            {/* ROOMS */}
            {renderSectionGroup(
              "rooms",
              "Rooms",
              inventory?.counts.rooms,
              Home,
              <>
                {(inventory?.rooms || [])
                  .filter((r) => !q || `${r.id} ${r.name}`.toLowerCase().includes(q))
                  .map((r) => {
                    const target: ExplorerSelection = { kind: "entity", entityKind: "room", id: r.id };
                    const selected = isSelectionMatch(selection, target);
                    const dirty = Boolean(r.spec_file && gitChangedPaths.has(r.spec_file));
                    return (
                      <div
                        key={r.id}
                        className={`tree-row ${selected ? "selected" : ""}`}
                        style={{ paddingLeft: 26 }}
                        onClick={() => onSelect(target)}
                      >
                        <span className="tree-id-pill">{r.id}</span>
                        <span className="tree-row-label">{r.name}</span>
                        {dirty && <span className="tree-git-dot" title="Modified in Git" />}
                      </div>
                    );
                  })}
                {roomsAssetsNode && renderFsNode(roomsAssetsNode, 2)}
              </>
            )}

            {/* DATA ROOT FILES (index.yaml, README.md, other folders) */}
            {extraRootChildren.length > 0 && (
              <div className="tree-section-group" style={{ marginTop: 6, paddingTop: 6, borderTop: "1px solid var(--border-subtle)" }}>
                <div className="tree-section-caption">DATA ROOT</div>
                {extraRootChildren.map((child) => renderFsNode(child, 0))}
              </div>
            )}
          </>
        )}
      </div>

      {/* Footer showing target directory for New File / Upload */}
      {!hideFooter && (
        <div className="tree-footer">
          <span className="tree-footer-label">DIR</span>
          <code className="tree-footer-path">/{targetDir}</code>
        </div>
      )}
    </div>
  );
};
