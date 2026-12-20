import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { GitBranch, X } from "lucide-react";
import { hostApi } from "../../sdk/hostApi";
import type { FsTreeNode, GitStatusResult, HostBridge, InventoryPayload, PluginManifest } from "../../sdk/types";
import {
  buildSubYamlIndex,
  defaultTitleForSelection,
  type EntityKind,
  type ExplorerSelection,
  isOsPath,
  panelIdForSelection,
  parentDirOf,
  type ParsedTask,
  type Section,
  SECTION_DEFAULT_DIRS,
  type TreeMode,
  type ViewMode,
  type VirtualYamlItem,
} from "./types";

export interface WorkshopEditorHandle {
  save: (force?: boolean) => Promise<{ ok: boolean; path?: string; etag?: string; error?: string }>;
  reload: () => Promise<{ ok: boolean; path?: string }>;
  setViewMode: (mode: ViewMode) => void;
  setFilter: (filter: { status?: string; domain?: string }) => void;
  notifyFileSaved: (path: string, nextContent: string, meta: { etag: string; mtime: number; size: number }) => void;
}

export interface ActivePanelSummary {
  panelId: string;
  pluginId: string;
  filePath?: string;
  params: Record<string, any>;
}

interface WorkshopContextValue {
  inventory: InventoryPayload | null;
  fsTree: FsTreeNode | null;
  /** Tree of the Workshop OS repository root (wire paths prefixed with @os/). */
  osTree: FsTreeNode | null;
  /** False when data dir == repo root (OS tree would duplicate the data tree). */
  osAvailable: boolean;
  gitStatus: GitStatusResult | null;
  loading: boolean;
  error: string | null;
  /** Non-fatal subsystem load failures (OS tree, git status, config) with details. */
  warnings: string[];
  treeMode: TreeMode;
  setTreeMode: (mode: TreeMode) => void;
  query: string;
  setQuery: (q: string) => void;
  expandedKeys: Set<string>;
  toggleExpand: (key: string) => void;
  expandAncestors: (path: string, extraKeys?: string[]) => void;
  activeSelection: ExplorerSelection;
  targetDir: string;
  setFocusedDir: (dir: string | null) => void;
  bySpecFile: Map<string, VirtualYamlItem[]>;
  singleEntityBySpecFile: Map<string, { entityKind: EntityKind; id: string; name: string }>;
  projectByDir: Map<string, Record<string, any>>;
  gitChangedPaths: Set<string>;
  loadAll: () => Promise<void>;
  openSelection: (
    sel: ExplorerSelection,
    opts?: { viewMode?: ViewMode; forceEdit?: boolean; position?: string }
  ) => void;
  openItemById: (id: string) => boolean;
  openFilePath: (rawPath: string, forceEdit?: boolean) => void;
  openDirPath: (rawPath: string) => void;
  createFile: () => Promise<void>;
  createFolder: () => Promise<void>;
  uploadFile: (file: File) => Promise<void>;
  openGitModal: () => Promise<void>;
  toggleTaskInFile: (filePath: string, currentMd: string, task: ParsedTask) => Promise<void>;
  registerEditorHandle: (panelId: string, handle: WorkshopEditorHandle) => () => void;
  notifyFileSavedAcrossTabs: (
    sourcePanelId: string,
    path: string,
    nextContent: string,
    meta: { etag: string; mtime: number; size: number }
  ) => void;
}

const WorkshopContext = createContext<WorkshopContextValue | null>(null);

export function useWorkshop(): WorkshopContextValue {
  const ctx = useContext(WorkshopContext);
  if (!ctx) throw new Error("useWorkshop must be used within WorkshopProvider");
  return ctx;
}

function findExternalPluginForFile(plugins: PluginManifest[], path: string): PluginManifest | null {
  const lower = path.toLowerCase();
  let best: { plugin: PluginManifest; extLen: number } | null = null;
  for (const p of plugins) {
    if (p.id === "workshop") continue;
    for (const ext of p.fileExtensions || []) {
      const e = ext.toLowerCase();
      if (lower.endsWith(e) && (!best || e.length > best.extLen)) {
        best = { plugin: p, extLen: e.length };
      }
    }
  }
  return best ? best.plugin : null;
}

interface WorkshopProviderProps {
  host: HostBridge;
  plugins: PluginManifest[];
  activePanel: ActivePanelSummary | null;
  onAfterNavigate?: () => void;
  children: React.ReactNode;
}

export const WorkshopProvider: React.FC<WorkshopProviderProps> = ({
  host,
  plugins,
  activePanel,
  onAfterNavigate,
  children,
}) => {
  const [inventory, setInventory] = useState<InventoryPayload | null>(null);
  const [fsTree, setFsTree] = useState<FsTreeNode | null>(null);
  const [osTree, setOsTree] = useState<FsTreeNode | null>(null);
  const [osAvailable, setOsAvailable] = useState(true);
  const [gitStatus, setGitStatus] = useState<GitStatusResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);

  const [treeMode, setTreeMode] = useState<TreeMode>("workshop");
  const [query, setQuery] = useState("");
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(
    () =>
      new Set([
        "sec:projects",
        "sec:machines",
        "sec:accessories",
        "fs:projects",
        "fs:specs",
        "fs:@os/backend",
        "fs:@os/web",
        "fs:@os/scripts",
        "fs:@os/docs",
      ])
  );
  const [lastSelection, setLastSelection] = useState<ExplorerSelection>({
    kind: "section",
    section: "projects",
  });
  const [focusedDir, setFocusedDir] = useState<string | null>(null);

  // Reset manual tree-folder targetDir override whenever the user switches to a different editor tab
  useEffect(() => {
    setFocusedDir(null);
  }, [activePanel?.panelId]);

  // Git modal state
  const [gitModal, setGitModal] = useState<{ diff: string } | null>(null);
  const [commitMsg, setCommitMsg] = useState("");

  const inventoryRef = useRef<InventoryPayload | null>(inventory);
  const pluginsRef = useRef<PluginManifest[]>(plugins);
  const activePanelRef = useRef<ActivePanelSummary | null>(activePanel);
  const editorHandlesRef = useRef<Map<string, WorkshopEditorHandle>>(new Map());
  const lastActiveWorkshopPanelIdRef = useRef<string | null>(null);

  inventoryRef.current = inventory;
  pluginsRef.current = plugins;
  activePanelRef.current = activePanel;

  if (activePanel?.pluginId === "workshop") {
    lastActiveWorkshopPanelIdRef.current = activePanel.panelId;
  }

  const { bySpecFile, singleEntityBySpecFile, projectByDir } = useMemo(
    () => buildSubYamlIndex(inventory),
    [inventory]
  );

  const bySpecFileRef = useRef(bySpecFile);
  const singleEntityRef = useRef(singleEntityBySpecFile);
  const projectByDirRef = useRef(projectByDir);
  bySpecFileRef.current = bySpecFile;
  singleEntityRef.current = singleEntityBySpecFile;
  projectByDirRef.current = projectByDir;

  const gitChangedPaths = useMemo(() => {
    const set = new Set<string>();
    for (const c of gitStatus?.changes || []) {
      if (c.path) set.add(c.path);
    }
    return set;
  }, [gitStatus]);

  const loadAll = useCallback(async () => {
    setError(null);
    const subsystemWarnings: string[] = [];
    // Non-critical subsystems load best-effort: a failure is recorded and
    // surfaced as a warning instead of silently vanishing from the UI.
    const softLoad = async <T,>(label: string, run: () => Promise<T>): Promise<T | null> => {
      try {
        return await run();
      } catch (err: any) {
        subsystemWarnings.push(`${label}: ${err?.message || String(err)}`);
        return null;
      }
    };
    try {
      const [inv, tree, ost, gs, cfg] = await Promise.all([
        hostApi.fetchInventory(),
        hostApi.fs.tree("", 7),
        softLoad("Workshop OS file tree", () => hostApi.fs.tree("@os", 7)),
        softLoad("Git status", () => hostApi.fs.gitStatus()),
        softLoad("Backend config", () => hostApi.fetchConfig()),
      ]);
      setInventory(inv);
      setFsTree(tree);
      setOsTree(ost);
      if (cfg) setOsAvailable(cfg.os_available !== false);
      if (gs) setGitStatus(gs);
      setWarnings(subsystemWarnings);
    } catch (err: any) {
      setError(err?.message || "Failed to load workshop data");
      setWarnings(subsystemWarnings);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // Subscribe once to external FS changes and reload shared tree/inventory
  useEffect(() => {
    return host.subscribeFsChange(() => {
      loadAll();
    });
  }, [host, loadAll]);

  // Derive the active explorer selection from whichever editor tab is currently focused
  const activeSelection = useMemo<ExplorerSelection>(() => {
    if (activePanel) {
      if (activePanel.pluginId === "workshop" && activePanel.params?.selection) {
        return activePanel.params.selection as ExplorerSelection;
      }
      if (activePanel.filePath) {
        const cleaned = activePanel.filePath.replace(/^\/+/, "");
        const single = singleEntityBySpecFile.get(cleaned);
        if (single) {
          return { kind: "entity", entityKind: single.entityKind, id: single.id };
        }
        return { kind: "file", path: cleaned };
      }
    }
    return lastSelection;
  }, [activePanel, singleEntityBySpecFile, lastSelection]);

  // Derive target directory for New File / New Folder / Upload in the sidebar
  const targetDir = useMemo(() => {
    if (focusedDir !== null) return focusedDir;
    switch (activeSelection.kind) {
      case "section":
        return SECTION_DEFAULT_DIRS[activeSelection.section];
      case "project": {
        const proj = inventory?.projects.find((p) => p.id === activeSelection.projectId);
        return proj?.dir_path || "projects";
      }
      case "dir":
        return activeSelection.path;
      case "file":
        return parentDirOf(activeSelection.path);
      case "entity": {
        let specFile = "";
        if (inventory) {
          if (activeSelection.entityKind === "machine") {
            specFile = inventory.machines.find((m) => m.id === activeSelection.id)?.spec_file || "";
          } else if (activeSelection.entityKind === "accessory") {
            specFile = inventory.accessories.find((a) => a.id === activeSelection.id)?.spec_file || "";
          } else if (activeSelection.entityKind === "furniture") {
            specFile = (inventory.furniture || []).find((f) => f.id === activeSelection.id)?.spec_file || "";
          } else if (activeSelection.entityKind === "room") {
            specFile = (inventory.rooms || []).find((r) => r.id === activeSelection.id)?.spec_file || "";
          }
        }
        return specFile ? parentDirOf(specFile) : "specs";
      }
    }
  }, [focusedDir, activeSelection, inventory]);

  const toggleExpand = useCallback((key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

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

  const expandForSelection = useCallback(
    (sel: ExplorerSelection) => {
      if (sel.kind === "file") {
        expandAncestors(parentDirOf(sel.path), bySpecFileRef.current.has(sel.path) ? [`yaml:${sel.path}`] : []);
      } else if (sel.kind === "dir") {
        expandAncestors(sel.path);
      } else if (sel.kind === "project") {
        const proj = inventoryRef.current?.projects.find((p) => p.id === sel.projectId);
        expandAncestors(proj?.dir_path || "projects", ["sec:projects", `proj:${sel.projectId}`]);
      } else if (sel.kind === "entity") {
        const secKey =
          sel.entityKind === "machine"
            ? "sec:machines"
            : sel.entityKind === "accessory"
              ? "sec:accessories"
              : sel.entityKind === "furniture"
                ? "sec:furniture"
                : "sec:rooms";
        const inv = inventoryRef.current;
        let specFile = "";
        if (inv) {
          if (sel.entityKind === "accessory") {
            specFile = inv.accessories.find((a) => a.id === sel.id)?.spec_file || "";
          } else if (sel.entityKind === "furniture") {
            specFile = (inv.furniture || []).find((f) => f.id === sel.id)?.spec_file || "";
          } else if (sel.entityKind === "machine") {
            specFile = inv.machines.find((m) => m.id === sel.id)?.spec_file || "";
          } else if (sel.entityKind === "room") {
            specFile = (inv.rooms || []).find((r) => r.id === sel.id)?.spec_file || "";
          }
        }
        expandAncestors(parentDirOf(specFile), specFile ? [secKey, `yaml:${specFile}`] : [secKey]);
      }
    },
    [expandAncestors]
  );

  const openSelection = useCallback(
    (sel: ExplorerSelection, opts?: { viewMode?: ViewMode; forceEdit?: boolean; position?: string }) => {
      setFocusedDir(null);
      setLastSelection(sel);
      expandForSelection(sel);

      // Route CAD or third-party plugin files directly to their registered editor tab (e.g. SolidCraft 3D)
      if (sel.kind === "file" && !opts?.forceEdit) {
        const extPlugin = findExternalPluginForFile(pluginsRef.current, sel.path);
        if (extPlugin) {
          host.openFile(sel.path, extPlugin.id);
          onAfterNavigate?.();
          return;
        }
      }

      // Normalize single-entity YAML files into their canonical entity selection so we never open duplicate tabs
      let normalized: ExplorerSelection = sel;
      if (sel.kind === "file") {
        const single = singleEntityRef.current.get(sel.path);
        if (single) {
          normalized = { kind: "entity", entityKind: single.entityKind, id: single.id };
        }
      }

      const panelId = panelIdForSelection(normalized);
      const title = defaultTitleForSelection(normalized, inventoryRef.current);

      host.openPlugin(
        "workshop",
        {
          panelId,
          title,
          selection: normalized,
          ...(opts?.viewMode ? { viewMode: opts.viewMode } : {}),
          ...(opts?.forceEdit ? { edit: true } : {}),
          ...(normalized.kind === "file" ? { filePath: normalized.path } : {}),
        },
        opts?.position
      );

      // If this editor tab is already mounted in RAM and an explicit viewMode was requested, switch immediately
      if (opts?.viewMode || opts?.forceEdit) {
        const existingHandle = editorHandlesRef.current.get(panelId);
        if (existingHandle) {
          existingHandle.setViewMode(opts?.viewMode ?? "source");
        }
      }

      onAfterNavigate?.();
    },
    [host, expandForSelection, onAfterNavigate]
  );

  const openItemById = useCallback(
    (id: string): boolean => {
      const inv = inventoryRef.current;
      if (!inv) return false;
      const needle = id.trim().toUpperCase();
      const proj = inv.projects.find((p) => String(p.id).toUpperCase() === needle);
      if (proj) {
        openSelection({ kind: "project", projectId: proj.id });
        return true;
      }
      const machine = inv.machines.find((m) => String(m.id).toUpperCase() === needle);
      if (machine) {
        openSelection({ kind: "entity", entityKind: "machine", id: machine.id });
        return true;
      }
      const acc = inv.accessories.find((a) => String(a.id).toUpperCase() === needle);
      if (acc) {
        openSelection({ kind: "entity", entityKind: "accessory", id: acc.id });
        return true;
      }
      const furn = (inv.furniture || []).find((f) => String(f.id).toUpperCase() === needle);
      if (furn) {
        openSelection({ kind: "entity", entityKind: "furniture", id: furn.id });
        return true;
      }
      const room = (inv.rooms || []).find((r) => String(r.id).toUpperCase() === needle);
      if (room) {
        openSelection({ kind: "entity", entityKind: "room", id: room.id });
        return true;
      }
      return false;
    },
    [openSelection]
  );

  const openFilePath = useCallback(
    (rawPath: string, forceEdit = false) => {
      const cleaned = rawPath.replace(/^\/+/, "");
      openSelection({ kind: "file", path: cleaned }, { forceEdit });
    },
    [openSelection]
  );

  const openDirPath = useCallback(
    (rawPath: string) => {
      const dir = rawPath.replace(/^\/+|\/+$/g, "");
      const proj = projectByDirRef.current.get(dir);
      if (proj) {
        openSelection({ kind: "project", projectId: proj.id });
      } else {
        setTreeMode(isOsPath(dir) ? "os" : "files");
        openSelection({ kind: "dir", path: dir });
      }
    },
    [openSelection]
  );

  const registerEditorHandle = useCallback((panelId: string, handle: WorkshopEditorHandle) => {
    editorHandlesRef.current.set(panelId, handle);
    return () => {
      if (editorHandlesRef.current.get(panelId) === handle) {
        editorHandlesRef.current.delete(panelId);
      }
    };
  }, []);

  const notifyFileSavedAcrossTabs = useCallback(
    (sourcePanelId: string, path: string, nextContent: string, meta: { etag: string; mtime: number; size: number }) => {
      editorHandlesRef.current.forEach((handle, pid) => {
        if (pid !== sourcePanelId) {
          handle.notifyFileSaved(path, nextContent, meta);
        }
      });
    },
    []
  );

  const getActiveWorkshopEditor = useCallback((): WorkshopEditorHandle | null => {
    const cur = activePanelRef.current;
    if (cur?.pluginId === "workshop" && editorHandlesRef.current.has(cur.panelId)) {
      return editorHandlesRef.current.get(cur.panelId)!;
    }
    if (lastActiveWorkshopPanelIdRef.current && editorHandlesRef.current.has(lastActiveWorkshopPanelIdRef.current)) {
      return editorHandlesRef.current.get(lastActiveWorkshopPanelIdRef.current)!;
    }
    const first = editorHandlesRef.current.values().next();
    return first.done ? null : first.value;
  }, []);

  // Register unified AI agent actions for "workshop" (and backward-compatible "files")
  useEffect(() => {
    const handler = async (action: string, actionParams: Record<string, any>) => {
      switch (action) {
        case "set_section": {
          const sec = String(actionParams.section || "projects") as Section;
          if (!["projects", "accessories", "machines", "furniture", "rooms"].includes(sec)) {
            throw new Error(`Invalid workshop section '${sec}'`);
          }
          openSelection({ kind: "section", section: sec });
          return { ok: true, section: sec };
        }
        case "search":
          setQuery(String(actionParams.query ?? ""));
          return { ok: true, query: String(actionParams.query ?? "") };
        case "filter": {
          const ed = getActiveWorkshopEditor();
          ed?.setFilter({
            status: actionParams.status !== undefined ? String(actionParams.status) : undefined,
            domain: actionParams.domain !== undefined ? String(actionParams.domain) : undefined,
          });
          return { ok: true };
        }
        case "open_project": {
          const pid = String(actionParams.id || "");
          if (!pid) {
            openSelection({ kind: "section", section: "projects" });
          } else {
            openSelection({ kind: "project", projectId: pid });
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
        case "save_file": {
          const ed = getActiveWorkshopEditor();
          if (!ed) throw new Error("No Workshop editor tab is open");
          return await ed.save(Boolean(actionParams.force));
        }
        case "reload_file": {
          const ed = getActiveWorkshopEditor();
          if (!ed) throw new Error("No Workshop editor tab is open");
          return await ed.reload();
        }
        case "reveal_dir": {
          const dir = String(actionParams.path || "").replace(/^\/+|\/+$/g, "");
          setTreeMode(isOsPath(dir) ? "os" : "files");
          openSelection({ kind: "dir", path: dir });
          return { ok: true, dir };
        }
        case "set_view_mode": {
          const m = String(actionParams.mode || "view") as ViewMode;
          if (!["view", "item-yaml", "source"].includes(m)) {
            throw new Error(`Invalid view mode '${m}'`);
          }
          const ed = getActiveWorkshopEditor();
          if (!ed) throw new Error("No Workshop editor tab is open");
          ed.setViewMode(m);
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
    const unsubFiles = host.registerActionHandler("files", handler);
    return () => {
      unsubWorkshop();
      unsubFiles();
    };
  }, [host, openSelection, openItemById, openFilePath, getActiveWorkshopEditor, loadAll]);

  // File management actions
  const createFile = useCallback(async () => {
    const base = targetDir ? `${targetDir}/` : "";
    const rel = window.prompt(
      "New file path (relative to workshop-data, or @os/ for Workshop OS files):",
      `${base}notes.md`
    );
    if (!rel) return;
    try {
      await hostApi.fs.write(rel, "");
      await loadAll();
      if (isOsPath(rel)) setTreeMode("os");
      openFilePath(rel, true);
      host.notify(`Created ${rel}`, "success");
    } catch (err: any) {
      host.notify(`Create failed: ${err.message}`, "error");
    }
  }, [targetDir, loadAll, openFilePath, host]);

  const createFolder = useCallback(async () => {
    const base = targetDir ? `${targetDir}/` : "";
    const rel = window.prompt("New folder path:", `${base}new-folder`);
    if (!rel) return;
    try {
      await hostApi.fs.mkdir(rel);
      await loadAll();
      setTreeMode(isOsPath(rel) ? "os" : "files");
      openSelection({ kind: "dir", path: rel });
      host.notify(`Created folder ${rel}`, "success");
    } catch (err: any) {
      host.notify(`Folder failed: ${err.message}`, "error");
    }
  }, [targetDir, loadAll, openSelection, host]);

  const uploadFile = useCallback(
    async (file: File) => {
      try {
        const res = await hostApi.fs.upload(targetDir, file);
        host.notify(`Uploaded ${res.path}`, "success");
        await loadAll();
      } catch (err: any) {
        host.notify(`Upload failed: ${err.message}`, "error");
      }
    },
    [targetDir, host, loadAll]
  );

  const toggleTaskInFile = useCallback(
    async (filePath: string, currentMd: string, task: ParsedTask) => {
      const lines = currentMd.split("\n");
      const line = lines[task.lineIndex];
      if (!line) return;
      lines[task.lineIndex] = task.checked ? line.replace(/\[[xX]\]/, "[ ]") : line.replace(/\[ \]/, "[x]");
      const nextMd = lines.join("\n");
      try {
        const res = await hostApi.fs.write(filePath, nextMd);
        notifyFileSavedAcrossTabs("", filePath, nextMd, {
          etag: res.etag,
          mtime: res.mtime,
          size: res.size,
        });
        host.notify(`Updated task in ${filePath.split("/").pop()}`, "success");
        await loadAll();
      } catch (err: any) {
        host.notify(`Failed to save ${filePath}: ${err.message}`, "error");
      }
    },
    [host, loadAll, notifyFileSavedAcrossTabs]
  );

  const openGitModal = useCallback(async () => {
    try {
      const d = await hostApi.fs.gitDiff();
      setGitModal({ diff: d.diff || "(No unstaged diff; check untracked files below)" });
    } catch (err: any) {
      host.notify(`Git diff failed: ${err.message}`, "error");
    }
  }, [host]);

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

  const value = useMemo<WorkshopContextValue>(
    () => ({
      inventory,
      fsTree,
      osTree,
      osAvailable,
      gitStatus,
      loading,
      error,
      warnings,
      treeMode,
      setTreeMode,
      query,
      setQuery,
      expandedKeys,
      toggleExpand,
      expandAncestors,
      activeSelection,
      targetDir,
      setFocusedDir,
      bySpecFile,
      singleEntityBySpecFile,
      projectByDir,
      gitChangedPaths,
      loadAll,
      openSelection,
      openItemById,
      openFilePath,
      openDirPath,
      createFile,
      createFolder,
      uploadFile,
      openGitModal,
      toggleTaskInFile,
      registerEditorHandle,
      notifyFileSavedAcrossTabs,
    }),
    [
      inventory,
      fsTree,
      osTree,
      osAvailable,
      gitStatus,
      loading,
      error,
      warnings,
      treeMode,
      query,
      expandedKeys,
      toggleExpand,
      expandAncestors,
      activeSelection,
      targetDir,
      bySpecFile,
      singleEntityBySpecFile,
      projectByDir,
      gitChangedPaths,
      loadAll,
      openSelection,
      openItemById,
      openFilePath,
      openDirPath,
      createFile,
      createFolder,
      uploadFile,
      openGitModal,
      toggleTaskInFile,
      registerEditorHandle,
      notifyFileSavedAcrossTabs,
    ]
  );

  return (
    <WorkshopContext.Provider value={value}>
      {children}

      {/* Global Git Status & Commit Modal */}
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
    </WorkshopContext.Provider>
  );
};
