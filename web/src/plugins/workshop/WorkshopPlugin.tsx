import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Box,
  Download,
  Eye,
  FileCode2,
  Save,
  Scissors,
  Trash2,
} from "lucide-react";
import { hostApi } from "../../sdk/hostApi";
import type { FsReadResult, PluginProps } from "../../sdk/types";
import { type BreadcrumbItem, EditorBreadcrumbBar } from "../../shell/EditorBreadcrumbBar";
import { CodeEditor, type LineRange } from "./CodeEditor";
import {
  DirectoryView,
  EntityDetailView,
  FileRichPreview,
  ProjectDetailView,
  SectionOverview,
  YamlCollectionView,
} from "./StructuredViews";
import { useWorkshop } from "./WorkshopContext";
import {
  defaultTitleForSelection,
  type EntityKind,
  type ExplorerSelection,
  findTreeNode,
  fsSegmentLabel,
  isCadPath,
  isMarkdownPath,
  isOsPath,
  parseMarkdownTasks,
  type Section,
  SECTION_LABELS,
  sliceLines,
  spliceLines,
  type ViewMode,
} from "./types";

function resolveInitialSelection(params: Record<string, any>): ExplorerSelection {
  if (params?.selection && typeof params.selection === "object" && params.selection.kind) {
    return params.selection as ExplorerSelection;
  }
  if (params?.filePath) {
    return { kind: "file", path: String(params.filePath).replace(/^\/+/, "") };
  }
  if (params?.dirPath) {
    return { kind: "dir", path: String(params.dirPath).replace(/^\/+|\/+$/g, "") };
  }
  return { kind: "section", section: "projects" };
}

/**
 * Pure Workshop Editor Tab (rendered inside the center Dockview tab area, just like SolidCraft).
 * The left Workshop/Files browser lives in WorkshopSidebar; this tab renders the contextual
 * Breadcrumb Bar at the very top followed by the structured view or CodeMirror editor.
 */
export const WorkshopPlugin: React.FC<PluginProps> = ({ host, panelId, params }) => {
  const {
    inventory,
    fsTree,
    osTree,
    loading,
    error,
    query,
    bySpecFile,
    singleEntityBySpecFile,
    projectByDir,
    loadAll,
    openSelection,
    openItemById,
    openFilePath,
    toggleTaskInFile,
    registerEditorHandle,
    notifyFileSavedAcrossTabs,
  } = useWorkshop();

  const [selection, setSelection] = useState<ExplorerSelection>(() => resolveInitialSelection(params));
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    if (params?.viewMode && ["view", "item-yaml", "source"].includes(params.viewMode)) {
      return params.viewMode as ViewMode;
    }
    if (params?.edit) return "source";
    const initial = resolveInitialSelection(params);
    if (initial.kind === "file") {
      if (bySpecFile.has(initial.path)) return "view";
      if (isMarkdownPath(initial.path) && initial.path.toLowerCase().endsWith("tasks.md")) return "view";
      return "source";
    }
    return "view";
  });

  const [statusFilter, setStatusFilter] = useState("all");
  const [domainFilter, setDomainFilter] = useState("all");

  // Active file & editor draft state (persisted in RAM across tab switches)
  const [activeFile, setActiveFile] = useState<FsReadResult | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [draftContent, setDraftContent] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  // Live Moonraker telemetry
  const [liveTelemetry, setLiveTelemetry] = useState<{
    loading: boolean;
    online?: boolean;
    live?: any;
    error?: string;
  } | null>(null);

  const userSwitchedViewModeRef = useRef(Boolean(params?.viewMode || params?.edit));
  const activeFileRef = useRef<FsReadResult | null>(null);
  const draftRef = useRef("");
  const dirtyRef = useRef(false);
  const viewModeRef = useRef<ViewMode>(viewMode);

  activeFileRef.current = activeFile;
  draftRef.current = draftContent;
  dirtyRef.current = dirty;
  viewModeRef.current = viewMode;

  // If inventory finished loading after mount and this tab opened a multi-item YAML without explicit mode,
  // default to the rich Items collection view.
  useEffect(() => {
    if (
      !userSwitchedViewModeRef.current &&
      !dirtyRef.current &&
      selection.kind === "file" &&
      bySpecFile.has(selection.path) &&
      viewMode === "source"
    ) {
      setViewMode("view");
    }
  }, [selection, bySpecFile, viewMode]);

  // If a raw filePath param points to a single-entity spec file and inventory finishes loading, normalize cleanly
  useEffect(() => {
    if (selection.kind === "file") {
      const single = singleEntityBySpecFile.get(selection.path);
      if (single) {
        setSelection({ kind: "entity", entityKind: single.entityKind, id: single.id });
      }
    }
  }, [selection, singleEntityBySpecFile]);

  // Resolve current entity or project object from shared inventory
  const selectedProject = useMemo(() => {
    if (selection.kind !== "project" || !inventory) return null;
    return inventory.projects.find((p) => p.id === selection.projectId) || null;
  }, [selection, inventory]);

  const selectedEntity = useMemo(() => {
    if (selection.kind !== "entity" || !inventory) return null;
    switch (selection.entityKind) {
      case "machine":
        return inventory.machines.find((m) => m.id === selection.id) || null;
      case "accessory":
        return inventory.accessories.find((a) => a.id === selection.id) || null;
      case "furniture":
        return (inventory.furniture || []).find((f) => f.id === selection.id) || null;
      case "room":
        return (inventory.rooms || []).find((r) => r.id === selection.id) || null;
    }
  }, [selection, inventory]);

  // Backing file path for the current tab (if any)
  const backingFilePath = useMemo<string | null>(() => {
    if (selection.kind === "file") return selection.path;
    if (selection.kind === "entity") return selectedEntity?.spec_file || null;
    return null;
  }, [selection, selectedEntity]);

  // Line range when viewing an entity inside a multi-item YAML
  const activeEntityLineRange = useMemo<LineRange | null>(() => {
    if (selection.kind !== "entity" || !selectedEntity) return null;
    const s = selectedEntity.line_start;
    const e = selectedEntity.line_end;
    if (typeof s === "number" && typeof e === "number" && s >= 1 && e >= s) {
      return { start: s, end: e };
    }
    return null;
  }, [selection, selectedEntity]);

  const activeEntityRangeRef = useRef<LineRange | null>(null);
  activeEntityRangeRef.current = activeEntityLineRange;

  // Derive exact editor baseline synchronously so CodeMirror always mounts with the right slice/full content
  const editorBaselineContent = useMemo(() => {
    if (!activeFile || activeFile.binary || activeFile.content === null) return "";
    if (viewMode === "item-yaml" && activeEntityLineRange) {
      return sliceLines(activeFile.content, activeEntityLineRange.start, activeEntityLineRange.end);
    }
    return activeFile.content;
  }, [activeFile, viewMode, activeEntityLineRange]);

  const loadBackingFile = useCallback(
    async (path: string) => {
      setFileLoading(true);
      try {
        const res = await hostApi.fs.read(path);
        setActiveFile(res);
        setDirty(false);
      } catch (err: any) {
        host.notify(`Failed to read '${path}': ${err.message}`, "error");
        setActiveFile(null);
      } finally {
        setFileLoading(false);
      }
    },
    [host]
  );

  // Fetch live Moonraker telemetry when displaying a Moonraker-enabled machine
  const fetchLiveForMachine = useCallback(async (machineId: string) => {
    setLiveTelemetry({ loading: true });
    try {
      const res = await hostApi.fetchSnapmakerLive(machineId);
      setLiveTelemetry({ loading: false, ...res });
    } catch (err: any) {
      setLiveTelemetry({ loading: false, online: false, error: err?.message });
    }
  }, []);

  useEffect(() => {
    if (selection.kind === "entity" && selection.entityKind === "machine" && selectedEntity) {
      const hasMoonraker = Boolean(
        selectedEntity.details?.network?.moonraker_api || selectedEntity.details?.network?.live_query_script
      );
      if (hasMoonraker) {
        fetchLiveForMachine(selectedEntity.id);
        return;
      }
    }
    setLiveTelemetry(null);
  }, [selection, selectedEntity, fetchLiveForMachine]);

  // Synchronize file loading when backingFilePath or viewMode changes
  useEffect(() => {
    if (!backingFilePath) {
      setActiveFile(null);
      setDraftContent("");
      setDirty(false);
      return;
    }
    if (selection.kind === "file" || viewMode === "source" || viewMode === "item-yaml") {
      if (activeFileRef.current?.path !== backingFilePath) {
        loadBackingFile(backingFilePath);
      }
    }
  }, [backingFilePath, selection.kind, viewMode, loadBackingFile]);

  // Keep draftContent synced whenever the derived editor baseline changes
  useEffect(() => {
    setDraftContent(editorBaselineContent);
    setDirty(false);
  }, [editorBaselineContent]);

  // Update tab title & AI context metadata
  useEffect(() => {
    const baseTitle = defaultTitleForSelection(selection, inventory);
    const title = dirty ? `● ${baseTitle}` : baseTitle;

    if (selection.kind === "file") {
      host.setContextMeta(panelId, {
        title,
        filePath: selection.path,
        summary: selection.path,
      });
    } else if (selection.kind === "entity") {
      host.setContextMeta(panelId, {
        title,
        filePath: selectedEntity?.spec_file || undefined,
        summary: selectedEntity ? `${selectedEntity.id} · ${selectedEntity.name}` : selection.id,
      });
    } else if (selection.kind === "project") {
      host.setContextMeta(panelId, {
        title,
        filePath: selectedProject?.dir_path ? `${selectedProject.dir_path}/project.yaml` : undefined,
        summary: `Project ${selection.projectId}`,
      });
    } else if (selection.kind === "dir") {
      host.setContextMeta(panelId, {
        title,
        filePath: undefined,
        summary: `/${selection.path}`,
      });
    } else {
      host.setContextMeta(panelId, {
        title,
        filePath: undefined,
        summary: `Workshop · ${SECTION_LABELS[selection.section]}`,
      });
    }
  }, [host, panelId, selection, inventory, selectedEntity, selectedProject, dirty]);

  const confirmDiscardIfDirty = useCallback((): boolean => {
    if (!dirtyRef.current) return true;
    return window.confirm("You have unsaved changes in this tab. Discard them?");
  }, []);

  const handleSwitchViewMode = useCallback(
    (nextMode: ViewMode) => {
      if (nextMode === viewModeRef.current) return;
      if (!confirmDiscardIfDirty()) return;
      userSwitchedViewModeRef.current = true;
      setDirty(false);
      setViewMode(nextMode);
    },
    [confirmDiscardIfDirty]
  );

  // Save active file (supports both full-file and focused Item YAML splicing)
  const saveActiveFile = useCallback(
    async (force = false): Promise<{ ok: boolean; path?: string; etag?: string; error?: string }> => {
      const f = activeFileRef.current;
      if (!f || f.binary || f.content === null) {
        return { ok: false, error: "No editable file open" };
      }

      const mode = viewModeRef.current;
      const range = activeEntityRangeRef.current;
      const nextFullContent =
        mode === "item-yaml" && range
          ? spliceLines(f.content, range.start, range.end, draftRef.current)
          : draftRef.current;

      setSaving(true);
      try {
        const res = await hostApi.fs.write(f.path, nextFullContent, force ? undefined : f.etag);
        setActiveFile((prev) =>
          prev ? { ...prev, etag: res.etag, mtime: res.mtime, size: res.size, content: nextFullContent } : prev
        );
        setDirty(false);
        notifyFileSavedAcrossTabs(panelId, f.path, nextFullContent, {
          etag: res.etag,
          mtime: res.mtime,
          size: res.size,
        });
        host.notify(mode === "item-yaml" ? `Saved item in ${f.path}` : `Saved ${f.path}`, "success");
        await loadAll();
        return { ok: true, path: f.path, etag: res.etag };
      } catch (err: any) {
        if (String(err.message).includes("etag") && !force) {
          if (window.confirm(`'${f.path}' was changed on disk. Overwrite anyway?`)) {
            return await saveActiveFile(true);
          }
        } else {
          host.notify(`Save failed: ${err.message}`, "error");
        }
        return { ok: false, error: err.message };
      } finally {
        setSaving(false);
      }
    },
    [host, loadAll, notifyFileSavedAcrossTabs, panelId]
  );

  const handleDeleteActiveFile = async () => {
    if (!activeFile) return;
    if (
      !window.confirm(
        `Delete '${activeFile.path}' from ${isOsPath(activeFile.path) ? "the Workshop OS repository" : "workshop-data"}?`
      )
    )
      return;
    try {
      await hostApi.fs.remove(activeFile.path);
      host.notify(`Deleted ${activeFile.path}`, "warning");
      setActiveFile(null);
      setDirty(false);
      await loadAll();
      host.closePanel(panelId);
    } catch (err: any) {
      host.notify(`Delete failed: ${err.message}`, "error");
    }
  };

  // Subscribe to external filesystem changes for this tab's file
  useEffect(() => {
    return host.subscribeFsChange((ev) => {
      if (activeFileRef.current && ev.path === activeFileRef.current.path && !dirtyRef.current) {
        loadBackingFile(ev.path);
      }
    });
  }, [host, loadBackingFile]);

  // Register imperative handle with WorkshopContext so MCP / cross-tab saves work seamlessly
  useEffect(() => {
    return registerEditorHandle(panelId, {
      save: saveActiveFile,
      reload: async () => {
        if (!activeFileRef.current) throw new Error("No file open in this tab");
        await loadBackingFile(activeFileRef.current.path);
        return { ok: true, path: activeFileRef.current.path };
      },
      setViewMode: handleSwitchViewMode,
      setFilter: ({ status, domain }) => {
        if (status !== undefined) setStatusFilter(status);
        if (domain !== undefined) setDomainFilter(domain);
      },
      notifyFileSaved: (path, nextContent, meta) => {
        if (activeFileRef.current?.path === path && !dirtyRef.current) {
          setActiveFile((prev) =>
            prev ? { ...prev, content: nextContent, etag: meta.etag, mtime: meta.mtime, size: meta.size } : prev
          );
        }
      },
    });
  }, [panelId, registerEditorHandle, saveActiveFile, loadBackingFile, handleSwitchViewMode]);

  // Determine available view modes for this tab
  const multiYamlItemsForSelectedFile = selection.kind === "file" ? bySpecFile.get(selection.path) || null : null;

  const isMarkdownChecklistFile =
    selection.kind === "file" &&
    activeFile &&
    !activeFile.binary &&
    isMarkdownPath(activeFile.path) &&
    parseMarkdownTasks(activeFile.content || "").length > 0;

  const canShowRichView =
    selection.kind === "entity" || Boolean(multiYamlItemsForSelectedFile) || Boolean(isMarkdownChecklistFile);

  const canEditItemSlice = Boolean(selection.kind === "entity" && activeEntityLineRange && backingFilePath);
  const canEditFullFile = Boolean(
    backingFilePath && (selection.kind === "entity" || (selection.kind === "file" && activeFile && !activeFile.binary))
  );

  const isEditingInCodeMirror = Boolean(
    activeFile && !activeFile.binary && (viewMode === "source" || viewMode === "item-yaml")
  );

  // Build clickable breadcrumbs shown at the very top of this editor tab
  const breadcrumbs = useMemo<BreadcrumbItem[]>(() => {
    const crumbs: BreadcrumbItem[] = [];
    if (selection.kind === "section") {
      crumbs.push({ label: SECTION_LABELS[selection.section] });
    } else if (selection.kind === "project") {
      crumbs.push({
        label: "Projects",
        onClick: () => openSelection({ kind: "section", section: "projects" }),
      });
      crumbs.push({
        label: selectedProject
          ? `${selectedProject.id} · ${selectedProject.title || selectedProject.name}`
          : selection.projectId,
      });
    } else if (selection.kind === "entity") {
      const sec: Section =
        selection.entityKind === "machine"
          ? "machines"
          : selection.entityKind === "accessory"
            ? "accessories"
            : selection.entityKind === "furniture"
              ? "furniture"
              : "rooms";
      crumbs.push({
        label: SECTION_LABELS[sec],
        onClick: () => openSelection({ kind: "section", section: sec }),
      });
      if (selectedEntity?.spec_file && bySpecFile.has(selectedEntity.spec_file)) {
        const sf = selectedEntity.spec_file;
        crumbs.push({
          label: sf.split("/").pop() || sf,
          onClick: () => openSelection({ kind: "file", path: sf }),
        });
      }
      crumbs.push({
        label: selectedEntity ? `${selectedEntity.id} · ${selectedEntity.name}` : selection.id,
      });
    } else if (selection.kind === "dir") {
      const osDir = isOsPath(selection.path);
      crumbs.push({
        label: osDir ? "Workshop OS" : "workshop-data",
        onClick: selection.path
          ? () => openSelection({ kind: "dir", path: osDir ? "@os" : "" })
          : undefined,
      });
      const parts = selection.path ? selection.path.split("/") : [];
      let acc = "";
      parts.forEach((p, idx) => {
        acc = acc ? `${acc}/${p}` : p;
        const targetPath = acc;
        // The leading "@os" segment is already represented by the root crumb above
        if (osDir && idx === 0) return;
        crumbs.push({
          label: fsSegmentLabel(p),
          onClick: idx < parts.length - 1 ? () => openSelection({ kind: "dir", path: targetPath }) : undefined,
        });
      });
    } else if (selection.kind === "file") {
      const parts = selection.path.split("/");
      let acc = "";
      parts.forEach((p, idx) => {
        acc = acc ? `${acc}/${p}` : p;
        const targetPath = acc;
        if (idx < parts.length - 1) {
          const proj = projectByDir.get(targetPath);
          crumbs.push({
            label: proj ? proj.id : fsSegmentLabel(p),
            onClick: () =>
              proj
                ? openSelection({ kind: "project", projectId: proj.id })
                : openSelection({ kind: "dir", path: targetPath }),
          });
        } else {
          crumbs.push({ label: p });
        }
      });
    }
    return crumbs;
  }, [selection, selectedProject, selectedEntity, bySpecFile, projectByDir, openSelection]);

  const selectedDirNode = useMemo(() => {
    if (selection.kind !== "dir") return null;
    return isOsPath(selection.path)
      ? findTreeNode(osTree, selection.path) || findTreeNode(fsTree, selection.path)
      : findTreeNode(fsTree, selection.path);
  }, [selection, fsTree, osTree]);

  return (
    <div className="plugin-root">
      {/* Breadcrumb & Mode Bar at the very top of this Editor Tab */}
      <EditorBreadcrumbBar
        crumbs={breadcrumbs}
        dirty={dirty}
        actions={
          <>
            {canShowRichView && (canEditItemSlice || canEditFullFile) && (
              <div className="segmented-control" role="tablist" aria-label="Content mode">
                <button
                  id="mode-tab-view"
                  role="tab"
                  aria-selected={viewMode === "view"}
                  className={`segmented-btn ${viewMode === "view" ? "active" : ""}`}
                  onClick={() => handleSwitchViewMode("view")}
                >
                  <Eye size={12} />
                  <span>
                    {multiYamlItemsForSelectedFile
                      ? `Items (${multiYamlItemsForSelectedFile.length})`
                      : isMarkdownChecklistFile
                        ? "Checklist"
                        : "View"}
                  </span>
                </button>
                {canEditItemSlice && (
                  <button
                    id="mode-tab-item-yaml"
                    role="tab"
                    aria-selected={viewMode === "item-yaml"}
                    className={`segmented-btn ${viewMode === "item-yaml" ? "active" : ""}`}
                    title={`Edit only ${selectedEntity?.id} (L${activeEntityLineRange?.start}–${activeEntityLineRange?.end})`}
                    onClick={() => handleSwitchViewMode("item-yaml")}
                  >
                    <Scissors size={12} />
                    <span>Item YAML</span>
                  </button>
                )}
                {canEditFullFile && (
                  <button
                    id="mode-tab-source"
                    role="tab"
                    aria-selected={viewMode === "source"}
                    className={`segmented-btn ${viewMode === "source" ? "active" : ""}`}
                    onClick={() => handleSwitchViewMode("source")}
                  >
                    <FileCode2 size={12} />
                    <span>{canEditItemSlice ? "File YAML" : "Source"}</span>
                  </button>
                )}
              </div>
            )}

            {isEditingInCodeMirror && (
              <button
                id="btn-save-file"
                className={`btn ${dirty ? "btn-primary" : ""}`}
                disabled={saving || !dirty}
                onClick={() => saveActiveFile()}
              >
                <Save size={14} />
                <span>{saving ? "Saving..." : dirty ? "Save" : "Saved"}</span>
              </button>
            )}

            {backingFilePath && isCadPath(backingFilePath) && (
              <button className="btn btn-primary" onClick={() => host.openFile(backingFilePath, "solidcraft")}>
                <Box size={14} /> Open in 3D
              </button>
            )}

            {activeFile && (
              <a
                className="btn btn-ghost btn-icon"
                href={hostApi.fs.rawUrl(activeFile.path)}
                download={activeFile.name}
                title={`Download ${activeFile.name}`}
              >
                <Download size={13} />
              </a>
            )}

            {selection.kind === "file" && activeFile && (
              <button
                className="btn btn-danger btn-icon"
                title={`Delete ${activeFile.path}`}
                onClick={handleDeleteActiveFile}
              >
                <Trash2 size={13} />
              </button>
            )}
          </>
        }
      />

      {/* Editor Tab Body */}
      {loading && !inventory ? (
        <div className="empty-state">Loading workshop workspace...</div>
      ) : error && !inventory ? (
        <div className="empty-state" style={{ color: "var(--red)" }}>
          {error}
        </div>
      ) : isEditingInCodeMirror && activeFile ? (
        <>
          {viewMode === "item-yaml" && activeEntityLineRange && (
            <div className="slice-banner">
              <span>
                Focused YAML slice for <strong>{selectedEntity?.id}</strong> in <code>{activeFile.path}</code> (lines{" "}
                {activeEntityLineRange.start}–{activeEntityLineRange.end}). Saving updates only this item and preserves
                the rest of the file.
              </span>
            </div>
          )}
          <CodeEditor
            filePath={activeFile.path}
            docKey={`${activeFile.path}:${activeFile.etag}:${viewMode}:${
              viewMode === "item-yaml" ? `${activeEntityLineRange?.start}-${activeEntityLineRange?.end}` : "full"
            }`}
            initialContent={editorBaselineContent}
            highlightRange={viewMode === "source" ? activeEntityLineRange : null}
            onChange={(val) => {
              setDraftContent(val);
              setDirty(val !== editorBaselineContent);
            }}
            onSave={() => {
              saveActiveFile();
            }}
          />
        </>
      ) : (
        <div className="plugin-scroll">
          {selection.kind === "section" && inventory && (
            <SectionOverview
              section={selection.section}
              inventory={inventory}
              query={query}
              statusFilter={statusFilter}
              domainFilter={domainFilter}
              onStatusFilter={setStatusFilter}
              onDomainFilter={setDomainFilter}
              onSelect={(sel) => openSelection(sel)}
            />
          )}

          {selection.kind === "project" && selectedProject && (
            <ProjectDetailView
              project={selectedProject}
              onOpenId={openItemById}
              onOpenFileInline={(path, edit) => openFilePath(path, Boolean(edit))}
              onOpenCad={(path) => host.openFile(path, "solidcraft")}
              onToggleTask={(proj, task) => {
                if (proj.tasks_path) {
                  toggleTaskInFile(proj.tasks_path, String(proj.tasks_md || ""), task);
                }
              }}
            />
          )}

          {selection.kind === "entity" && selectedEntity && (
            <EntityDetailView
              entityKind={selection.entityKind}
              entity={selectedEntity}
              liveTelemetry={liveTelemetry}
              onRefreshLive={
                selection.entityKind === "machine" ? () => fetchLiveForMachine(selectedEntity.id) : undefined
              }
              onOpenId={openItemById}
              onEditItemYaml={canEditItemSlice ? () => handleSwitchViewMode("item-yaml") : undefined}
              onEditFullYaml={backingFilePath ? () => handleSwitchViewMode("source") : undefined}
            />
          )}

          {selection.kind === "dir" && selectedDirNode && (
            <DirectoryView
              node={selectedDirNode}
              bySpecFile={bySpecFile}
              onSelect={(sel) => openSelection(sel)}
              onOpenCad={(path) => host.openFile(path, "solidcraft")}
            />
          )}

          {selection.kind === "file" && (
            <>
              {multiYamlItemsForSelectedFile ? (
                <YamlCollectionView
                  specFile={selection.path}
                  items={multiYamlItemsForSelectedFile}
                  query={query}
                  onSelectEntity={(entityKind: EntityKind, id: string) =>
                    openSelection({ kind: "entity", entityKind, id })
                  }
                  onOpenSource={() => handleSwitchViewMode("source")}
                />
              ) : fileLoading ? (
                <div className="empty-state">Loading {selection.path}...</div>
              ) : activeFile ? (
                <FileRichPreview
                  file={activeFile}
                  onToggleMarkdownTask={
                    isMarkdownChecklistFile
                      ? (task) => toggleTaskInFile(activeFile.path, activeFile.content || "", task)
                      : undefined
                  }
                  onOpenCad={(path) => host.openFile(path, "solidcraft")}
                  onEditSource={() => handleSwitchViewMode("source")}
                />
              ) : (
                <div className="empty-state">Could not load file.</div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};
