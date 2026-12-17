import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Box,
  ChevronRight,
  Download,
  Eye,
  FileCode2,
  FilePlus2,
  FolderPlus,
  GitBranch,
  RefreshCw,
  Save,
  Search,
  Scissors,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { hostApi } from "../../sdk/hostApi";
import type { FsReadResult, FsTreeNode, GitStatusResult, InventoryPayload, PluginProps } from "../../sdk/types";
import { CodeEditor, type LineRange } from "./CodeEditor";
import { ExplorerTree } from "./ExplorerTree";
import {
  DirectoryView,
  EntityDetailView,
  FileRichPreview,
  ProjectDetailView,
  SectionOverview,
  YamlCollectionView,
} from "./StructuredViews";
import {
  buildSubYamlIndex,
  type EntityKind,
  type ExplorerSelection,
  findTreeNode,
  isCadPath,
  isMarkdownPath,
  parentDirOf,
  type ParsedTask,
  parseMarkdownTasks,
  type Section,
  sliceLines,
  spliceLines,
  type TreeMode,
  type ViewMode,
} from "./types";

const SECTION_LABELS: Record<Section, string> = {
  projects: "Projects",
  machines: "Machines",
  accessories: "Parts & Tooling",
  furniture: "Furniture",
  rooms: "Rooms",
};

const SECTION_DEFAULT_DIRS: Record<Section, string> = {
  projects: "projects",
  machines: "specs/machines",
  accessories: "specs/accessories",
  furniture: "specs/furniture",
  rooms: "specs/rooms",
};

export const WorkshopPlugin: React.FC<PluginProps> = ({ host, panelId, params, isMobile }) => {
  const [inventory, setInventory] = useState<InventoryPayload | null>(null);
  const [fsTree, setFsTree] = useState<FsTreeNode | null>(null);
  const [gitStatus, setGitStatus] = useState<GitStatusResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [treeMode, setTreeMode] = useState<TreeMode>("workshop");
  const [selection, setSelection] = useState<ExplorerSelection>({ kind: "section", section: "projects" });
  const [viewMode, setViewMode] = useState<ViewMode>("view");
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(
    () => new Set(["sec:projects", "sec:machines", "sec:accessories", "fs:projects", "fs:specs"])
  );

  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [domainFilter, setDomainFilter] = useState("all");

  // Active file & editor draft state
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

  // Git commit modal & mobile pane toggle
  const [gitModal, setGitModal] = useState<{ diff: string } | null>(null);
  const [commitMsg, setCommitMsg] = useState("");
  const [mobileShowContent, setMobileShowContent] = useState(false);

  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const activeFileRef = useRef<FsReadResult | null>(null);
  const draftRef = useRef("");
  const dirtyRef = useRef(false);
  const viewModeRef = useRef<ViewMode>(viewMode);
  const selectionRef = useRef<ExplorerSelection>(selection);
  const inventoryRef = useRef<InventoryPayload | null>(inventory);

  activeFileRef.current = activeFile;
  draftRef.current = draftContent;
  dirtyRef.current = dirty;
  viewModeRef.current = viewMode;
  selectionRef.current = selection;
  inventoryRef.current = inventory;

  const { bySpecFile, singleEntityBySpecFile, projectByDir } = useMemo(
    () => buildSubYamlIndex(inventory),
    [inventory]
  );

  const gitChangedPaths = useMemo(() => {
    const set = new Set<string>();
    for (const c of gitStatus?.changes || []) {
      if (c.path) set.add(c.path);
    }
    return set;
  }, [gitStatus]);

  const loadAll = useCallback(async () => {
    setError(null);
    try {
      const [inv, tree, gs] = await Promise.all([
        hostApi.fetchInventory(),
        hostApi.fs.tree("", 7),
        hostApi.fs.gitStatus().catch(() => null),
      ]);
      setInventory(inv);
      setFsTree(tree);
      if (gs) setGitStatus(gs);
    } catch (err: any) {
      setError(err?.message || "Failed to load workshop data");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // Resolve current entity or project object from inventory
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

  // Derive backing file path for the current selection (if any)
  const backingFilePath = useMemo<string | null>(() => {
    if (selection.kind === "file") return selection.path;
    if (selection.kind === "entity") return selectedEntity?.spec_file || null;
    return null;
  }, [selection, selectedEntity]);

  // Derive line range when viewing an entity inside a multi-item YAML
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

  // Derive target directory for New File / New Folder / Upload
  const targetDir = useMemo(() => {
    switch (selection.kind) {
      case "section":
        return SECTION_DEFAULT_DIRS[selection.section];
      case "project":
        return selectedProject?.dir_path || "projects";
      case "dir":
        return selection.path;
      case "file":
        return parentDirOf(selection.path);
      case "entity":
        return selectedEntity?.spec_file ? parentDirOf(selectedEntity.spec_file) : "specs";
    }
  }, [selection, selectedProject, selectedEntity]);

  // Helper to expand ancestor keys in both Workshop & Files trees
  const expandAncestors = useCallback((path: string, extraKeys: string[] = []) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      for (const k of extraKeys) next.add(k);
      if (path) {
        const parts = path.split("/");
        let acc = "";
        for (let i = 0; i < parts.length; i++) {
          acc = acc ? `${acc}/${parts[i]}` : parts[i];
          next.add(`fs:${acc}`);
        }
      }
      return next;
    });
  }, []);

  // Load backing file from VFS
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

  // Fetch live Moonraker telemetry when selecting a Moonraker-enabled machine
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

  // Update AI sidebar / panel context metadata
  useEffect(() => {
    if (selection.kind === "file") {
      host.setContextMeta(panelId, {
        title: "Workshop",
        filePath: selection.path,
        summary: selection.path,
      });
    } else if (selection.kind === "entity") {
      host.setContextMeta(panelId, {
        title: "Workshop",
        filePath: selectedEntity?.spec_file || undefined,
        summary: selectedEntity ? `${selectedEntity.id} · ${selectedEntity.name}` : selection.id,
      });
    } else if (selection.kind === "project") {
      host.setContextMeta(panelId, {
        title: "Workshop",
        filePath: selectedProject?.dir_path ? `${selectedProject.dir_path}/project.yaml` : undefined,
        summary: `Project ${selection.projectId}`,
      });
    } else if (selection.kind === "dir") {
      host.setContextMeta(panelId, {
        title: "Workshop",
        filePath: undefined,
        summary: `/${selection.path}`,
      });
    } else {
      host.setContextMeta(panelId, {
        title: "Workshop",
        filePath: undefined,
        summary: `Workshop · ${SECTION_LABELS[selection.section]}`,
      });
    }
  }, [host, panelId, selection, selectedEntity, selectedProject]);

  // Confirm before discarding unsaved edits
  const confirmDiscardIfDirty = useCallback((): boolean => {
    if (!dirtyRef.current) return true;
    return window.confirm("You have unsaved changes. Discard them?");
  }, []);

  // Choose sensible default ViewMode for a new selection
  const defaultViewModeForSelection = useCallback(
    (next: ExplorerSelection, forceEdit = false): ViewMode => {
      if (forceEdit) return "source";
      if (next.kind === "file") {
        if (bySpecFile.has(next.path)) return "view";
        if (isMarkdownPath(next.path) && next.path.toLowerCase().endsWith("tasks.md")) return "view";
        return "source";
      }
      return "view";
    },
    [bySpecFile]
  );

  const handleSelect = useCallback(
    (next: ExplorerSelection, opts?: { viewMode?: ViewMode; forceEdit?: boolean }) => {
      if (!confirmDiscardIfDirty()) return;
      setDirty(false);
      setSelection(next);
      setViewMode(opts?.viewMode ?? defaultViewModeForSelection(next, opts?.forceEdit));
      if (isMobile) setMobileShowContent(true);

      // Keep tree expanded along the selected item's path
      if (next.kind === "file") {
        expandAncestors(parentDirOf(next.path), bySpecFile.has(next.path) ? [`yaml:${next.path}`] : []);
      } else if (next.kind === "dir") {
        expandAncestors(next.path);
      } else if (next.kind === "project") {
        const proj = inventoryRef.current?.projects.find((p) => p.id === next.projectId);
        expandAncestors(proj?.dir_path || "projects", ["sec:projects", `proj:${next.projectId}`]);
      } else if (next.kind === "entity") {
        const secKey =
          next.entityKind === "machine"
            ? "sec:machines"
            : next.entityKind === "accessory"
              ? "sec:accessories"
              : next.entityKind === "furniture"
                ? "sec:furniture"
                : "sec:rooms";
        const inv = inventoryRef.current;
        let specFile = "";
        if (inv) {
          if (next.entityKind === "accessory") {
            specFile = inv.accessories.find((a) => a.id === next.id)?.spec_file || "";
          } else if (next.entityKind === "furniture") {
            specFile = (inv.furniture || []).find((f) => f.id === next.id)?.spec_file || "";
          } else if (next.entityKind === "machine") {
            specFile = inv.machines.find((m) => m.id === next.id)?.spec_file || "";
          } else if (next.entityKind === "room") {
            specFile = (inv.rooms || []).find((r) => r.id === next.id)?.spec_file || "";
          }
        }
        expandAncestors(parentDirOf(specFile), specFile ? [secKey, `yaml:${specFile}`] : [secKey]);
      }
    },
    [confirmDiscardIfDirty, defaultViewModeForSelection, expandAncestors, bySpecFile, isMobile]
  );

  const handleSwitchViewMode = useCallback(
    (nextMode: ViewMode) => {
      if (nextMode === viewModeRef.current) return;
      if (!confirmDiscardIfDirty()) return;
      setDirty(false);
      setViewMode(nextMode);
    },
    [confirmDiscardIfDirty]
  );

  const openItemById = useCallback(
    (id: string): boolean => {
      const inv = inventoryRef.current;
      if (!inv) return false;
      const needle = id.trim().toUpperCase();
      const proj = inv.projects.find((p) => String(p.id).toUpperCase() === needle);
      if (proj) {
        handleSelect({ kind: "project", projectId: proj.id });
        return true;
      }
      const machine = inv.machines.find((m) => String(m.id).toUpperCase() === needle);
      if (machine) {
        handleSelect({ kind: "entity", entityKind: "machine", id: machine.id });
        return true;
      }
      const acc = inv.accessories.find((a) => String(a.id).toUpperCase() === needle);
      if (acc) {
        handleSelect({ kind: "entity", entityKind: "accessory", id: acc.id });
        return true;
      }
      const furn = (inv.furniture || []).find((f) => String(f.id).toUpperCase() === needle);
      if (furn) {
        handleSelect({ kind: "entity", entityKind: "furniture", id: furn.id });
        return true;
      }
      const room = (inv.rooms || []).find((r) => String(r.id).toUpperCase() === needle);
      if (room) {
        handleSelect({ kind: "entity", entityKind: "room", id: room.id });
        return true;
      }
      return false;
    },
    [handleSelect]
  );

  const openFilePath = useCallback(
    (rawPath: string, forceEdit = false) => {
      const cleaned = rawPath.replace(/^\/+/, "");
      const single = singleEntityBySpecFile.get(cleaned);
      if (single) {
        handleSelect(
          { kind: "entity", entityKind: single.entityKind, id: single.id },
          { viewMode: forceEdit ? "source" : "view" }
        );
        return;
      }
      handleSelect({ kind: "file", path: cleaned }, { forceEdit });
    },
    [singleEntityBySpecFile, handleSelect]
  );

  // Save active file (supports both full-file and focused Item YAML splicing!)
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
          prev
            ? { ...prev, etag: res.etag, mtime: res.mtime, size: res.size, content: nextFullContent }
            : prev
        );
        setDirty(false);
        host.notify(
          mode === "item-yaml" ? `Saved item in ${f.path}` : `Saved ${f.path}`,
          "success"
        );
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
    [host, loadAll]
  );

  // Toggle checkbox in tasks.md (both from Project Dashboard and standalone Markdown view)
  const toggleTaskInFile = useCallback(
    async (filePath: string, currentMd: string, task: ParsedTask) => {
      const lines = currentMd.split("\n");
      const line = lines[task.lineIndex];
      if (!line) return;
      lines[task.lineIndex] = task.checked
        ? line.replace(/\[[xX]\]/, "[ ]")
        : line.replace(/\[ \]/, "[x]");
      const nextMd = lines.join("\n");
      try {
        const res = await hostApi.fs.write(filePath, nextMd);
        if (activeFileRef.current?.path === filePath) {
          setActiveFile((prev) =>
            prev ? { ...prev, content: nextMd, etag: res.etag, mtime: res.mtime, size: res.size } : prev
          );
          setDraftContent(nextMd);
          setDirty(false);
        }
        host.notify(`Updated task in ${filePath.split("/").pop()}`, "success");
        await loadAll();
      } catch (err: any) {
        host.notify(`Failed to save ${filePath}: ${err.message}`, "error");
      }
    },
    [host, loadAll]
  );

  // React to initial/updated params from shell (openFile / openPlugin)
  useEffect(() => {
    if (params?.filePath) {
      openFilePath(String(params.filePath), Boolean(params.edit));
    } else if (params?.dirPath) {
      const dir = String(params.dirPath).replace(/^\/+|\/+$/g, "");
      const proj = projectByDir.get(dir);
      if (proj) {
        handleSelect({ kind: "project", projectId: proj.id });
      } else {
        setTreeMode("files");
        handleSelect({ kind: "dir", path: dir });
      }
    }
    // Only trigger when params themselves change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params?.filePath, params?.dirPath]);

  // Subscribe to external filesystem changes
  useEffect(() => {
    return host.subscribeFsChange((ev) => {
      loadAll();
      if (activeFileRef.current && ev.path === activeFileRef.current.path && !dirtyRef.current) {
        loadBackingFile(ev.path);
      }
    });
  }, [host, loadAll, loadBackingFile]);

  // Register unified AI agent actions (covers all former `workshop` AND `files` actions)
  useEffect(() => {
    const handler = async (action: string, actionParams: Record<string, any>) => {
      switch (action) {
        case "set_section": {
          const sec = String(actionParams.section || "projects") as Section;
          if (!["projects", "accessories", "machines", "furniture", "rooms"].includes(sec)) {
            throw new Error(`Invalid workshop section '${sec}'`);
          }
          handleSelect({ kind: "section", section: sec });
          return { ok: true, section: sec };
        }
        case "search":
          setQuery(String(actionParams.query ?? ""));
          return { ok: true, query: String(actionParams.query ?? "") };
        case "filter":
          if (actionParams.status !== undefined) setStatusFilter(String(actionParams.status));
          if (actionParams.domain !== undefined) setDomainFilter(String(actionParams.domain));
          return { ok: true };
        case "open_project": {
          const pid = String(actionParams.id || "");
          if (!pid) {
            handleSelect({ kind: "section", section: "projects" });
          } else {
            handleSelect({ kind: "project", projectId: pid });
          }
          return { ok: true, project_id: pid };
        }
        case "open_item": {
          const id = String(actionParams.id || "");
          const found = openItemById(id);
          if (!found) throw new Error(`Workshop item '${id}' not found`);
          return { ok: true, id };
        }
        case "open_file": {
          const path = String(actionParams.path || "");
          if (!path) throw new Error("path is required");
          openFilePath(path, Boolean(actionParams.edit));
          return { ok: true, path };
        }
        case "save_file":
          return await saveActiveFile(Boolean(actionParams.force));
        case "reload_file":
          if (!activeFileRef.current) throw new Error("No file open");
          await loadBackingFile(activeFileRef.current.path);
          return { ok: true, path: activeFileRef.current.path };
        case "reveal_dir": {
          const dir = String(actionParams.path || "").replace(/^\/+|\/+$/g, "");
          setTreeMode("files");
          handleSelect({ kind: "dir", path: dir });
          return { ok: true, dir };
        }
        case "set_view_mode": {
          const m = String(actionParams.mode || "view") as ViewMode;
          if (!["view", "item-yaml", "source"].includes(m)) {
            throw new Error(`Invalid view mode '${m}'`);
          }
          handleSwitchViewMode(m);
          return { ok: true, mode: m };
        }
        case "refresh":
        case "refresh_tree":
          await loadAll();
          return { ok: true };
        default:
          throw new Error(`Unknown workshop action: ${action}`);
      }
    };

    const unsubWorkshop = host.registerActionHandler("workshop", handler);
    // Backward-compatible alias so MCP/agent calls targeting `files` still work seamlessly
    const unsubFiles = host.registerActionHandler("files", handler);
    return () => {
      unsubWorkshop();
      unsubFiles();
    };
  }, [host, handleSelect, openItemById, openFilePath, saveActiveFile, loadBackingFile, handleSwitchViewMode, loadAll]);

  // File management actions
  const handleCreateFile = async () => {
    const base = targetDir ? `${targetDir}/` : "";
    const rel = window.prompt("New file path (relative to workshop-data):", `${base}notes.md`);
    if (!rel) return;
    try {
      await hostApi.fs.write(rel, "");
      await loadAll();
      openFilePath(rel, true);
      host.notify(`Created ${rel}`, "success");
    } catch (err: any) {
      host.notify(`Create failed: ${err.message}`, "error");
    }
  };

  const handleCreateFolder = async () => {
    const base = targetDir ? `${targetDir}/` : "";
    const rel = window.prompt("New folder path:", `${base}new-folder`);
    if (!rel) return;
    try {
      await hostApi.fs.mkdir(rel);
      await loadAll();
      setTreeMode("files");
      handleSelect({ kind: "dir", path: rel });
      host.notify(`Created folder ${rel}`, "success");
    } catch (err: any) {
      host.notify(`Folder failed: ${err.message}`, "error");
    }
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const res = await hostApi.fs.upload(targetDir, file);
      host.notify(`Uploaded ${res.path}`, "success");
      await loadAll();
    } catch (err: any) {
      host.notify(`Upload failed: ${err.message}`, "error");
    }
  };

  const handleDeleteActiveFile = async () => {
    if (!activeFile) return;
    if (!window.confirm(`Delete '${activeFile.path}' from workshop-data?`)) return;
    try {
      await hostApi.fs.remove(activeFile.path);
      host.notify(`Deleted ${activeFile.path}`, "warning");
      setActiveFile(null);
      setDirty(false);
      setSelection({ kind: "dir", path: parentDirOf(activeFile.path) });
      await loadAll();
    } catch (err: any) {
      host.notify(`Delete failed: ${err.message}`, "error");
    }
  };

  const openGitModal = async () => {
    try {
      const d = await hostApi.fs.gitDiff();
      setGitModal({ diff: d.diff || "(No unstaged diff; check untracked files below)" });
    } catch (err: any) {
      host.notify(`Git diff failed: ${err.message}`, "error");
    }
  };

  const handleGitCommit = async () => {
    if (!commitMsg.trim()) return;
    try {
      await hostApi.fs.gitCommit(commitMsg.trim());
      host.notify("Committed changes to workshop-data", "success");
      setCommitMsg("");
      setGitModal(null);
      await loadAll();
    } catch (err: any) {
      host.notify(`Commit failed: ${err.message}`, "error");
    }
  };

  const toggleExpand = useCallback((key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  // Determine what view mode tabs are available for current selection
  const multiYamlItemsForSelectedFile =
    selection.kind === "file" ? bySpecFile.get(selection.path) || null : null;

  const isMarkdownChecklistFile =
    selection.kind === "file" &&
    activeFile &&
    !activeFile.binary &&
    isMarkdownPath(activeFile.path) &&
    parseMarkdownTasks(activeFile.content || "").length > 0;

  const canShowRichView =
    selection.kind === "entity" ||
    Boolean(multiYamlItemsForSelectedFile) ||
    Boolean(isMarkdownChecklistFile);

  const canEditItemSlice = Boolean(selection.kind === "entity" && activeEntityLineRange && backingFilePath);
  const canEditFullFile = Boolean(
    backingFilePath &&
      (selection.kind === "entity" || (selection.kind === "file" && activeFile && !activeFile.binary))
  );

  const isEditingInCodeMirror =
    Boolean(activeFile && !activeFile.binary && (viewMode === "source" || viewMode === "item-yaml"));

  // Build clickable breadcrumbs for right pane header
  const breadcrumbs = useMemo(() => {
    const crumbs: Array<{ label: string; onClick?: () => void }> = [];
    if (selection.kind === "section") {
      crumbs.push({ label: SECTION_LABELS[selection.section] });
    } else if (selection.kind === "project") {
      crumbs.push({ label: "Projects", onClick: () => handleSelect({ kind: "section", section: "projects" }) });
      crumbs.push({ label: selectedProject ? `${selectedProject.id} · ${selectedProject.title || selectedProject.name}` : selection.projectId });
    } else if (selection.kind === "entity") {
      const sec: Section =
        selection.entityKind === "machine"
          ? "machines"
          : selection.entityKind === "accessory"
            ? "accessories"
            : selection.entityKind === "furniture"
              ? "furniture"
              : "rooms";
      crumbs.push({ label: SECTION_LABELS[sec], onClick: () => handleSelect({ kind: "section", section: sec }) });
      if (selectedEntity?.spec_file && bySpecFile.has(selectedEntity.spec_file)) {
        const sf = selectedEntity.spec_file;
        crumbs.push({
          label: sf.split("/").pop() || sf,
          onClick: () => handleSelect({ kind: "file", path: sf }),
        });
      }
      crumbs.push({ label: selectedEntity ? `${selectedEntity.id} · ${selectedEntity.name}` : selection.id });
    } else if (selection.kind === "dir") {
      crumbs.push({ label: "workshop-data", onClick: () => handleSelect({ kind: "dir", path: "" }) });
      const parts = selection.path ? selection.path.split("/") : [];
      let acc = "";
      parts.forEach((p, idx) => {
        acc = acc ? `${acc}/${p}` : p;
        const targetPath = acc;
        crumbs.push({
          label: p,
          onClick: idx < parts.length - 1 ? () => handleSelect({ kind: "dir", path: targetPath }) : undefined,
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
            label: proj ? proj.id : p,
            onClick: () =>
              proj
                ? handleSelect({ kind: "project", projectId: proj.id })
                : handleSelect({ kind: "dir", path: targetPath }),
          });
        } else {
          crumbs.push({ label: p });
        }
      });
    }
    return crumbs;
  }, [selection, selectedProject, selectedEntity, bySpecFile, projectByDir, handleSelect]);

  const showTree = !isMobile || !mobileShowContent;
  const showContent = !isMobile || mobileShowContent;

  const selectedDirNode = useMemo(() => {
    if (selection.kind !== "dir") return null;
    return findTreeNode(fsTree, selection.path);
  }, [selection, fsTree]);

  return (
    <div className="plugin-root">
      {/* Unified Top Toolbar */}
      <div className="plugin-toolbar">
        <div className="plugin-toolbar-group">
          {isMobile && mobileShowContent && (
            <button className="btn" onClick={() => setMobileShowContent(false)}>
              <ArrowLeft size={14} /> Browse
            </button>
          )}
          <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
            <Search
              size={14}
              style={{ position: "absolute", left: 10, color: "var(--text-muted)", pointerEvents: "none" }}
            />
            <input
              id="ws-search-input"
              className="input"
              type="search"
              placeholder="Search ID, name, specs, files..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              style={{ paddingLeft: 30, width: isMobile ? 165 : 230 }}
            />
          </div>
          <button className="btn" title={`New file in /${targetDir}`} onClick={handleCreateFile}>
            <FilePlus2 size={14} /> {!isMobile && "File"}
          </button>
          <button className="btn" title={`New folder in /${targetDir}`} onClick={handleCreateFolder}>
            <FolderPlus size={14} /> {!isMobile && "Folder"}
          </button>
          <button
            className="btn"
            title={`Upload file into /${targetDir}`}
            onClick={() => uploadInputRef.current?.click()}
          >
            <Upload size={14} /> {!isMobile && "Upload"}
          </button>
          <input ref={uploadInputRef} type="file" style={{ display: "none" }} onChange={handleUpload} />
        </div>

        <div className="plugin-toolbar-group">
          {gitStatus?.is_git && (
            <button
              id="btn-git-status"
              className={`btn ${gitStatus.clean ? "" : "badge-warn"}`}
              onClick={openGitModal}
              title="Inspect Git status and commit changes in workshop-data"
            >
              <GitBranch size={13} />
              <span>{gitStatus.branch || "git"}</span>
              {!gitStatus.clean && <span className="mono">({gitStatus.changes.length})</span>}
            </button>
          )}
          <button className="btn btn-ghost btn-icon" title="Reload inventory & files" onClick={loadAll}>
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      {/* Unified Master-Detail Split Layout */}
      <div className="files-layout">
        {showTree && (
          <ExplorerTree
            treeMode={treeMode}
            onChangeTreeMode={setTreeMode}
            inventory={inventory}
            fsTree={fsTree}
            selection={selection}
            expandedKeys={expandedKeys}
            onToggleExpand={toggleExpand}
            onSelect={(sel) => handleSelect(sel)}
            bySpecFile={bySpecFile}
            singleEntityBySpecFile={singleEntityBySpecFile}
            projectByDir={projectByDir}
            gitChangedPaths={gitChangedPaths}
            query={query}
            targetDir={targetDir}
          />
        )}

        {showContent && (
          <div className="files-editor-pane">
            {/* Contextual Breadcrumb & Mode Bar */}
            <div className="explorer-subbar">
              <div className="explorer-breadcrumbs" aria-label="Breadcrumb">
                {breadcrumbs.map((c, idx) => (
                  <React.Fragment key={idx}>
                    {idx > 0 && <ChevronRight size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />}
                    {c.onClick ? (
                      <button className="crumb-btn" onClick={c.onClick}>
                        {c.label}
                      </button>
                    ) : (
                      <span className="crumb-current">{c.label}</span>
                    )}
                  </React.Fragment>
                ))}
                {dirty && <span style={{ color: "var(--amber)", fontSize: 11.5, marginLeft: 6 }}>● modified</span>}
              </div>

              <div className="plugin-toolbar-group" style={{ flexShrink: 0 }}>
                {/* View / Item YAML / Full File mode switcher */}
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
                  <button
                    className="btn btn-primary"
                    onClick={() => host.openFile(backingFilePath, "solidcraft")}
                  >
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
              </div>
            </div>

            {/* Right Pane Main Body */}
            {loading && !inventory ? (
              <div className="empty-state">Loading workshop workspace...</div>
            ) : error && !inventory ? (
              <div className="empty-state" style={{ color: "#fca5a5" }}>
                {error}
              </div>
            ) : isEditingInCodeMirror && activeFile ? (
              <>
                {viewMode === "item-yaml" && activeEntityLineRange && (
                  <div className="slice-banner">
                    <span>
                      Focused YAML slice for <strong>{selectedEntity?.id}</strong> in{" "}
                      <code>{activeFile.path}</code> (lines {activeEntityLineRange.start}–{activeEntityLineRange.end}).
                      Saving updates only this item and preserves the rest of the file.
                    </span>
                  </div>
                )}
                <CodeEditor
                  filePath={activeFile.path}
                  docKey={`${activeFile.path}:${activeFile.etag}:${viewMode}:${
                    viewMode === "item-yaml"
                      ? `${activeEntityLineRange?.start}-${activeEntityLineRange?.end}`
                      : "full"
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
                    onSelect={(sel) => handleSelect(sel)}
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
                      selection.entityKind === "machine"
                        ? () => fetchLiveForMachine(selectedEntity.id)
                        : undefined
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
                    onSelect={(sel) => handleSelect(sel)}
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
                          handleSelect({ kind: "entity", entityKind, id })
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
        )}
      </div>

      {/* Git Status & Commit Modal */}
      {gitModal && (
        <div className="ws-modal-backdrop" onClick={() => setGitModal(null)}>
          <div className="ws-modal" onClick={(e) => e.stopPropagation()}>
            <div className="ws-modal-head">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <GitBranch size={16} />
                <h2 style={{ margin: 0, fontSize: 15 }}>workshop-data Git ({gitStatus?.branch})</h2>
              </div>
              <button className="btn btn-ghost btn-icon" onClick={() => setGitModal(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="ws-modal-body">
              <div>
                <strong style={{ display: "block", marginBottom: 6 }}>
                  Changed Files ({gitStatus?.changes.length || 0})
                </strong>
                {gitStatus?.changes.length ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {gitStatus.changes.map((c) => (
                      <div
                        key={c.path}
                        className="file-row mono"
                        style={{ fontSize: 12, justifyContent: "flex-start" }}
                        onClick={() => {
                          setGitModal(null);
                          openFilePath(c.path, true);
                        }}
                      >
                        <span className="badge badge-warn">{c.status}</span>
                        <span>{c.path}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="ws-card-sub">Working tree is clean.</div>
                )}
              </div>

              {gitStatus && !gitStatus.clean && (
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    placeholder="Commit message (e.g. update project specs)"
                    value={commitMsg}
                    onChange={(e) => setCommitMsg(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleGitCommit();
                    }}
                  />
                  <button className="btn btn-primary" disabled={!commitMsg.trim()} onClick={handleGitCommit}>
                    Commit Locally
                  </button>
                </div>
              )}

              <pre className="ws-pre" style={{ maxHeight: 300 }}>
                {gitModal.diff}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
