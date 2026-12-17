import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, Download, ExternalLink, FolderOpen, RefreshCw, Save } from "lucide-react";
import { hostApi } from "../../sdk/hostApi";
import type { CadFilesPayload, PluginProps } from "../../sdk/types";

interface SolidCraftBrowserApi {
  request: (method: string, params?: Record<string, any>) => Promise<any>;
  execute: (command: string, params?: Record<string, any>) => Promise<any>;
  commands: () => Promise<any>;
  inspect: (params?: Record<string, any>) => Promise<any>;
  buttons: () => number;
}

export const SolidCraftPlugin: React.FC<PluginProps> = ({ host, panelId, params, isMobile }) => {
  const [cadInfo, setCadInfo] = useState<CadFilesPayload | null>(null);
  const [updating, setUpdating] = useState(false);
  const [apiReady, setApiReady] = useState(false);
  const [activePath, setActivePath] = useState<string>("");
  const [selectedDropdown, setSelectedDropdown] = useState<string>("");
  const [saving, setSaving] = useState(false);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const activePathRef = useRef<string>("");
  const pendingOpenRef = useRef<string | null>(null);

  activePathRef.current = activePath;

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

  const openDesignFromServer = useCallback(
    async (path: string) => {
      const api = await waitForApi();
      const file = await hostApi.fs.read(path);
      if (file.binary || file.content === null) {
        throw new Error(
          `'${path}' is a binary CAD file (${file.mime}). SolidCraft Web document.import expects JSON/text .sc or .sc.json designs.`
        );
      }
      const baseName = path.split("/").pop()?.replace(/\.(sc\.json|sc)$/i, "") || "Design";
      await api.request("document.import", { text: file.content, name: baseName });
      setActivePath(path);
      setSelectedDropdown(path);
      host.setContextMeta(panelId, {
        title: `3D · ${baseName}`,
        filePath: path,
        summary: `SolidCraft · ${baseName}`,
      });
      host.notify(`Loaded ${path} into SolidCraft`, "success");
      return { ok: true, path, name: baseName };
    },
    [waitForApi, host, panelId]
  );

  const saveDesignToServer = useCallback(
    async (explicitPath?: string) => {
      const api = await waitForApi();
      let targetPath = explicitPath || activePathRef.current;
      if (!targetPath) {
        const prompted = window.prompt(
          "Save SolidCraft design path (relative to workshop-data):",
          "projects/untitled.sc.json"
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
          return await openDesignFromServer(path);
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

  return (
    <div className="plugin-root">
      <div className="plugin-toolbar">
        <div className="plugin-toolbar-group" style={{ flex: 1, minWidth: 0 }}>
          {!isMobile && (
            <>
              <Box size={16} color="var(--accent)" />
              <strong>SolidCraft 3D</strong>
            </>
          )}
          {cadInfo?.solidcraft_web_available && (
            <>
              {versionLabel && <span className="badge mono">{versionLabel}</span>}
              <span className={`badge ${apiReady ? "badge-ok" : "badge-warn"}`}>
                {apiReady ? "API Ready" : "Loading WASM..."}
              </span>
            </>
          )}

          {cadInfo && cadInfo.files.length > 0 && (
            <div className="plugin-toolbar-group" style={{ marginLeft: 4 }}>
              <select
                className="select"
                value={selectedDropdown}
                onChange={(e) => setSelectedDropdown(e.target.value)}
                style={{ maxWidth: isMobile ? 160 : 280 }}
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
                onClick={() => openDesignFromServer(selectedDropdown).catch((err) => host.notify(err.message, "warning"))}
                title="Load selected design from workshop-data into SolidCraft"
              >
                <FolderOpen size={14} /> {!isMobile && "Open"}
              </button>
            </div>
          )}
        </div>

        <div className="plugin-toolbar-group">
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
            <a className="btn btn-ghost btn-icon" href="/solidcraft/" target="_blank" rel="noopener noreferrer" title="Open SolidCraft standalone">
              <ExternalLink size={14} />
            </a>
          )}
        </div>
      </div>

      {cadInfo?.solidcraft_web_available ? (
        <div className="sc-frame-wrap">
          <iframe
            ref={iframeRef}
            src="/solidcraft/index.html?embed=editor"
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
            you can open and save <code>.sc</code> / <code>.sc.json</code> project designs directly from{" "}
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
