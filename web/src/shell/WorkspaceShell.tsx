import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DockviewReact,
  type DockviewApi,
  type DockviewReadyEvent,
  type IDockviewPanelProps,
  type IWatermarkPanelProps,
} from "dockview";
import "dockview/dist/styles/dockview.css";
import {
  Bot,
  Box,
  Layers,
  PanelLeft,
  PanelRightOpen,
  Puzzle,
  RefreshCw,
  RotateCcw,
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
import { AiSidebar } from "./AiSidebar";
import { PluginIcon } from "./PluginIcon";
import { useBridge, type BridgeStatePayload } from "./useBridge";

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
  workshop: WorkshopPlugin,
  solidcraft: SolidCraftPlugin,
};

const FALLBACK_PLUGINS: PluginManifest[] = [
  {
    id: "workshop",
    name: "Workshop Editor",
    shortName: "Workshop",
    icon: "wrench",
    kind: "builtin",
    singleton: false,
    order: 10,
    fileExtensions: [".yaml", ".yml", ".md", ".json", ".txt", ".py", ".ts", ".js"],
  },
  {
    id: "solidcraft",
    name: "SolidCraft 3D",
    shortName: "3D CAD",
    icon: "box",
    kind: "builtin",
    singleton: true,
    coopIsolated: true,
    order: 30,
    fileExtensions: [".sc", ".sc.json", ".step", ".stp", ".igs", ".iges", ".stl", ".glb", ".gltf", ".3mf", ".obj"],
  },
];

const INITIAL_PROJECTS_SELECTION: ExplorerSelection = { kind: "section", section: "projects" };
const INITIAL_PROJECTS_PANEL_ID = panelIdForSelection(INITIAL_PROJECTS_SELECTION);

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
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [plugins, setPlugins] = useState<PluginManifest[]>(FALLBACK_PLUGINS);

  // Left Workshop Browser Sidebar state (Desktop)
  const [explorerOpen, setExplorerOpen] = useState<boolean>(() => window.innerWidth >= 768);
  const [explorerWidth, setExplorerWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem("workshop_explorer_width"));
    return saved >= 210 && saved <= 520 ? saved : 275;
  });
  const [draggingLeftResizer, setDraggingLeftResizer] = useState(false);

  // Right Antigravity AI Sidebar state
  const [aiOpen, setAiOpen] = useState<boolean>(() => window.innerWidth >= 1024);
  const [aiWidth, setAiWidth] = useState<number>(() => {
    const saved = Number(localStorage.getItem("workshop_ai_width"));
    return saved >= 280 && saved <= 760 ? saved : 420;
  });
  const [draggingRightResizer, setDraggingRightResizer] = useState(false);

  // Mobile toggle: show Workshop browser sidebar vs active editor tab
  const [mobileShowExplorer, setMobileShowExplorer] = useState<boolean>(true);

  const [openPanels, setOpenPanels] = useState<OpenPanelRecord[]>([
    {
      panelId: INITIAL_PROJECTS_PANEL_ID,
      pluginId: "workshop",
      title: "Projects",
      params: { selection: INITIAL_PROJECTS_SELECTION },
    },
  ]);
  const [activePanelId, setActivePanelId] = useState<string>(INITIAL_PROJECTS_PANEL_ID);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [systemModal, setSystemModal] = useState<{ title: string; body: React.ReactNode } | null>(null);
  const [updatingRepos, setUpdatingRepos] = useState(false);

  const dockApiRef = useRef<DockviewApi | null>(null);
  const dockHostRef = useRef<HTMLDivElement | null>(null);
  const actionHandlersRef = useRef<Map<string, PluginActionHandler>>(new Map());
  const fsSubscribersRef = useRef<Set<(ev: { event: string; path: string }) => void>>(new Set());
  const pluginsRef = useRef<PluginManifest[]>(plugins);
  const openPanelsRef = useRef<OpenPanelRecord[]>(openPanels);
  const activePanelIdRef = useRef<string>(activePanelId);
  const explorerWidthRef = useRef<number>(explorerWidth);
  const aiWidthRef = useRef<number>(aiWidth);

  pluginsRef.current = plugins;
  openPanelsRef.current = openPanels;
  activePanelIdRef.current = activePanelId;
  explorerWidthRef.current = explorerWidth;
  aiWidthRef.current = aiWidth;

  useEffect(() => {
    if (isMobile) setAiOpen(false);
  }, [isMobile]);

  useEffect(() => {
    hostApi.fetchConfig().then(setConfig).catch(() => {});
    hostApi
      .fetchPlugins()
      .then((list) => {
        if (list.length) setPlugins(list);
      })
      .catch(() => {});
  }, []);

  // Re-layout Dockview overlay panels smoothly whenever left/right sidebars collapse or expand
  useEffect(() => {
    if (isMobile) return;
    const syncLayout = () => {
      const api = dockApiRef.current;
      const el = dockHostRef.current;
      if (api && el) {
        api.layout(el.clientWidth, el.clientHeight);
      }
    };
    const t1 = window.setTimeout(syncLayout, 30);
    const t2 = window.setTimeout(syncLayout, 210);
    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
    };
  }, [explorerOpen, aiOpen, isMobile]);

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

      const newRec: OpenPanelRecord = {
        panelId: desiredPanelId,
        pluginId: plugin.id,
        title,
        filePath,
        params: normalizedParams,
      };
      setOpenPanels((prev) => [...prev, newRec]);
      setActivePanelId(desiredPanelId);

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
          id: desiredPanelId,
          component: "pluginHost",
          title,
          renderer: "always",
          params: { pluginId: plugin.id, params: normalizedParams },
          ...(pos ? { position: pos } : {}),
        });
      }
    },
    [notify]
  );

  const openFile = useCallback(
    (path: string, pluginId?: string) => {
      const targetPlugin = matchPluginForFile(pluginsRef.current, path, pluginId);
      openPlugin(targetPlugin.id, { filePath: path });
      if (isMobile) {
        setAiOpen(false);
        setMobileShowExplorer(false);
      }
    },
    [openPlugin, isMobile]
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

  const bridgeState = useMemo<BridgeStatePayload>(
    () => ({
      device: isMobile ? "mobile" : "desktop",
      activePanelId: activePanel?.panelId ?? null,
      activePluginId: activePanel?.pluginId ?? null,
      activeFile: activePanel?.filePath ?? null,
      activeSummary: activePanel?.summary ?? null,
      aiSidebarOpen: aiOpen,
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
    [isMobile, activePanel, aiOpen, openPanels, plugins]
  );

  const executeBridgeRpc = useCallback(
    async (method: string, params: Record<string, any>) => {
      switch (method) {
        case "ui.get_state":
          return bridgeState;
        case "ui.open_plugin": {
          const pid = String(params.plugin_id || "");
          if (!pid) throw new Error("plugin_id is required");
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
    [bridgeState, openPlugin, openFile, closePanel, notify, isMobile]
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

  const { status: bridgeStatus } = useBridge(
    isMobile ? "mobile" : "desktop",
    bridgeState,
    executeBridgeRpc,
    handleFsChanged
  );

  // Desktop Left Workshop Sidebar resize drag
  useEffect(() => {
    if (!draggingLeftResizer) return;
    const onMove = (e: MouseEvent) => {
      const railWidth = 54;
      const next = Math.min(520, Math.max(210, e.clientX - railWidth));
      setExplorerWidth(next);
    };
    const onUp = () => {
      setDraggingLeftResizer(false);
      localStorage.setItem("workshop_explorer_width", String(explorerWidthRef.current));
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [draggingLeftResizer]);

  // Desktop Right AI Sidebar resize drag
  useEffect(() => {
    if (!draggingRightResizer) return;
    const onMove = (e: MouseEvent) => {
      const next = Math.min(760, Math.max(280, window.innerWidth - e.clientX));
      setAiWidth(next);
    };
    const onUp = () => {
      setDraggingRightResizer(false);
      localStorage.setItem("workshop_ai_width", String(aiWidthRef.current));
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [draggingRightResizer]);

  // Dockview panel renderer
  const renderPluginById = useCallback(
    (pluginId: string, panelId: string, params: Record<string, any>) => {
      const plugin = pluginsRef.current.find((p) => p.id === pluginId) || FALLBACK_PLUGINS[0];
      const Builtin = BUILTIN_COMPONENTS[plugin.id];
      if (Builtin) {
        return <Builtin host={hostBridge} panelId={panelId} plugin={plugin} params={params} isMobile={isMobile} />;
      }
      return <IframePluginHost host={hostBridge} panelId={panelId} plugin={plugin} params={params} isMobile={isMobile} />;
    },
    [hostBridge, isMobile]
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

  const WatermarkPanel: React.FC<IWatermarkPanelProps> = useCallback(
    () => (
      <div className="empty-state">
        <Wrench size={34} color="var(--accent)" />
        <h3 style={{ margin: 0 }}>No editor tabs open</h3>
        <p style={{ maxWidth: 420, margin: 0 }}>
          Pick a project, machine, part, or file from the Workshop Explorer sidebar on the left, or launch an editor tab
          below.
        </p>
        <div className="plugin-toolbar-group" style={{ marginTop: 6 }}>
          {!explorerOpen && (
            <button className="btn" onClick={() => setExplorerOpen(true)}>
              <PanelLeft size={14} /> Show Explorer Sidebar
            </button>
          )}
          <button
            className="btn btn-primary"
            onClick={() =>
              openPlugin("workshop", {
                panelId: INITIAL_PROJECTS_PANEL_ID,
                title: "Projects",
                selection: INITIAL_PROJECTS_SELECTION,
              })
            }
          >
            <Layers size={14} /> Open Projects
          </button>
          <button className="btn" onClick={() => openPlugin("solidcraft")}>
            <Box size={14} /> Open SolidCraft 3D
          </button>
        </div>
      </div>
    ),
    [explorerOpen, openPlugin]
  );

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

  const openPluginsModal = () => {
    const mcpSnippet = JSON.stringify(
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
    setSystemModal({
      title: "Installed Plugins & Antigravity MCP Control",
      body: (
        <>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {plugins.map((p) => (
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
                <button
                  className="btn"
                  onClick={() => {
                    openPlugin(p.id);
                    if (isMobile) setMobileShowExplorer(false);
                    setSystemModal(null);
                  }}
                >
                  Open
                </button>
              </div>
            ))}
          </div>

          <div style={{ marginTop: 6 }}>
            <strong style={{ display: "block", marginBottom: 6 }}>Antigravity Sidebar Control (MCP Config)</strong>
            <p className="ws-card-sub" style={{ marginTop: 0 }}>
              Add this entry to <code>~/.gemini/config/mcp_config.json</code> on your host so{" "}
              <code>agy --hub</code> can inspect and control every open plugin &amp; SolidCraft live:
            </p>
            <pre className="ws-pre">{mcpSnippet}</pre>
          </div>
        </>
      ),
    });
  };

  const editorPlugins = useMemo(() => plugins.filter((p) => p.id !== "workshop"), [plugins]);

  const activeContextLabel = activePanel
    ? activePanel.filePath
      ? `${activePlugin?.shortName || activePanel.pluginId} · ${activePanel.filePath.split("/").pop()}`
      : activePanel.summary || activePanel.title
    : "Workspace";

  const isDraggingAnyResizer = draggingLeftResizer || draggingRightResizer;

  const handleMobileAfterNavigate = useCallback(() => {
    if (isMobile) {
      setMobileShowExplorer(false);
      setAiOpen(false);
    }
  }, [isMobile]);

  return (
    <WorkshopProvider
      host={hostBridge}
      plugins={plugins}
      activePanel={activePanel}
      onAfterNavigate={handleMobileAfterNavigate}
    >
      <div className={`ws-shell ${isDraggingAnyResizer ? "is-dragging" : ""}`}>
        {/* Desktop Activity Rail */}
        {!isMobile && (
          <nav className="ws-rail" aria-label="Workshop Activity Rail">
            <div className="ws-rail-brand" title="Workshop Web OS v2">
              WS
            </div>

            {/* Workshop Browser Sidebar Toggle */}
            <button
              id="rail-toggle-explorer"
              className={`ws-rail-btn ${explorerOpen ? "active" : ""}`}
              title={explorerOpen ? "Collapse Workshop Explorer Sidebar" : "Open Workshop Explorer Sidebar"}
              onClick={() => setExplorerOpen((v) => !v)}
            >
              <Wrench size={19} />
            </button>

            <div className="ws-rail-sep" />

            {/* Editor Plugins (SolidCraft 3D & drop-in plugins) */}
            {editorPlugins.map((p) => {
              const isActive = activePanel?.pluginId === p.id;
              return (
                <button
                  key={p.id}
                  id={`rail-plugin-${p.id}`}
                  className={`ws-rail-btn ${isActive ? "active" : ""}`}
                  title={`${p.name}${p.description ? ` — ${p.description}` : ""}`}
                  onClick={() => openPlugin(p.id)}
                >
                  <PluginIcon icon={p.icon} size={19} />
                </button>
              );
            })}

            <div className="ws-rail-spacer" />
            <div className="ws-rail-sep" />

            <button
              id="rail-plugins-info"
              className="ws-rail-btn"
              title="Plugins & MCP Bridge Setup"
              onClick={openPluginsModal}
            >
              <Puzzle size={18} />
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
            <button
              id="rail-toggle-ai"
              className={`ws-rail-btn ${aiOpen ? "active" : ""}`}
              title={aiOpen ? "Collapse Antigravity AI Sidebar" : "Open Antigravity AI Sidebar"}
              onClick={() => setAiOpen((v) => !v)}
            >
              {aiOpen ? <Bot size={19} /> : <PanelRightOpen size={19} />}
            </button>
          </nav>
        )}

        {/* Desktop Persistent Left Workshop Browser Sidebar + Resize Handle */}
        {!isMobile && (
          <>
            <WorkshopSidebar
              isMobile={false}
              open={explorerOpen}
              width={explorerWidth}
              draggingResizer={draggingLeftResizer}
              onCollapse={() => setExplorerOpen(false)}
            />
            {explorerOpen && (
              <div
                className={`ws-resizer ${draggingLeftResizer ? "dragging" : ""}`}
                onMouseDown={() => setDraggingLeftResizer(true)}
                title="Drag to resize Workshop Explorer sidebar"
              />
            )}
          </>
        )}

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
                  <PluginIcon icon={mobileShowExplorer ? "wrench" : activePlugin?.icon} size={17} />
                  <span>{mobileShowExplorer ? "Workshop" : activePanel?.title || "Workshop OS"}</span>
                </div>
                <div className="plugin-toolbar-group">
                  <button
                    className="btn btn-ghost btn-icon"
                    title="Plugins & System"
                    onClick={openPluginsModal}
                  >
                    <Puzzle size={16} />
                  </button>
                  <button
                    id="mobile-btn-ai"
                    className="btn btn-primary"
                    style={{ padding: "5px 10px" }}
                    onClick={() => setAiOpen(true)}
                  >
                    <Bot size={15} />
                    <span>AI</span>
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

              <nav className="ws-mobile-nav" aria-label="Mobile Navigation">
                <button
                  id="mobile-nav-workshop"
                  className={`ws-mobile-nav-btn ${mobileShowExplorer && !aiOpen ? "active" : ""}`}
                  onClick={() => {
                    setAiOpen(false);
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
                      !mobileShowExplorer && activePanel?.pluginId === "workshop" && !aiOpen ? "active" : ""
                    }`}
                    onClick={() => {
                      setAiOpen(false);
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
                {editorPlugins.slice(0, 2).map((p) => {
                  const isActive = !mobileShowExplorer && activePanel?.pluginId === p.id && !aiOpen;
                  return (
                    <button
                      key={p.id}
                      id={`mobile-nav-${p.id}`}
                      className={`ws-mobile-nav-btn ${isActive ? "active" : ""}`}
                      onClick={() => {
                        setAiOpen(false);
                        setMobileShowExplorer(false);
                        openPlugin(p.id);
                      }}
                    >
                      <PluginIcon icon={p.icon} size={18} />
                      <span>{p.shortName || p.name}</span>
                    </button>
                  );
                })}
                <button
                  id="mobile-nav-ai"
                  className={`ws-mobile-nav-btn ${aiOpen ? "active" : ""}`}
                  onClick={() => setAiOpen(true)}
                >
                  <Bot size={18} />
                  <span>AI</span>
                </button>
              </nav>
            </>
          ) : (
            <div ref={dockHostRef} className="ws-dock-host">
              <DockviewReact
                className="dockview-theme-workshop"
                defaultRenderer="always"
                components={dockComponents}
                watermarkComponent={WatermarkPanel}
                onReady={handleDockReady}
              />
            </div>
          )}
        </div>

        {/* Desktop Right Resizable Handle */}
        {!isMobile && aiOpen && (
          <div
            className={`ws-resizer ${draggingRightResizer ? "dragging" : ""}`}
            onMouseDown={() => setDraggingRightResizer(true)}
            title="Drag to resize Antigravity sidebar"
          />
        )}

        {/* Persistent Antigravity AI Sidebar (Desktop split / Mobile slide-over drawer) */}
        <AiSidebar
          agentsBaseUrl={config?.agents_url || ""}
          isMobile={isMobile}
          open={aiOpen}
          width={aiWidth}
          draggingResizer={draggingRightResizer}
          bridgeStatus={bridgeStatus}
          activeContextLabel={activeContextLabel}
          onClose={() => setAiOpen(false)}
        />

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
