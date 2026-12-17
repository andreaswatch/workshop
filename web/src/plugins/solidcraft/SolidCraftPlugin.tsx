import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Box, Download, ExternalLink, FolderOpen, Plus, RefreshCw, Save } from "lucide-react";
import { hostApi } from "../../sdk/hostApi";
import type { CadFilesPayload, PluginProps } from "../../sdk/types";
import { type BreadcrumbItem, EditorBreadcrumbBar } from "../../shell/EditorBreadcrumbBar";
import { getTheme, onThemeChange } from "../../shell/theme";
import { useWorkshop } from "../workshop/WorkshopContext";

const SOLIDCRAFT_SRC = "/solidcraft/index.html";
const SOLIDCRAFT_PREFS_KEY = "solidcraft.prefs";
const SOLIDCRAFT_LOADING_TONE_KEY = "solidcraft.loading-tone";

// SolidCraft keeps its theme in its own persisted preferences (same origin),
// so mirror the Workshop theme there before the CAD app boots.
function syncSolidCraftTheme(): void {
  const theme = getTheme();
  try {
    localStorage.setItem(SOLIDCRAFT_LOADING_TONE_KEY, theme);
    const raw = localStorage.getItem(SOLIDCRAFT_PREFS_KEY);
    const prefs = raw ? JSON.parse(raw) : {};
    prefs.dark = theme === "dark";
    prefs.preferences = { ...(prefs.preferences || {}), theme };
    localStorage.setItem(SOLIDCRAFT_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore malformed SolidCraft preferences.
  }
}

interface SolidCraftBrowserApi {
  request: (method: string, params?: Record<string, any>) => Promise<any>;
  execute: (command: string, params?: Record<string, any>) => Promise<any>;
  commands: () => Promise<any>;
  inspect: (params?: Record<string, any>) => Promise<any>;
  buttons: () => number;
}

export const SolidCraftPlugin: React.FC<PluginProps> = ({ host, panelId, params, isMobile }) => {
  const { projectByDir, openDirPath, openSelection } = useWorkshop();
  const [cadInfo, setCadInfo] = useState<CadFilesPayload | null>(null);
  const [updating, setUpdating] = useState(false);
  const [apiReady, setApiReady] = useState(false);
  const [activePath, setActivePath] = useState<string>("");
  const [displayPath, setDisplayPath] = useState<string>("");
  const [suggestedSavePath, setSuggestedSavePath] = useState<string>("projects/untitled.sc.json");
  const [selectedDropdown, setSelectedDropdown] = useState<string>("");
  const [saving, setSaving] = useState(false);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const solidCraftSrcRef = useRef<string>(SOLIDCRAFT_SRC);
  const activePathRef = useRef<string>("");
  const suggestedSavePathRef = useRef<string>("projects/untitled.sc.json");
  const pendingOpenRef = useRef<string | null>(null);

  activePathRef.current = activePath;
  suggestedSavePathRef.current = suggestedSavePath;

  const refreshCadInfo = useCallback(async () => {
    try {
      const info = await hostApi.fetchCadFiles();
      setCadInfo(info);
      if (!selectedDropdown && info.files.length > 0) {
        setSelectedDropdown(info.files[0].path);
      }
    } catch (err: any) {
      host.notify(`Failed to list CAD files: ${err.message}`, "error");
    }
  }, [host, selectedDropdown]);

  useEffect(() => {
    refreshCadInfo();
  }, [refreshCadInfo]);

  useLayoutEffect(() => {
    syncSolidCraftTheme();
  }, []);

  // SolidCraft reads its theme only at boot: patch its prefs, then reload the
  // CAD iframe so a theme switch applies (SolidCraft autosaves the design).
  useEffect(
    () =>
      onThemeChange(() => {
        const iframe = iframeRef.current;
        if (!iframe) {
          syncSolidCraftTheme();
          return;
        }
        if (iframe.getAttribute("src") === "about:blank") {
          syncSolidCraftTheme();
          iframe.src = solidCraftSrcRef.current;
          return;
        }
        solidCraftSrcRef.current = iframe.src || SOLIDCRAFT_SRC;
        let restored = false;
        const restore = () => {
          if (restored) return;
          restored = true;
          iframe.removeEventListener("load", restore);
          syncSolidCraftTheme();
          iframe.src = solidCraftSrcRef.current;
        };
        iframe.addEventListener("load", restore);
        iframe.src = "about:blank";
        window.setTimeout(restore, 1000);
      }),
    []
  );

  const getApi = useCallback((): SolidCraftBrowserApi | null => {
    try {
      const win = iframeRef.current?.contentWindow as any;
      if (win && win.solidcraft && typeof win.solidcraft.request === "function") {
        return win.solidcraft as SolidCraftBrowserApi;
      }
    } catch {
      return null;
    }
    return null;
  }, []);

  const waitForApi = useCallback(
    async (timeoutMs = 20000): Promise<SolidCraftBrowserApi> => {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        const api = getApi();
        if (api) {
          setApiReady(true);
          return api;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error("SolidCraft Web Browser API (window.solidcraft) is not ready yet.");
    },
    [getApi]
  );

  const dispatchDropIntoSolidCraft = useCallback(
    (bytes: Uint8Array, fileName: string, mimeType: string) => {
      const win = iframeRef.current?.contentWindow as any;
      const doc = iframeRef.current?.contentDocument;
      const canvas = doc?.getElementById("solidcraft_canvas") || doc?.querySelector("canvas");
      if (!win || !canvas) {
        throw new Error("SolidCraft canvas is not ready to receive imported files.");
      }

      // Instantiate File/DataTransfer/DragEvent in the iframe realm so wasm-bindgen
      // instanceof checks inside SolidCraft Web succeed across browsers.
      const FileCtor = win.File || File;
      const DataTransferCtor = win.DataTransfer || DataTransfer;
      const DragEventCtor = win.DragEvent || DragEvent;

      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const droppedFile = new FileCtor([copy], fileName, {
        type: mimeType || "application/octet-stream",
      });
      const dt = new DataTransferCtor();
      dt.items.add(droppedFile);

      const rect = canvas.getBoundingClientRect();
      const eventInit = {
        bubbles: true,
        cancelable: true,
        clientX: Math.round(rect.left + rect.width / 2),
        clientY: Math.round(rect.top + rect.height / 2),
        dataTransfer: dt,
      };

      for (const eventType of ["dragenter", "dragover", "drop"]) {
        const ev = new DragEventCtor(eventType, eventInit);
        if (!ev.dataTransfer) {
          Object.defineProperty(ev, "dataTransfer", { value: dt });
        }
        canvas.dispatchEvent(ev);
      }
    },
    []
  );

  const openDesignFromServer = useCallback(
    async (path: string, mode: "open" | "insert" = "open") => {
      const api = await waitForApi();
      const res = await fetch(hostApi.fs.rawUrl(path), { cache: "no-store" });
      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        try {
          const errJson = await res.json();
          if (errJson?.detail) detail = String(errJson.detail);
        } catch {
          // keep HTTP status
        }
        throw new Error(`Failed to fetch '${path}': ${detail}`);
      }

      const bytes = new Uint8Array(await res.arrayBuffer());
      const fileName = path.split("/").pop() || "design";
      const lower = fileName.toLowerCase();
      const isZip = bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b; // PK\x03\x04
      const isDesignExt = lower.endsWith(".sc.json") || lower.endsWith(".sc");
      const baseName = fileName.replace(/\.(sc\.json|sc|step|stp|igs|iges|stl|glb|gltf|3mf|obj)$/i, "") || "Design";

      // SolidCraft's document.import expects JSON text (.sc.json or JSON-encoded .sc).
      let jsonDesignText: string | null = null;
      if (isDesignExt && !isZip) {
        const decoded = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
        if (decoded.trimStart().startsWith("{")) {
          jsonDesignText = decoded;
        }
      }

      await api.request("ui.home", { open: false }).catch(() => {});

      if (jsonDesignText !== null && mode === "open") {
        await api.request("document.import", { text: jsonDesignText, name: baseName });
        setActivePath(path);
        setDisplayPath(path);
        setSuggestedSavePath(path);
        setSelectedDropdown(path);
        host.setContextMeta(panelId, {
          title: `3D · ${baseName}`,
          filePath: path,
          summary: `SolidCraft · ${baseName}`,
        });
        host.notify(`Loaded ${path} into SolidCraft`, "success");
        return { ok: true, path, name: baseName, method: "document.import" };
      }

      // Non-JSON CAD/mesh files (STEP, STL, GLB, 3MF, OBJ, IGES, binary .sc ZIP containers)
      // go through SolidCraft Web's native WASM file-drop VFS importer (/upload/<name>).
      // When opening (not inserting) and the active tab already has geometry, start a fresh tab
      // so the newly opened model doesn't merge into the previous design.
      if (mode === "open") {
        const doc = await api.inspect().catch(() => null);
        const hasGeometry =
          (Array.isArray(doc?.features) && doc.features.length > 0) ||
          (Array.isArray(doc?.bodies) && doc.bodies.length > 0);
        if (hasGeometry) {
          await api.request("ui.documents", { action: "new" }).catch(() => {});
        }
      }

      await new Promise((r) => setTimeout(r, 60));
      dispatchDropIntoSolidCraft(bytes, fileName, res.headers.get("content-type") || "application/octet-stream");

      if (mode === "open") {
        // Never auto-overwrite foreign CAD files or binary .sc containers with JSON document.export.
        const dirPrefix = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "projects/";
        setActivePath("");
        setDisplayPath(path);
        setSuggestedSavePath(`${dirPrefix}${baseName}.sc.json`);
        setSelectedDropdown(path);
        host.setContextMeta(panelId, {
          title: `3D · ${fileName}`,
          filePath: path,
          summary: `SolidCraft · ${fileName}`,
        });
      }
      host.notify(
        `${mode === "insert" ? "Inserting" : "Importing"} ${fileName} into SolidCraft (confirm import options in SolidCraft if prompted).`,
        "info"
      );
      return { ok: true, path, name: baseName, method: "drop", mode };
    },
    [waitForApi, dispatchDropIntoSolidCraft, host, panelId]
  );

  const saveDesignToServer = useCallback(
    async (explicitPath?: string) => {
      const api = await waitForApi();
      let targetPath = explicitPath || activePathRef.current;
      if (!targetPath) {
        const prompted = window.prompt(
          "Save SolidCraft design path (relative to workshop-data):",
          suggestedSavePathRef.current || "projects/untitled.sc.json"
        );
        if (!prompted) return { ok: false, cancelled: true };
        targetPath = prompted;
      }
      setSaving(true);
      try {
        const exported = await api.request("document.export");
        const text = typeof exported?.text === "string" ? exported.text : JSON.stringify(exported, null, 2);
        await hostApi.fs.write(targetPath, text);
        if (exported?.revision !== undefined) {
          await api.request("document.saved", { revision: exported.revision }).catch(() => {});
        }
        setActivePath(targetPath);
        setDisplayPath(targetPath);
        setSuggestedSavePath(targetPath);
        setSelectedDropdown(targetPath);
        const baseName = targetPath.split("/").pop() || targetPath;
        host.setContextMeta(panelId, {
          title: `3D · ${baseName}`,
          filePath: targetPath,
          summary: `SolidCraft · ${baseName}`,
        });
        host.notify(`Saved SolidCraft design to ${targetPath}`, "success");
        refreshCadInfo();
        return { ok: true, path: targetPath, revision: exported?.revision };
      } finally {
        setSaving(false);
      }
    },
    [waitForApi, host, panelId, refreshCadInfo]
  );

  // Poll until SolidCraft WASM exposes window.solidcraft
  useEffect(() => {
    if (!cadInfo?.solidcraft_web_available) return;
    let cancelled = false;
    const poll = async () => {
      try {
        await waitForApi(60000);
        if (cancelled) return;
        if (pendingOpenRef.current) {
          const p = pendingOpenRef.current;
          pendingOpenRef.current = null;
          await openDesignFromServer(p).catch((err) => host.notify(err.message, "warning"));
        }
      } catch {
        // user may reload or install later
      }
    };
    poll();
    return () => {
      cancelled = true;
    };
  }, [cadInfo?.solidcraft_web_available, waitForApi, openDesignFromServer, host]);

  // Queue or immediately load filePath when passed via Shell openFile()
  useEffect(() => {
    if (!params?.filePath) return;
    const p = String(params.filePath);
    if (getApi()) {
      openDesignFromServer(p).catch((err) => host.notify(err.message, "warning"));
    } else {
      pendingOpenRef.current = p;
    }
  }, [params?.filePath, getApi, openDesignFromServer, host]);

  // Register full SolidCraft AI control actions
  useEffect(() => {
    return host.registerActionHandler("solidcraft", async (action, actionParams) => {
      switch (action) {
        case "open_file": {
          const path = String(actionParams.path || "");
          if (!path) throw new Error("path is required");
          return await openDesignFromServer(path, "open");
        }
        case "insert_file": {
          const path = String(actionParams.path || "");
          if (!path) throw new Error("path is required");
          return await openDesignFromServer(path, "insert");
        }
        case "save_file":
          return await saveDesignToServer(actionParams.path ? String(actionParams.path) : undefined);
        case "execute": {
          const api = await waitForApi();
          const command = String(actionParams.command || "");
          if (!command) throw new Error("command is required");
          return await api.execute(command, actionParams.params || {});
        }
        case "request": {
          const api = await waitForApi();
          const method = String(actionParams.method || "");
          if (!method) throw new Error("method is required");
          return await api.request(method, actionParams.params || {});
        }
        case "batch": {
          const api = await waitForApi();
          return await api.request("engine.batch", actionParams);
        }
        case "inspect": {
          const api = await waitForApi();
          return await api.inspect(actionParams || {});
        }
        case "commands": {
          const api = await waitForApi();
          return await api.commands();
        }
        case "screenshot": {
          const api = await waitForApi();
          return await api.request("ui.screenshot", actionParams || {});
        }
        default:
          throw new Error(`Unknown solidcraft action: ${action}`);
      }
    });
  }, [host, openDesignFromServer, saveDesignToServer, waitForApi]);

  const handleInstallOrUpdate = async () => {
    setUpdating(true);
    try {
      const res = await hostApi.updateSolidcraft(false);
      host.notify(res.message || "SolidCraft Web updated", "success");
      await refreshCadInfo();
    } catch (err: any) {
      host.notify(`SolidCraft update failed: ${err.message}`, "error");
    } finally {
      setUpdating(false);
    }
  };

  const versionLabel = cadInfo?.solidcraft_tag || cadInfo?.solidcraft_version || "";
  const effectivePath = (activePath || displayPath || (typeof params?.filePath === "string" ? params.filePath : "")).replace(
    /^\/+/,
    ""
  );

  const breadcrumbs = useMemo<BreadcrumbItem[]>(() => {
    if (!effectivePath) {
      return [{ label: "SolidCraft 3D" }, { label: "Untitled Design" }];
    }
    const crumbs: BreadcrumbItem[] = [];
    const parts = effectivePath.split("/");
    let acc = "";
    parts.forEach((p, idx) => {
      acc = acc ? `${acc}/${p}` : p;
      const targetPath = acc;
      if (idx < parts.length - 1) {
        const proj = projectByDir.get(targetPath);
        crumbs.push({
          label: proj ? proj.id : p,
          title: targetPath,
          onClick: () =>
            proj ? openSelection({ kind: "project", projectId: proj.id }) : openDirPath(targetPath),
        });
      } else {
        crumbs.push({ label: p, title: effectivePath });
      }
    });
    return crumbs;
  }, [effectivePath, projectByDir, openSelection, openDirPath]);

  return (
    <div className="plugin-root">
      {/* Breadcrumb Bar at the very top of the SolidCraft Editor Tab */}
      <EditorBreadcrumbBar
        icon={<Box size={14} color="var(--accent)" />}
        crumbs={breadcrumbs}
        badges={
          cadInfo?.solidcraft_web_available ? (
            <>
              {versionLabel && <span className="badge mono">{versionLabel}</span>}
              <span className={`badge ${apiReady ? "badge-ok" : "badge-warn"}`}>
                {apiReady ? "API Ready" : "Loading WASM..."}
              </span>
            </>
          ) : null
        }
        actions={
          <>
            {cadInfo?.solidcraft_web_available && (
              <button
                id="btn-sc-save"
                className="btn btn-primary"
                disabled={saving || !apiReady}
                onClick={() => saveDesignToServer().catch((err) => host.notify(err.message, "error"))}
                title="Export design from SolidCraft and write directly to workshop-data"
              >
                <Save size={14} />
                <span>{saving ? "Saving..." : "Save"}</span>
              </button>
            )}
            <button className="btn" disabled={updating} onClick={handleInstallOrUpdate}>
              {cadInfo?.solidcraft_web_available ? <RefreshCw size={14} /> : <Download size={14} />}
              <span>
                {updating
                  ? "Updating..."
                  : cadInfo?.solidcraft_web_available
                    ? isMobile
                      ? "Update"
                      : "Update SolidCraft"
                    : "Install SolidCraft Web"}
              </span>
            </button>
            {cadInfo?.solidcraft_web_available && (
              <a
                className="btn btn-ghost btn-icon"
                href="/solidcraft/"
                target="_blank"
                rel="noopener noreferrer"
                title="Open SolidCraft standalone"
              >
                <ExternalLink size={14} />
              </a>
            )}
          </>
        }
      />

      {/* Slim CAD File Open / Insert Bar */}
      {cadInfo && cadInfo.files.length > 0 && (
        <div className="plugin-toolbar sc-subbar">
          <div className="plugin-toolbar-group" style={{ flex: 1, minWidth: 0 }}>
            <select
              className="select"
              value={selectedDropdown}
              onChange={(e) => setSelectedDropdown(e.target.value)}
              style={{ maxWidth: isMobile ? 190 : 340, padding: "4px 8px", fontSize: 12 }}
            >
              {cadInfo.files.map((f) => (
                <option key={f.path} value={f.path}>
                  {f.path} ({f.size_kb} KB)
                </option>
              ))}
            </select>
            <button
              className="btn"
              disabled={!selectedDropdown || !cadInfo.solidcraft_web_available}
              onClick={() =>
                openDesignFromServer(selectedDropdown, "open").catch((err) => host.notify(err.message, "warning"))
              }
              title="Open selected CAD/design file in SolidCraft (starts a new tab if current design has geometry)"
            >
              <FolderOpen size={13} /> {!isMobile && "Open"}
            </button>
            <button
              className="btn"
              disabled={!selectedDropdown || !cadInfo.solidcraft_web_available}
              onClick={() =>
                openDesignFromServer(selectedDropdown, "insert").catch((err) => host.notify(err.message, "warning"))
              }
              title="Insert selected CAD/mesh file into the active SolidCraft design"
            >
              <Plus size={13} /> {!isMobile && "Insert"}
            </button>
          </div>
        </div>
      )}

      {cadInfo?.solidcraft_web_available ? (
        <div className="sc-frame-wrap">
          <iframe
            ref={iframeRef}
            src={SOLIDCRAFT_SRC}
            className="sc-iframe"
            title="SolidCraft 3D Web CAD"
            allow="cross-origin-isolated; clipboard-read; clipboard-write"
          />
        </div>
      ) : (
        <div className="empty-state">
          <Box size={40} color="var(--accent)" />
          <h3 style={{ margin: 0 }}>SolidCraft Web (WASM) is not installed yet</h3>
          <p style={{ maxWidth: 460, margin: 0 }}>
            Click <strong>Install SolidCraft Web</strong> above to download and verify the latest official{" "}
            <code>solidcraft-web-*.zip</code> release from GitHub into <code>./solidcraft-web</code>. Once installed,
            you can open <code>.sc</code>, <code>.sc.json</code>, <code>.step</code>, <code>.stl</code>,{" "}
            <code>.glb</code>, <code>.3mf</code>, and <code>.obj</code> files directly from{" "}
            <code>workshop-data</code> and drive CAD commands live from the Antigravity sidebar.
          </p>
          <button className="btn btn-primary" disabled={updating} onClick={handleInstallOrUpdate}>
            <Download size={15} /> {updating ? "Downloading release..." : "Install SolidCraft Web"}
          </button>
        </div>
      )}
    </div>
  );
};
