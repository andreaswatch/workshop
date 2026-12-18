import React, { useEffect, useMemo, useRef } from "react";
import { ExternalLink, RefreshCw } from "lucide-react";
import { hostApi } from "./hostApi";
import type { PluginProps } from "./types";
import { type BreadcrumbItem, EditorBreadcrumbBar } from "../shell/EditorBreadcrumbBar";
import { PluginIcon } from "../shell/PluginIcon";
import { useWorkshop } from "../plugins/workshop/WorkshopContext";

/**
 * Generic host for drop-in iframe / MCP-App plugins.
 * Speaks a clean JSON-RPC 2.0 postMessage protocol so third-party or custom workshop
 * plugins can read/write workshop-data files, open sibling plugins, and receive AI actions.
 */
export const IframePluginHost: React.FC<PluginProps> = ({ host, panelId, plugin, params }) => {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const pendingCalls = useRef<Map<string, { resolve: (v: any) => void; reject: (e: Error) => void }>>(new Map());

  const src = React.useMemo(() => {
    if (typeof params?.path === "string" && params.path) return params.path;
    const base = plugin.entry || `/plugins/${plugin.id}/index.html`;
    if (params?.filePath) {
      const sep = base.includes("?") ? "&" : "?";
      return `${base}${sep}file=${encodeURIComponent(params.filePath)}`;
    }
    return base;
  }, [plugin.entry, plugin.id, params?.filePath, params?.path]);

  useEffect(() => {
    const onMessage = async (event: MessageEvent) => {
      const win = iframeRef.current?.contentWindow;
      if (!win || event.source !== win) return;
      const msg = event.data;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

      // Response to a host -> plugin call
      if (msg.id && !msg.method) {
        const pending = pendingCalls.current.get(String(msg.id));
        if (pending) {
          pendingCalls.current.delete(String(msg.id));
          if (msg.error) pending.reject(new Error(msg.error.message || "Plugin error"));
          else pending.resolve(msg.result);
        }
        return;
      }

      // Request from plugin -> host SDK
      if (msg.method) {
        const reply = (result?: any, error?: string) => {
          if (msg.id === undefined) return;
          win.postMessage(
            error
              ? { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: error } }
              : { jsonrpc: "2.0", id: msg.id, result },
            "*"
          );
        };
        try {
          const p = msg.params || {};
          switch (msg.method) {
            case "workshop.fs.tree":
              reply(await hostApi.fs.tree(p.path || "", p.depth || 4));
              break;
            case "workshop.fs.read":
              reply(await hostApi.fs.read(p.path));
              break;
            case "workshop.fs.write":
              reply(await hostApi.fs.write(p.path, p.content, p.expected_etag));
              break;
            case "workshop.openFile":
              host.openFile(p.path, p.pluginId);
              reply({ ok: true });
              break;
            case "workshop.openPlugin":
              host.openPlugin(p.pluginId, p.params, p.position);
              reply({ ok: true });
              break;
            case "workshop.notify":
              host.notify(p.message || "", p.level || "info");
              reply({ ok: true });
              break;
            case "workshop.setContext":
              host.setContextMeta(panelId, p);
              reply({ ok: true });
              break;
            default:
              reply(undefined, `Unknown host method: ${msg.method}`);
          }
        } catch (err: any) {
          reply(undefined, err?.message || String(err));
        }
      }
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [host, panelId]);

  // Forward AI agent actions into the iframe plugin
  useEffect(() => {
    return host.registerActionHandler(plugin.id, (action, actionParams) => {
      const win = iframeRef.current?.contentWindow;
      if (!win) throw new Error(`Plugin '${plugin.id}' iframe is not mounted`);
      const id = `call-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      return new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => {
          pendingCalls.current.delete(id);
          reject(new Error(`Plugin '${plugin.id}' action '${action}' timed out`));
        }, 15000);
        pendingCalls.current.set(id, {
          resolve: (val) => {
            window.clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            window.clearTimeout(timer);
            reject(err);
          },
        });
        win.postMessage({ jsonrpc: "2.0", id, method: action, params: actionParams }, "*");
      });
    });
  }, [host, plugin.id]);

  const { projectByDir, openDirPath, openSelection } = useWorkshop();
  const filePath = typeof params?.filePath === "string" ? params.filePath.replace(/^\/+/, "") : "";

  const breadcrumbs = useMemo<BreadcrumbItem[]>(() => {
    if (!filePath) return [{ label: plugin.name }];
    const crumbs: BreadcrumbItem[] = [{ label: plugin.shortName || plugin.name }];
    const parts = filePath.split("/");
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
        crumbs.push({ label: p, title: filePath });
      }
    });
    return crumbs;
  }, [filePath, plugin.name, plugin.shortName, projectByDir, openSelection, openDirPath]);

  return (
    <div className="plugin-root">
      <EditorBreadcrumbBar
        icon={<PluginIcon icon={plugin.icon} size={14} />}
        crumbs={breadcrumbs}
        actions={
          <>
            <button
              className="btn btn-ghost btn-icon"
              title="Reload plugin"
              onClick={() => {
                if (iframeRef.current) iframeRef.current.src = src;
              }}
            >
              <RefreshCw size={14} />
            </button>
            <a className="btn btn-ghost btn-icon" href={src} target="_blank" rel="noopener noreferrer" title="Open in new tab">
              <ExternalLink size={14} />
            </a>
          </>
        }
      />
      <div className="sc-frame-wrap">
        <iframe
          ref={iframeRef}
          src={src}
          className="sc-iframe"
          title={plugin.name}
          allow={plugin.coopIsolated ? "cross-origin-isolated; clipboard-read; clipboard-write" : "clipboard-read; clipboard-write"}
        />
      </div>
    </div>
  );
};
