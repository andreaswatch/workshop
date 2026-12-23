import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type IDockviewPanelProps,
  type IWatermarkPanelProps,
} from "dockview";
import "dockview/dist/styles/dockview.css";
import {
  AlertTriangle,
  Bot,
  House,
  Layers,
  Mic,
  PanelLeft,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Sun,
  Moon,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { hostApi } from "../sdk/hostApi";
import { IframePluginHost } from "../sdk/IframePluginHost";
import type { AppConfig, HostBridge, PluginActionHandler, PluginManifest, PluginProps, ToastLevel } from "../sdk/types";
import { WorkshopPlugin } from "../plugins/workshop/WorkshopPlugin";
import { WorkshopProvider } from "../plugins/workshop/WorkshopContext";
import { WorkshopSidebar } from "../plugins/workshop/WorkshopSidebar";
import { panelIdForSelection, type ExplorerSelection } from "../plugins/workshop/types";
import { SolidCraftPlugin } from "../plugins/solidcraft/SolidCraftPlugin";
import { TerminalPlugin } from "../plugins/terminal/TerminalPlugin";
import { AcpChatPlugin } from "../plugins/acp/AcpChatPlugin";
import { OpenWebUiPlugin } from "../plugins/openwebui/OpenWebUiPlugin";
import { AgentSidebar } from "./AiSidebar";
import { VoiceOverlay } from "./VoiceOverlay";
import { PluginIcon } from "./PluginIcon";
import {
  SidebarContextMenu,
  type SidebarContextMenuState,
  SidebarDragOverlay,
  type SidebarDragState,
  type SidebarDropAction,
  SidebarIcon,
} from "./SidebarChrome";
import {
  clampSidebarWidth,
  collapseSideInLayout,
  createDefaultSidebarLayout,
  getOppositeSide,
  getSidebarSide,
  getSidebarsOnSide,
  isSideOpen,
  isSidebarVisible,
  loadSidebarLayout,
  moveSidebarToSide,
  openSidebarInLayout,
  saveSidebarLayout,
  SIDEBAR_BY_ID,
  type SidebarId,
  type SidebarLayoutState,
  type SidebarSide,
  toggleSidebarInLayout,
} from "./sidebarLayout";
import { applyTheme, getTheme, type Theme } from "./theme";
import { loadSessionName, saveSessionName, useBridge, type BridgeStatePayload } from "./useBridge";
import { AgentAccessSection } from "./AgentAccessSection";

interface ToastItem {
  id: string;
  message: string;
  level: ToastLevel;
}

interface OpenPanelRecord {
  panelId: string;
  pluginId: string;
  title: string;
  filePath?: string;
  summary?: string;
  params: Record<string, any>;
}

const BUILTIN_COMPONENTS: Record<string, React.FC<PluginProps>> = {
  openwebui: OpenWebUiPlugin,
  acp: AcpChatPlugin,
  workshop: WorkshopPlugin,
  terminal: TerminalPlugin,
  solidcraft: SolidCraftPlugin,
};

const INITIAL_PROJECTS_SELECTION: ExplorerSelection = { kind: "section", section: "projects" };

interface PluginRegistryState {
  plugins: PluginManifest[];
  loaded: boolean;
  error: string | null;
}

/**
 * Live plugin registry shared with Dockview panel components.
 *
 * Dockview captures a panel's component function when the panel is created, so
 * closures over React state freeze at mount time. Panels therefore read the
 * registry through useSyncExternalStore, which re-renders them even when
 * Dockview never passes fresh props. There is no hard-coded fallback list:
 * until /api/plugins answers the UI shows a loading state, and on failure an
 * error state with details and a retry.
 */
let pluginRegistryState: PluginRegistryState = { plugins: [], loaded: false, error: null };
const pluginRegistryListeners = new Set<() => void>();

function updatePluginRegistry(next: Partial<PluginRegistryState>): void {
  pluginRegistryState = { ...pluginRegistryState, ...next };
  pluginRegistryListeners.forEach((listener) => listener());
}

function subscribePluginRegistry(listener: () => void): () => void {
  pluginRegistryListeners.add(listener);
  return () => pluginRegistryListeners.delete(listener);
}

function usePluginRegistry(): PluginRegistryState {
  return useSyncExternalStore(subscribePluginRegistry, () => pluginRegistryState);
}

/** Shown when a panel is opened for a plugin that the registry does not know. */
const PluginUnavailablePanel: React.FC<{ pluginId: string }> = ({ pluginId }) => {
  const registry = usePluginRegistry();
  return (
    <div className="ws-watermark">
      <div className="ws-watermark-inner">
        <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--red)" }}>
          <AlertTriangle size={16} />
          <strong>Plugin &quot;{pluginId}&quot; is not available</strong>
        </div>
        <div className="ws-card-sub">
          {registry.error
            ? `The plugin registry could not be loaded: ${registry.error}`
            : registry.loaded
              ? "It is not installed or its manifest is invalid — check plugins/ and data/plugins/ (invalid manifests are skipped silently by the backend)."
              : "The plugin registry is still loading; retry in a moment."}
        </div>
      </div>
    </div>
  );
};

const INITIAL_PROJECTS_PANEL_ID = panelIdForSelection(INITIAL_PROJECTS_SELECTION);
const HOME_PANEL_ID = "panel-home";

function normalizePluginId(pluginId: string): string {
  // Backward-compatible alias after merging Files & Editor into Workshop
  return pluginId === "files" ? "workshop" : pluginId;
}

function useIsMobile() {
  const [mobile, setMobile] = useState(() => window.innerWidth < 768);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const onChange = () => setMobile(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return mobile;
}

function matchPluginForFile(plugins: PluginManifest[], path: string, overrideId?: string): PluginManifest {
  if (overrideId) {
    const normalized = normalizePluginId(overrideId);
    const found = plugins.find((p) => p.id === normalized);
    if (found) return found;
  }
  const lower = path.toLowerCase();
  let best: { plugin: PluginManifest; extLen: number } | null = null;
  for (const p of plugins) {
    for (const ext of p.fileExtensions || []) {
      const e = ext.toLowerCase();
      if (lower.endsWith(e) && (!best || e.length > best.extLen)) {
        best = { plugin: p, extLen: e.length };
      }
    }
  }
  if (best) return best.plugin;
  return plugins.find((p) => p.id === "workshop") || plugins[0];
}

function resolveDesiredPanelId(
  plugin: PluginManifest,
  params: Record<string, any>,
  existingPanels: OpenPanelRecord[]
): { panelId: string; title: string; normalizedParams: Record<string, any> } {
  const filePath = typeof params.filePath === "string" ? params.filePath.replace(/^\/+/, "") : undefined;
  const dirPath = typeof params.dirPath === "string" ? params.dirPath.replace(/^\/+|\/+$/g, "") : undefined;

  if (typeof params.panelId === "string" && params.panelId) {
    return {
      panelId: params.panelId,
      title: typeof params.title === "string" && params.title ? params.title : plugin.name,
      normalizedParams: params,
    };
  }

  if (plugin.singleton) {
    return {
      panelId: `panel-${plugin.id}`,
      title: typeof params.title === "string" && params.title ? params.title : plugin.name,
      normalizedParams: params,
    };
  }

  if (plugin.id === "workshop") {
    if (params.selection && typeof params.selection === "object" && params.selection.kind) {
      const sel = params.selection as ExplorerSelection;
      return {
        panelId: panelIdForSelection(sel),
        title: typeof params.title === "string" && params.title ? params.title : plugin.name,
        normalizedParams: params,
      };
    }
    if (filePath) {
      const sel: ExplorerSelection = { kind: "file", path: filePath };
      return {
        panelId: panelIdForSelection(sel),
        title: filePath.split("/").pop() || filePath,
        normalizedParams: { ...params, selection: sel, filePath },
      };
    }
    if (dirPath !== undefined) {
      const sel: ExplorerSelection = { kind: "dir", path: dirPath };
      return {
        panelId: panelIdForSelection(sel),
        title: dirPath ? dirPath.split("/").pop() || dirPath : "workshop-data",
        normalizedParams: { ...params, selection: sel, dirPath },
      };
    }
    // Generic openPlugin("workshop") focuses an already-open workshop tab if one exists
    const existingWorkshop = [...existingPanels].reverse().find((p) => p.pluginId === "workshop");
    if (existingWorkshop) {
      return {
        panelId: existingWorkshop.panelId,
        title: existingWorkshop.title,
        normalizedParams: existingWorkshop.params,
      };
    }
    return {
      panelId: INITIAL_PROJECTS_PANEL_ID,
      title: "Projects",
      normalizedParams: { selection: INITIAL_PROJECTS_SELECTION },
    };
  }

  // Non-singleton custom / iframe plugin
  if (typeof params.path === "string" && params.path) {
    const viewPath: string = params.path;
    return {
      panelId: `panel-${plugin.id}:${viewPath}`,
      title:
        typeof params.title === "string" && params.title
          ? params.title
          : `${plugin.shortName || plugin.name} · ${viewPath.split("/").filter(Boolean).pop() || viewPath}`,
      normalizedParams: params,
    };
  }
  if (filePath) {
    return {
      panelId: `panel-${plugin.id}:${filePath}`,
      title: `${plugin.shortName || plugin.name} · ${filePath.split("/").pop() || filePath}`,
      normalizedParams: { ...params, filePath },
    };
  }
  return {
    panelId: `panel-${plugin.id}`,
    title: typeof params.title === "string" && params.title ? params.title : plugin.name,
    normalizedParams: params,
  };
}

export const WorkspaceShell: React.FC = () => {
  const isMobile = useIsMobile();
  const [theme, setThemeState] = useState<Theme>(() => getTheme());
  const [sessionName, setSessionName] = useState<string>(() => loadSessionName());
  const renameSession = useCallback((name: string) => {
    saveSessionName(name);
    setSessionName(name);
  }, []);
  const toggleTheme = useCallback(() => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    applyTheme(next);
    setThemeState(next);
  }, [theme]);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [plugins, setPlugins] = useState<PluginManifest[]>([]);

  // Symmetric Left & Right Sidebar Dock layout state (Desktop)
  const [sidebarLayout, setSidebarLayout] = useState<SidebarLayoutState>(() => loadSidebarLayout());
  const [draggingSideResizer, setDraggingSideResizer] = useState<SidebarSide | null>(null);
  const [suppressSidebarTransition, setSuppressSidebarTransition] = useState(false);
  const [sidebarDrag, setSidebarDrag] = useState<SidebarDragState | null>(null);
  const [sidebarContextMenu, setSidebarContextMenu] = useState<SidebarContextMenuState | null>(null);

  // Mobile toggles (kept separate from desktop dock open/close state)
  const [mobileShowExplorer, setMobileShowExplorer] = useState<boolean>(true);
  const [mobileAiOpen, setMobileAiOpen] = useState<boolean>(false);
  const [mobileOpencodeOpen, setMobileOpencodeOpen] = useState<boolean>(false);
  const [voiceOpen, setVoiceOpen] = useState<boolean>(false);

  // Global hotkey (Alt+V) so Voice Chat stays reachable even if sidebars/rails are hidden.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "v") {
        event.preventDefault();
        setVoiceOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const [openPanels, setOpenPanels] = useState<OpenPanelRecord[]>([
    {
      panelId: HOME_PANEL_ID,
      pluginId: "home",
      title: "Home",
      params: {},
    },
    {
      panelId: INITIAL_PROJECTS_PANEL_ID,
      pluginId: "workshop",
      title: "Projects",
      params: { selection: INITIAL_PROJECTS_SELECTION },
    },
  ]);
  const [activePanelId, setActivePanelId] = useState<string>(HOME_PANEL_ID);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [systemModal, setSystemModal] = useState<{ title: string; body: React.ReactNode } | null>(null);
  const [updatingRepos, setUpdatingRepos] = useState(false);

  const shellRef = useRef<HTMLDivElement | null>(null);
  const mobileNavRef = useRef<HTMLElement | null>(null);
  const dockApiRef = useRef<DockviewApi | null>(null);
  const dockHostRef = useRef<HTMLDivElement | null>(null);
  const actionHandlersRef = useRef<Map<string, PluginActionHandler>>(new Map());
  const fsSubscribersRef = useRef<Set<(ev: { event: string; path: string }) => void>>(new Set());
  const pluginsRef = useRef<PluginManifest[]>(plugins);
  const openPanelsRef = useRef<OpenPanelRecord[]>(openPanels);
  const activePanelIdRef = useRef<string>(activePanelId);
  const sidebarLayoutRef = useRef<SidebarLayoutState>(sidebarLayout);
  const justDraggedSidebarRef = useRef<boolean>(false);

  pluginsRef.current = plugins;
  openPanelsRef.current = openPanels;
  activePanelIdRef.current = activePanelId;
  sidebarLayoutRef.current = sidebarLayout;

  useEffect(() => {
    if (isMobile) {
      setMobileAiOpen(false);
      setMobileOpencodeOpen(false);
    }
  }, [isMobile]);

  // Expose the mobile bottom nav height to CSS so AI drawers never cover it
  useEffect(() => {
    const el = isMobile ? mobileNavRef.current : null;
    const root = document.documentElement;
    if (!el) {
      root.style.removeProperty("--ws-mobile-nav-h");
      return;
    }
    const update = () => root.style.setProperty("--ws-mobile-nav-h", `${el.offsetHeight}px`);
    update();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    if (ro) ro.observe(el);
    return () => {
      ro?.disconnect();
      root.style.removeProperty("--ws-mobile-nav-h");
    };
  }, [isMobile]);

  // Persist desktop sidebar dock configuration across reloads
  useEffect(() => {
    saveSidebarLayout(sidebarLayout);
  }, [sidebarLayout]);

  const loadPlugins = useCallback(() => {
    hostApi
      .fetchPlugins()
      .then((list) => {
        if (!list.length) {
          throw new Error("The plugin registry returned an empty list.");
        }
        setPlugins(list);
        updatePluginRegistry({ plugins: list, loaded: true, error: null });
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[Workshop] Failed to load plugins from /api/plugins: ${message}`);
        updatePluginRegistry({ error: message });
      });
  }, []);

  useEffect(() => {
    hostApi
      .fetchConfig()
      .then((cfg) => {
        setConfig(cfg);
        setConfigError(null);
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[Workshop] Failed to load backend config from /api/config: ${message}`);
        setConfigError(message);
      });
    loadPlugins();
  }, [loadPlugins]);

  // Long-lived tabs keep their plugin list from mount time: refresh it when the
  // tab regains focus so newly installed drop-in plugins show up without a reload.
  useEffect(() => {
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") loadPlugins();
    };
    document.addEventListener("visibilitychange", refreshIfVisible);
    window.addEventListener("focus", refreshIfVisible);
    return () => {
      document.removeEventListener("visibilitychange", refreshIfVisible);
      window.removeEventListener("focus", refreshIfVisible);
    };
  }, [loadPlugins]);

  const flashSuppressSidebarTransition = useCallback(() => {
    setSuppressSidebarTransition(true);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        setSuppressSidebarTransition(false);
      });
    });
  }, []);

  const updateSidebarLayoutInstant = useCallback(
    (updater: (prev: SidebarLayoutState) => SidebarLayoutState) => {
      flashSuppressSidebarTransition();
      setSidebarLayout(updater);
    },
    [flashSuppressSidebarTransition]
  );

  // Keep Dockview sized accurately whenever sidebars open, close, move, switch tabs, or resize
  useEffect(() => {
    if (isMobile) return;
    const el = dockHostRef.current;
    const syncLayout = () => {
      const api = dockApiRef.current;
      const hostEl = dockHostRef.current;
      if (api && hostEl && hostEl.clientWidth > 0 && hostEl.clientHeight > 0) {
        api.layout(hostEl.clientWidth, hostEl.clientHeight);
      }
    };
    const ro = el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncLayout) : null;
    if (ro && el) ro.observe(el);
    const t1 = window.setTimeout(syncLayout, 30);
    const t2 = window.setTimeout(syncLayout, 210);
    return () => {
      ro?.disconnect();
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [
    isMobile,
    sidebarLayout.leftOpen,
    sidebarLayout.rightOpen,
    sidebarLayout.activeLeft,
    sidebarLayout.activeRight,
    sidebarLayout.left,
    sidebarLayout.right,
  ]);

  const notify = useCallback((message: string, level: ToastLevel = "info") => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-4), { id, message, level }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4200);
  }, []);

  const setContextMeta = useCallback(
    (panelId: string, meta: { title?: string; filePath?: string; summary?: string }) => {
      setOpenPanels((prev) =>
        prev.map((p) => {
          if (p.panelId !== panelId) return p;
          return {
            ...p,
            title: meta.title ?? p.title,
            filePath: meta.filePath !== undefined ? meta.filePath : p.filePath,
            summary: meta.summary !== undefined ? meta.summary : p.summary,
          };
        })
      );
      if (meta.title && dockApiRef.current) {
        const panel = dockApiRef.current.getPanel(panelId);
        if (panel) panel.api.setTitle(meta.title);
      }
    },
    []
  );

  const registerActionHandler = useCallback((pluginId: string, handler: PluginActionHandler) => {
    actionHandlersRef.current.set(pluginId, handler);
    return () => {
      if (actionHandlersRef.current.get(pluginId) === handler) {
        actionHandlersRef.current.delete(pluginId);
      }
    };
  }, []);

  const subscribeFsChange = useCallback((cb: (ev: { event: string; path: string }) => void) => {
    fsSubscribersRef.current.add(cb);
    return () => {
      fsSubscribersRef.current.delete(cb);
    };
  }, []);

  const closePanel = useCallback((panelId: string) => {
    const dockPanel = dockApiRef.current?.getPanel(panelId);
    if (dockPanel) {
      dockPanel.api.close();
    }
    setOpenPanels((prev) => {
      const idx = prev.findIndex((p) => p.panelId === panelId);
      if (idx === -1) return prev;
      const next = prev.filter((p) => p.panelId !== panelId);
      if (activePanelIdRef.current === panelId) {
        const fallback = next[Math.min(idx, next.length - 1)] || null;
        setActivePanelId(fallback ? fallback.panelId : "");
      }
      return next;
    });
  }, []);

  const createPanelTab = useCallback((rec: OpenPanelRecord, position?: string) => {
    setOpenPanels((prev) => [...prev, rec]);
    setActivePanelId(rec.panelId);

    const api = dockApiRef.current;
    if (api) {
      const refPanel = api.activePanel;
      const pos =
        position && refPanel && ["right", "left", "bottom", "top"].includes(position)
          ? {
              referencePanel: refPanel,
              direction: (position === "bottom"
                ? "below"
                : position === "top"
                  ? "above"
                  : position) as "right" | "left" | "below" | "above",
            }
          : undefined;
      api.addPanel({
        id: rec.panelId,
        component: "pluginHost",
        title: rec.title,
        renderer: "always",
        params: { pluginId: rec.pluginId, params: rec.params },
        ...(pos ? { position: pos } : {}),
      });
    }
  }, []);

  const openHome = useCallback(
    (position?: string) => {
      const existing = openPanelsRef.current.find((p) => p.panelId === HOME_PANEL_ID);
      if (existing) {
        setActivePanelId(HOME_PANEL_ID);
        dockApiRef.current?.getPanel(HOME_PANEL_ID)?.api.setActive();
        if (isMobile) setMobileShowExplorer(false);
        return;
      }
      createPanelTab({ panelId: HOME_PANEL_ID, pluginId: "home", title: "Home", params: {} }, position);
    },
    [createPanelTab, isMobile]
  );

  const openPlugin = useCallback(
    (pluginId: string, params: Record<string, any> = {}, position?: string) => {
      const normalizedId = normalizePluginId(pluginId);
      const plugin = pluginsRef.current.find((p) => p.id === normalizedId);
      if (!plugin) {
        notify(`Plugin '${pluginId}' is not installed.`, "error");
        return;
      }

      const { panelId: desiredPanelId, title, normalizedParams } = resolveDesiredPanelId(
        plugin,
        params,
        openPanelsRef.current
      );
      const filePath = typeof normalizedParams.filePath === "string" ? normalizedParams.filePath : undefined;
      const existing = openPanelsRef.current.find((p) => p.panelId === desiredPanelId);

      if (existing) {
        setOpenPanels((prev) =>
          prev.map((p) =>
            p.panelId === desiredPanelId
              ? { ...p, params: { ...p.params, ...normalizedParams }, filePath: filePath ?? p.filePath }
              : p
          )
        );
        setActivePanelId(desiredPanelId);
        const dockPanel = dockApiRef.current?.getPanel(desiredPanelId);
        if (dockPanel) {
          dockPanel.api.updateParameters({
            pluginId: plugin.id,
            params: { ...existing.params, ...normalizedParams },
          });
          dockPanel.api.setActive();
        }
        // Forward open_file immediately for singleton editor plugins like SolidCraft
        if (plugin.singleton && filePath && actionHandlersRef.current.has(plugin.id)) {
          Promise.resolve(actionHandlersRef.current.get(plugin.id)!("open_file", { path: filePath })).catch(() => {});
        }
        return;
      }

      createPanelTab(
        {
          panelId: desiredPanelId,
          pluginId: plugin.id,
          title,
          filePath,
          params: normalizedParams,
        },
        position
      );
    },
    [notify, createPanelTab]
  );

  const openFile = useCallback(
    (path: string, pluginId?: string) => {
      const targetPlugin = matchPluginForFile(pluginsRef.current, path, pluginId);
      openPlugin(targetPlugin.id, { filePath: path });
      if (isMobile) {
        setMobileAiOpen(false);
        setMobileShowExplorer(false);
      }
    },
    [openPlugin, isMobile]
  );

  // Sidebar dock manipulation actions (all preserve mounted React trees & iframes)
  const handleToggleSidebar = useCallback(
    (id: SidebarId) => {
      const prev = sidebarLayoutRef.current;
      const side = getSidebarSide(prev, id);
      const switchingSameSideTab =
        (side === "left" && prev.leftOpen && prev.activeLeft !== id) ||
        (side === "right" && prev.rightOpen && prev.activeRight !== id);
      if (switchingSameSideTab) {
        updateSidebarLayoutInstant((cur) => toggleSidebarInLayout(cur, id));
      } else {
        setSidebarLayout((cur) => toggleSidebarInLayout(cur, id));
      }
    },
    [updateSidebarLayoutInstant]
  );

  const handleOpenSidebar = useCallback(
    (id: SidebarId) => {
      const prev = sidebarLayoutRef.current;
      const side = getSidebarSide(prev, id);
      const switchingSameSideTab =
        (side === "left" && prev.leftOpen && prev.activeLeft !== id) ||
        (side === "right" && prev.rightOpen && prev.activeRight !== id);
      if (switchingSameSideTab) {
        updateSidebarLayoutInstant((cur) => openSidebarInLayout(cur, id));
      } else {
        setSidebarLayout((cur) => openSidebarInLayout(cur, id));
      }
    },
    [updateSidebarLayoutInstant]
  );

  const handleCollapseSide = useCallback((side: SidebarSide) => {
    setSidebarLayout((cur) => collapseSideInLayout(cur, side));
  }, []);

  const handleMoveSidebarToSide = useCallback(
    (id: SidebarId, targetSide: SidebarSide) => {
      updateSidebarLayoutInstant((cur) => moveSidebarToSide(cur, id, targetSide));
    },
    [updateSidebarLayoutInstant]
  );

  const handleResetSidebarLayout = useCallback(() => {
    updateSidebarLayoutInstant(() => createDefaultSidebarLayout());
    notify("Sidebar layout reset to default", "info");
  }, [updateSidebarLayoutInstant, notify]);

  const handleOpenSidebarContextMenu = useCallback((id: SidebarId, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setSidebarContextMenu({ sidebarId: id, x: e.clientX, y: e.clientY });
  }, []);

  // Pointer-based drag-and-drop for moving or docking any sidebar left <-> right
  const handleStartSidebarDrag = useCallback(
    (sidebarId: SidebarId, e: React.PointerEvent) => {
      if (isMobile || e.button !== 0) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const sourceSide = getSidebarSide(sidebarLayoutRef.current, sidebarId);
      let dragActive = false;
      let latestDrop: SidebarDropAction = null;

      const hitDropZone = (x: number, y: number): SidebarDropAction => {
        const zones = shellRef.current?.querySelectorAll<HTMLElement>("[data-sidebar-drop]");
        if (!zones) return null;
        for (const el of zones) {
          const rect = el.getBoundingClientRect();
          if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
            return (el.dataset.sidebarDrop as SidebarDropAction) || null;
          }
        }
        return null;
      };

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onCancel);
        window.removeEventListener("keydown", onKeyDown);
      };

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") {
          cleanup();
          setSidebarDrag(null);
        }
      };

      const onMove = (ev: PointerEvent) => {
        if (!dragActive) {
          if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
          dragActive = true;
          setSidebarContextMenu(null);
          setSidebarDrag({
            sidebarId,
            sourceSide,
            clientX: ev.clientX,
            clientY: ev.clientY,
            activeDrop: null,
          });
          return;
        }
        latestDrop = hitDropZone(ev.clientX, ev.clientY);
        setSidebarDrag({
          sidebarId,
          sourceSide,
          clientX: ev.clientX,
          clientY: ev.clientY,
          activeDrop: latestDrop,
        });
      };

      const onUp = () => {
        cleanup();
        if (!dragActive) return;
        justDraggedSidebarRef.current = true;
        window.setTimeout(() => {
          justDraggedSidebarRef.current = false;
        }, 0);
        setSidebarDrag(null);

        if (latestDrop === "dock-left") {
          handleMoveSidebarToSide(sidebarId, "left");
        } else if (latestDrop === "dock-right") {
          handleMoveSidebarToSide(sidebarId, "right");
        }
      };

      const onCancel = () => {
        cleanup();
        if (dragActive) setSidebarDrag(null);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("keydown", onKeyDown);
    },
    [isMobile, handleMoveSidebarToSide]
  );

  const hostBridge = useMemo<HostBridge>(
    () => ({
      openPlugin,
      openFile,
      closePanel,
      notify,
      setContextMeta,
      registerActionHandler,
      subscribeFsChange,
    }),
    [openPlugin, openFile, closePanel, notify, setContextMeta, registerActionHandler, subscribeFsChange]
  );

  const activePanel = openPanels.find((p) => p.panelId === activePanelId) || openPanels[0] || null;
  const activePlugin = plugins.find((p) => p.id === activePanel?.pluginId) || plugins[0];

  const explorerSide = getSidebarSide(sidebarLayout, "explorer");
  const aiSide = getSidebarSide(sidebarLayout, "ai");
  const opencodeSide = getSidebarSide(sidebarLayout, "opencode");
  const explorerVisibleDesktop = isSidebarVisible(sidebarLayout, "explorer");
  const aiVisibleDesktop = isSidebarVisible(sidebarLayout, "ai");
  const opencodeVisibleDesktop = isSidebarVisible(sidebarLayout, "opencode");
  const leftDockVisible = isSideOpen(sidebarLayout, "left");
  const rightDockVisible = isSideOpen(sidebarLayout, "right");

  const bridgeState = useMemo<BridgeStatePayload>(
    () => ({
      device: isMobile ? "mobile" : "desktop",
      activePanelId: activePanel?.panelId ?? null,
      activePluginId: activePanel?.pluginId ?? null,
      activeFile: activePanel?.filePath ?? null,
      activeSummary: activePanel?.summary ?? null,
      aiSidebarOpen: isMobile ? mobileAiOpen : aiVisibleDesktop,
      opencodeSidebarOpen: isMobile ? mobileOpencodeOpen : opencodeVisibleDesktop,
      sidebars: {
        left: sidebarLayout.left,
        right: sidebarLayout.right,
        activeLeft: sidebarLayout.activeLeft,
        activeRight: sidebarLayout.activeRight,
        leftOpen: sidebarLayout.leftOpen,
        rightOpen: sidebarLayout.rightOpen,
      },
      openPanels: openPanels.map((p) => ({
        panelId: p.panelId,
        pluginId: p.pluginId,
        title: p.title,
        filePath: p.filePath,
      })),
      plugins: plugins.map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        fileExtensions: p.fileExtensions || [],
        agentActions: p.agentActions || [],
      })),
    }),
    [isMobile, activePanel, mobileAiOpen, mobileOpencodeOpen, aiVisibleDesktop, opencodeVisibleDesktop, sidebarLayout, openPanels, plugins]
  );

  const executeBridgeRpc = useCallback(
    async (method: string, params: Record<string, any>) => {
      switch (method) {
        case "ui.get_state":
          return bridgeState;
        case "ui.open_plugin": {
          const pid = String(params.plugin_id || "");
          if (!pid) throw new Error("plugin_id is required");
          if (normalizePluginId(pid) === "home") {
            openHome(params.position);
            return { ok: true, plugin_id: "home" };
          }
          openPlugin(pid, params.params || {}, params.position);
          return { ok: true, plugin_id: pid };
        }
        case "ui.open_file": {
          const path = String(params.path || "");
          if (!path) throw new Error("path is required");
          openFile(path, params.plugin_id);
          return { ok: true, path };
        }
        case "ui.focus_panel": {
          const panelId = String(params.panel_id || "");
          const exists = openPanelsRef.current.find((p) => p.panelId === panelId);
          if (!exists) throw new Error(`Panel '${panelId}' not found`);
          setActivePanelId(panelId);
          dockApiRef.current?.getPanel(panelId)?.api.setActive();
          if (isMobile) setMobileShowExplorer(false);
          return { ok: true, panel_id: panelId };
        }
        case "ui.close_panel": {
          const panelId = String(params.panel_id || "");
          closePanel(panelId);
          return { ok: true, panel_id: panelId };
        }
        case "ui.move_sidebar": {
          const sid = String(params.sidebar_id || "") as SidebarId;
          const side = String(params.side || "") as SidebarSide;
          if (!SIDEBAR_BY_ID[sid]) throw new Error(`Unknown sidebar '${sid}'`);
          if (side !== "left" && side !== "right") throw new Error("side must be 'left' or 'right'");
          handleMoveSidebarToSide(sid, side);
          return { ok: true, sidebar_id: sid, side };
        }
        case "ui.notify": {
          notify(String(params.message || ""), (params.level as ToastLevel) || "info");
          return { ok: true };
        }
        case "plugin.call": {
          const rawPid = String(params.plugin_id || "");
          const pid = normalizePluginId(rawPid);
          const action = String(params.action || "");
          if (!pid || !action) throw new Error("plugin_id and action are required");

          // Automatically open the target plugin if it isn't mounted yet
          if (!actionHandlersRef.current.has(pid)) {
            openPlugin(pid);
            for (let i = 0; i < 30; i++) {
              await new Promise((r) => setTimeout(r, 120));
              if (actionHandlersRef.current.has(pid)) break;
            }
          }
          const handler = actionHandlersRef.current.get(pid);
          if (!handler) throw new Error(`Plugin '${rawPid}' is not active or has no action handler`);
          return await handler(action, params.params || {});
        }
        default:
          throw new Error(`Unsupported RPC method: ${method}`);
      }
    },
    [
      bridgeState,
      openPlugin,
      openHome,
      openFile,
      closePanel,
      notify,
      isMobile,
      handleMoveSidebarToSide,
    ]
  );

  const handleFsChanged = useCallback((ev: { event: string; path: string }) => {
    fsSubscribersRef.current.forEach((cb) => {
      try {
        cb(ev);
      } catch {
        // ignore subscriber errors
      }
    });
  }, []);

  const { status: bridgeStatus, clientId: bridgeClientId } = useBridge(
    isMobile ? "mobile" : "desktop",
    bridgeState,
    executeBridgeRpc,
    handleFsChanged,
    sessionName
  );

  // Desktop Left / Right Sidebar resize drag (dynamically targets whichever sidebar is active on that side)
  useEffect(() => {
    if (!draggingSideResizer) return;
    const side = draggingSideResizer;
    const onMove = (e: MouseEvent) => {
      const cur = sidebarLayoutRef.current;
      const targetId = side === "left" ? cur.activeLeft : cur.activeRight;
      if (!targetId) return;
      const railWidth = 54;
      const otherSide = getOppositeSide(side);
      const otherActive = otherSide === "left" ? cur.activeLeft : cur.activeRight;
      const otherWidth = isSideOpen(cur, otherSide) && otherActive ? cur.widths[otherActive] : 0;
      const rawWidth = side === "left" ? e.clientX - railWidth : window.innerWidth - e.clientX;
      const def = SIDEBAR_BY_ID[targetId];
      const maxAvailable = Math.max(def.minWidth, window.innerWidth - railWidth - otherWidth - 200);
      const next = Math.min(maxAvailable, clampSidebarWidth(targetId, rawWidth));
      setSidebarLayout((prev) =>
        prev.widths[targetId] === next
          ? prev
          : {
              ...prev,
              widths: {
                ...prev.widths,
                [targetId]: next,
              },
            }
      );
    };
    const onUp = () => {
      setDraggingSideResizer(null);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [draggingSideResizer]);

  // Shared start-page content (Home tab and dock watermark): installed plugins & agent MCP control.
  // Takes the live registry as an argument so Dockview's frozen panel closures still re-render.
  const renderHomeContent = useCallback((registry: PluginRegistryState) => {
    const antigravityMcpSnippet = JSON.stringify(
      {
        mcpServers: {
          "workshop-ui": {
            command: "/path/to/workshop/.venv/bin/python",
            args: ["/path/to/workshop/scripts/workshop_mcp.py"],
            env: { WORKSHOP_UI_URL: "http://127.0.0.1:8090" },
          },
        },
      },
      null,
      2
    );
    const opencodeMcpSnippet = JSON.stringify(
      {
        mcp: {
          "workshop-ui": {
            type: "local",
            command: ["/path/to/workshop/.venv/bin/python", "/path/to/workshop/scripts/workshop_mcp.py"],
            environment: { WORKSHOP_UI_URL: "http://127.0.0.1:8090" },
            enabled: true,
          },
        },
      },
      null,
      2
    );
    return (
      <div className="ws-watermark-inner">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Puzzle size={22} color="var(--accent)" />
            <h3 style={{ margin: 0 }}>Installed Plugins &amp; Agent MCP Control</h3>
          </div>
          <button className="btn" onClick={loadPlugins} title="Reload the plugin registry from /api/plugins">
            <RefreshCw size={14} /> Refresh
          </button>
        </div>

        <div className="ws-card-sub">
          UI build {__APP_BUILD__} ·{" "}
          {registry.loaded
            ? `${registry.plugins.length} plugins loaded from /api/plugins`
            : registry.error
              ? "plugin registry unavailable"
              : "loading plugins…"}
        </div>

        {registry.error && (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 8,
              padding: "12px 14px",
              borderRadius: 10,
              background: "var(--red-soft)",
              border: "1px solid var(--red)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, color: "var(--red)" }}>
              <AlertTriangle size={16} />
              <strong>Failed to load the plugin registry</strong>
            </div>
            <div className="ws-card-sub">
              The plugin list from <code>/api/plugins</code> could not be loaded:
            </div>
            <pre className="ws-pre" style={{ margin: 0 }}>{registry.error}</pre>
            <div className="ws-card-sub">How to proceed:</div>
            <ol className="ws-card-sub" style={{ margin: 0, paddingLeft: 20 }}>
              <li>
                Check the backend: <code>systemctl --user status workshop-web.service</code>
              </li>
              <li>
                Check the logs: <code>journalctl --user -u workshop-web.service -n 100</code>
              </li>
              <li>
                Open <code>/api/plugins</code> directly to inspect the raw response.
              </li>
              <li>
                Validate <code>manifest.json</code> files in <code>plugins/</code> and <code>data/plugins/</code> -
                invalid manifests are skipped silently by the backend.
              </li>
            </ol>
            <button className="btn" onClick={loadPlugins} style={{ alignSelf: "flex-start" }}>
              <RefreshCw size={14} /> Retry loading plugins
            </button>
          </div>
        )}

        {!registry.loaded && !registry.error && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "12px 14px",
              borderRadius: 10,
              background: "var(--bg-elevated)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            <RefreshCw size={15} className="ws-spin" />
            <span>Loading plugins from /api/plugins…</span>
          </div>
        )}

        {configError && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "10px 14px",
              borderRadius: 10,
              background: "var(--amber-soft)",
              border: "1px solid var(--amber)",
              color: "var(--text-secondary)",
            }}
          >
            <AlertTriangle size={15} color="var(--amber)" />
            <span>
              Backend config unavailable (<code>/api/config</code>): {configError} — agent control below uses default
              values.
            </span>
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {registry.plugins.map((p) => (
            <div
              key={p.id}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 10,
                padding: "10px 12px",
                borderRadius: 10,
                background: "var(--bg-elevated)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <PluginIcon icon={p.icon} size={15} />
                  <strong>{p.name}</strong>
                  <span className="badge badge-id">{p.id}</span>
                  <span className="badge">{p.kind}</span>
                  {p.source && <span className="badge">{p.source}</span>}
                </div>
                <div className="ws-card-sub" style={{ marginTop: 4 }}>
                  {p.description || "Custom workshop plugin"}
                </div>
                {p.fileExtensions && p.fileExtensions.length > 0 && (
                  <div className="ws-card-tags" style={{ marginTop: 6 }}>
                    {p.fileExtensions.map((ext) => (
                      <span key={ext} className="badge mono">
                        {ext}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              <button className="btn" onClick={() => openPlugin(p.id)}>
                Open
              </button>
            </div>
          ))}
        </div>

        <div>
          <strong style={{ display: "block", marginBottom: 6 }}>Antigravity Sidebar Control (MCP Config)</strong>
          <p className="ws-card-sub" style={{ marginTop: 0 }}>
            Add this entry to <code>~/.gemini/config/mcp_config.json</code> on your host so <code>agy --hub</code> can
            inspect and control every open plugin &amp; SolidCraft live:
          </p>
          <pre className="ws-pre">{antigravityMcpSnippet}</pre>
        </div>

        <div>
          <strong style={{ display: "block", marginBottom: 6 }}>OpenCode Sidebar Control (MCP Config)</strong>
          <p className="ws-card-sub" style={{ marginTop: 0 }}>
            Add this entry to <code>~/.config/opencode/opencode.jsonc</code> so OpenCode gets the same live UI tools:
          </p>
          <pre className="ws-pre">{opencodeMcpSnippet}</pre>
        </div>

        <AgentAccessSection
          mcpPath={config?.mcp_path || "/mcp"}
          clientId={bridgeClientId}
          sessionName={sessionName}
          onRenameSession={renameSession}
        />
      </div>
    );
  }, [loadPlugins, openPlugin, config, bridgeClientId, sessionName, renameSession]);

  const HomePanel = useCallback(() => {
    const registry = usePluginRegistry();
    return <div className="ws-watermark">{renderHomeContent(registry)}</div>;
  }, [renderHomeContent]);

  // Dockview panel renderer
  const renderPluginById = useCallback(
    (pluginId: string, panelId: string, params: Record<string, any>) => {
      if (pluginId === "home") {
        return <HomePanel />;
      }
      const plugin = pluginsRef.current.find((p) => p.id === pluginId);
      if (!plugin) {
        return <PluginUnavailablePanel pluginId={pluginId} />;
      }
      const Builtin = BUILTIN_COMPONENTS[plugin.id];
      if (Builtin) {
        return <Builtin host={hostBridge} panelId={panelId} plugin={plugin} params={params} isMobile={isMobile} />;
      }
      return <IframePluginHost host={hostBridge} panelId={panelId} plugin={plugin} params={params} isMobile={isMobile} />;
    },
    [hostBridge, isMobile, HomePanel]
  );

  const dockComponents = useMemo(
    () => ({
      pluginHost: (props: IDockviewPanelProps<{ pluginId: string; params: Record<string, any> }>) => {
        const { pluginId, params } = props.params;
        return renderPluginById(pluginId, props.api.id, params || {});
      },
    }),
    [renderPluginById]
  );

  const WatermarkPanel: React.FC<IWatermarkPanelProps> = HomePanel;

  const handleDockReady = useCallback((event: DockviewReadyEvent) => {
    const api = event.api;
    dockApiRef.current = api;

    // Seed initial panels with renderer: "always" so every tab stays alive in RAM in the background
    for (const rec of openPanelsRef.current) {
      if (!api.getPanel(rec.panelId)) {
        api.addPanel({
          id: rec.panelId,
          component: "pluginHost",
          title: rec.title,
          renderer: "always",
          params: { pluginId: rec.pluginId, params: rec.params },
        });
      }
    }
    const active = api.getPanel(activePanelIdRef.current);
    if (active) active.api.setActive();

    api.onDidActivePanelChange((panel) => {
      setActivePanelId(panel ? panel.id : "");
    });
    api.onDidRemovePanel((panel) => {
      setOpenPanels((prev) => prev.filter((p) => p.panelId !== panel.id));
    });
  }, []);

  const handleUpdateRepos = async () => {
    setUpdatingRepos(true);
    try {
      const data = await hostApi.updateRepos();
      const details = (data.results || [])
        .map((r: any) => `[${r.repo}] (exit ${r.returncode})\n${r.stdout || r.stderr || "(no output)"}`)
        .join("\n\n");
      setSystemModal({
        title: data.ok ? "Repositories Updated" : "Update Failed",
        body: (
          <>
            <pre className="ws-pre">{details}</pre>
            <p className="ws-card-sub">Click Restart Server if backend scripts changed.</p>
          </>
        ),
      });
      notify(data.ok ? "Repositories updated" : "Repository update had errors", data.ok ? "success" : "warning");
    } catch (err: any) {
      notify(`Update failed: ${err.message}`, "error");
    } finally {
      setUpdatingRepos(false);
    }
  };

  const handleRestartServer = async () => {
    notify("Restarting Workshop Web OS...", "info");
    try {
      await hostApi.restartServer();
    } catch {
      // expected when server restarts
    }
    const poll = window.setInterval(async () => {
      try {
        const res = await fetch("/api/config", { cache: "no-store" });
        if (res.ok) {
          window.clearInterval(poll);
          location.reload();
        }
      } catch {
        // waiting
      }
    }, 600);
  };

  const activeContextLabel = activePanel
    ? activePanel.filePath
      ? `${activePlugin?.shortName || activePanel.pluginId} · ${activePanel.filePath.split("/").pop()}`
      : activePanel.summary || activePanel.title
    : "Workspace";

  const isDraggingAnyResizer = draggingSideResizer !== null;

  const renderSideResizer = (side: SidebarSide) => {
    const open = side === "left" ? leftDockVisible : rightDockVisible;
    if (!open) return null;
    const activeId = side === "left" ? sidebarLayout.activeLeft : sidebarLayout.activeRight;
    return (
      <div
        className={`ws-resizer ${draggingSideResizer === side ? "dragging" : ""}`}
        style={{ order: side === "left" ? 11 : 29 }}
        onMouseDown={() => setDraggingSideResizer(side)}
        title={`Drag to resize ${activeId ? SIDEBAR_BY_ID[activeId].title : "sidebar"}`}
      />
    );
  };

  const renderSidebarRail = (side: SidebarSide) => {
    const isLeft = side === "left";
    const docked = getSidebarsOnSide(sidebarLayout, side);
    if (!isLeft && docked.length === 0) return null;
    return (
      <nav
        className={`ws-rail ${isLeft ? "" : "ws-rail-right"}`}
        style={isLeft ? undefined : { order: 40 }}
        aria-label={`${isLeft ? "Left" : "Right"} Sidebar Rail`}
      >
        {isLeft && (
          <div className="ws-rail-brand" title="Workshop Web OS v2">
            WS
          </div>
        )}

        {/* Home tab shortcut */}
        {isLeft && (
          <button
            id="rail-home"
            className={`ws-rail-btn ${activePanel?.panelId === HOME_PANEL_ID ? "active" : ""}`}
            title="Open Home"
            onClick={() => openHome()}
          >
            <House size={19} />
          </button>
        )}

        {/* Toggles for the sidebars docked on this side only */}
        {docked.map((id) => {
          const def = SIDEBAR_BY_ID[id];
          const visible = isSidebarVisible(sidebarLayout, id);
          return (
            <React.Fragment key={id}>
              <button
                id={`rail-toggle-${id}`}
                className={`ws-rail-btn ${visible ? "active" : ""}`}
                title={`${visible ? "Collapse" : "Open"} ${def.title} Sidebar`}
                onClick={() => handleToggleSidebar(id)}
                onContextMenu={(e) => handleOpenSidebarContextMenu(id, e)}
              >
                <SidebarIcon id={id} size={19} />
              </button>
              {id === "opencode" && (
                <button
                  id="rail-toggle-voice"
                  className={`ws-rail-btn ${voiceOpen ? "active" : ""}`}
                  title={voiceOpen ? "Close Voice Chat" : "Open Voice Chat"}
                  aria-pressed={voiceOpen}
                  onClick={() => setVoiceOpen((v) => !v)}
                >
                  <Mic size={17} />
                </button>
              )}
            </React.Fragment>
          );
        })}

        {isLeft && (
          <>
            <div className="ws-rail-spacer" />
            <div className="ws-rail-sep" />

            {/* System utilities */}
            <button
              id="rail-toggle-theme"
              className="ws-rail-btn"
              title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
              onClick={toggleTheme}
            >
              {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
            </button>
            <button
              id="rail-update"
              className="ws-rail-btn"
              title="Git Pull Workshop & Data Repos"
              disabled={updatingRepos}
              onClick={handleUpdateRepos}
            >
              <RefreshCw size={17} />
            </button>
            <button
              id="rail-restart"
              className="ws-rail-btn"
              title="Restart Workshop Server"
              onClick={handleRestartServer}
            >
              <RotateCcw size={17} />
            </button>
          </>
        )}
      </nav>
    );
  };

  const handleMobileAfterNavigate = useCallback(() => {
    if (isMobile) {
      setMobileShowExplorer(false);
      setMobileAiOpen(false);
    }
  }, [isMobile]);

  return (
    <WorkshopProvider
      host={hostBridge}
      plugins={plugins}
      activePanel={activePanel}
      onAfterNavigate={handleMobileAfterNavigate}
    >
      <div
        ref={shellRef}
        className={`ws-shell ${isDraggingAnyResizer ? "is-dragging" : ""} ${sidebarDrag ? "is-sidebar-dragging" : ""} ${suppressSidebarTransition ? "no-sidebar-transition" : ""}`}
      >
        {/* Desktop Sidebar Rails: each side only manages its own docked sidebars */}
        {!isMobile && renderSidebarRail("left")}

        {/* Desktop Workshop Explorer Sidebar (docks left or right) */}
        {!isMobile && (
          <WorkshopSidebar
            isMobile={false}
            open={explorerVisibleDesktop}
            width={sidebarLayout.widths.explorer}
            side={explorerSide}
            draggingResizer={draggingSideResizer === explorerSide || suppressSidebarTransition}
            onCollapse={() => handleCollapseSide(explorerSide)}
            onMoveToOpposite={() => handleMoveSidebarToSide("explorer", getOppositeSide(explorerSide))}
            onStartDrag={handleStartSidebarDrag}
            onOpenContextMenu={handleOpenSidebarContextMenu}
          />
        )}
        {!isMobile && renderSideResizer("left")}

        {/* Center Editor Tab Area (Desktop Keep-Alive Dockview OR Mobile Keep-Alive Stage) */}
        <div className="ws-main-area">
          {isMobile ? (
            <>
              <header className="ws-mobile-topbar">
                <div className="ws-mobile-title">
                  {!mobileShowExplorer && (
                    <button
                      className="btn btn-ghost btn-icon"
                      title="Workshop Explorer"
                      onClick={() => setMobileShowExplorer(true)}
                    >
                      <PanelLeft size={16} />
                    </button>
                  )}
                  <PluginIcon
                    icon={mobileShowExplorer ? "wrench" : activePanel?.pluginId === "home" ? "home" : activePlugin?.icon}
                    size={17}
                  />
                  <span>{mobileShowExplorer ? "Workshop" : activePanel?.title || "Workshop OS"}</span>
                </div>
                <div className="plugin-toolbar-group">
                  <button
                    className="btn btn-ghost btn-icon"
                    title={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
                    onClick={toggleTheme}
                  >
                    {theme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
                  </button>
                </div>
              </header>

              {/* Mobile Open Tabs Strip (when viewing editors & >1 tab open in RAM) */}
              {!mobileShowExplorer && openPanels.length > 1 && (
                <div className="ws-mobile-tabs" role="tablist" aria-label="Open editor tabs">
                  {openPanels.map((rec) => {
                    const isCurrent = rec.panelId === activePanel?.panelId;
                    return (
                      <div
                        key={rec.panelId}
                        role="tab"
                        aria-selected={isCurrent}
                        className={`ws-mobile-tab ${isCurrent ? "active" : ""}`}
                        onClick={() => setActivePanelId(rec.panelId)}
                      >
                        <span className="ws-mobile-tab-title">{rec.title}</span>
                        <button
                          className="ws-mobile-tab-close"
                          title={`Close ${rec.title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            closePanel(rec.panelId);
                          }}
                        >
                          <X size={11} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Keep BOTH the Workshop Browser AND every open Editor Tab mounted in RAM */}
              <div className="ws-mobile-stage">
                <div className={`ws-mobile-pane ${mobileShowExplorer ? "" : "hidden"}`}>
                  <WorkshopSidebar
                    isMobile={true}
                    open={true}
                    width={0}
                    onCollapse={() => setMobileShowExplorer(false)}
                  />
                </div>
                {openPanels.map((rec) => {
                  const isCurrent = !mobileShowExplorer && rec.panelId === activePanel?.panelId;
                  return (
                    <div key={rec.panelId} className={`ws-mobile-pane ${isCurrent ? "" : "hidden"}`}>
                      {renderPluginById(rec.pluginId, rec.panelId, rec.params)}
                    </div>
                  );
                })}
              </div>

              <nav ref={mobileNavRef} className="ws-mobile-nav" aria-label="Mobile Navigation">
                <button
                  id="mobile-nav-workshop"
                  className={`ws-mobile-nav-btn ${mobileShowExplorer && !mobileAiOpen && !mobileOpencodeOpen ? "active" : ""}`}
                  onClick={() => {
                    setMobileAiOpen(false);
                    setMobileOpencodeOpen(false);
                    setMobileShowExplorer(true);
                  }}
                >
                  <Wrench size={18} />
                  <span>Workshop</span>
                </button>
                {openPanels.length > 0 && (
                  <button
                    id="mobile-nav-editor"
                    className={`ws-mobile-nav-btn ${
                      !mobileShowExplorer && activePanel?.pluginId === "workshop" && !mobileAiOpen && !mobileOpencodeOpen ? "active" : ""
                    }`}
                    onClick={() => {
                      setMobileAiOpen(false);
                      setMobileOpencodeOpen(false);
                      setMobileShowExplorer(false);
                      if (activePanel?.pluginId !== "workshop") {
                        openPlugin("workshop");
                      }
                    }}
                  >
                    <Layers size={18} />
                    <span>Editor</span>
                  </button>
                )}
                <button
                  id="mobile-nav-ai"
                  className={`ws-mobile-nav-btn ${mobileAiOpen ? "active" : ""}`}
                  onClick={() => {
                    setMobileOpencodeOpen(false);
                    setMobileAiOpen(true);
                  }}
                >
                  <Bot size={18} />
                  <span>Antigravity</span>
                </button>
                <button
                  id="mobile-nav-opencode"
                  className={`ws-mobile-nav-btn ${mobileOpencodeOpen ? "active" : ""}`}
                  onClick={() => {
                    setMobileAiOpen(false);
                    setMobileOpencodeOpen(true);
                  }}
                >
                  <Terminal size={18} />
                  <span>OpenCode</span>
                </button>
              </nav>
            </>
          ) : (
            <div ref={dockHostRef} className="ws-dock-host">
              <DockviewReact
                theme={{ name: "workshop", className: "dockview-theme-workshop" }}
                defaultRenderer="always"
                components={dockComponents}
                watermarkComponent={WatermarkPanel}
                onReady={handleDockReady}
              />
            </div>
          )}
        </div>

        {!isMobile && renderSideResizer("right")}

        {/* Persistent AI Sidebars: Antigravity and OpenCode (Desktop docks left/right, mobile drawers) */}
        <AgentSidebar
          agentId="ai"
          agentsBaseUrl={config?.agents_url || ""}
          opencodeBaseUrl=""
          isMobile={isMobile}
          open={isMobile ? mobileAiOpen : aiVisibleDesktop}
          width={sidebarLayout.widths.ai}
          side={aiSide}
          draggingResizer={draggingSideResizer === aiSide || suppressSidebarTransition}
          bridgeStatus={bridgeStatus}
          activeContextLabel={activeContextLabel}
          onClose={() => (isMobile ? setMobileAiOpen(false) : handleCollapseSide(aiSide))}
          onMoveToOpposite={() => handleMoveSidebarToSide("ai", getOppositeSide(aiSide))}
          onStartDrag={handleStartSidebarDrag}
          onOpenContextMenu={handleOpenSidebarContextMenu}
          onOpenPlugin={openPlugin}
        />
        <AgentSidebar
          agentId="opencode"
          agentsBaseUrl=""
          opencodeBaseUrl={config?.opencode_url || ""}
          isMobile={isMobile}
          open={isMobile ? mobileOpencodeOpen : opencodeVisibleDesktop}
          width={sidebarLayout.widths.opencode}
          side={opencodeSide}
          draggingResizer={draggingSideResizer === opencodeSide || suppressSidebarTransition}
          bridgeStatus={bridgeStatus}
          activeContextLabel={activeContextLabel}
          voiceOpen={voiceOpen}
          onToggleVoice={() => setVoiceOpen((v) => !v)}
          onClose={() => (isMobile ? setMobileOpencodeOpen(false) : handleCollapseSide(opencodeSide))}
          onMoveToOpposite={() => handleMoveSidebarToSide("opencode", getOppositeSide(opencodeSide))}
          onStartDrag={handleStartSidebarDrag}
          onOpenContextMenu={handleOpenSidebarContextMenu}
          onOpenPlugin={openPlugin}
        />

        {!isMobile && renderSidebarRail("right")}

        {!isMobile && sidebarDrag && <SidebarDragOverlay drag={sidebarDrag} />}
        {!isMobile && sidebarContextMenu && (
          <SidebarContextMenu
            menu={sidebarContextMenu}
            layout={sidebarLayout}
            onClose={() => setSidebarContextMenu(null)}
            onMoveToSide={handleMoveSidebarToSide}
            onToggleSidebar={handleToggleSidebar}
            onResetLayout={handleResetSidebarLayout}
          />
        )}

        {/* Global System / Plugin Info Modal */}
        {systemModal && (
          <div className="ws-modal-backdrop" onClick={() => setSystemModal(null)}>
            <div className="ws-modal" onClick={(e) => e.stopPropagation()}>
              <div className="ws-modal-head">
                <h2 style={{ margin: 0, fontSize: 16 }}>{systemModal.title}</h2>
                <button className="btn btn-ghost btn-icon" onClick={() => setSystemModal(null)}>
                  <X size={16} />
                </button>
              </div>
              <div className="ws-modal-body">{systemModal.body}</div>
            </div>
          </div>
        )}

        {/* Floating local Voice Chat overlay */}
        <VoiceOverlay open={voiceOpen} onClose={() => setVoiceOpen(false)} />

        {/* Global Toast Stack */}
        <div className="ws-toast-stack" aria-live="polite">
          {toasts.map((t) => (
            <div key={t.id} className={`ws-toast ${t.level}`}>
              <span>{t.message}</span>
            </div>
          ))}
        </div>
      </div>
    </WorkshopProvider>
  );
};
