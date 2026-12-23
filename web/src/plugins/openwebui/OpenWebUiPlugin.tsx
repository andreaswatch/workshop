import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  ExternalLink,
  HelpCircle,
  MessageSquare,
  RefreshCw,
  Terminal,
} from "lucide-react";
import type { PluginProps } from "../../sdk/types";
import "./openwebui.css";

const STORAGE_KEY = "workshop_openwebui_url";

interface OpenWebUiStatus {
  reachable: boolean;
  matched_probe: string | null;
  configured_url: string;
  default_port: number;
  open_terminal_internal_url: string;
  workshop_mcp_internal_url: string;
}

function suggestDefaultUrl(configuredUrl: string, defaultPort = 3080): string {
  if (configuredUrl.trim()) return configuredUrl.trim();
  if (location.protocol === "http:") {
    return `http://${location.hostname}:${defaultPort}`;
  }
  const parts = location.hostname.split(".");
  if (parts.length >= 3) {
    return `https://ai.${parts.slice(1).join(".")}`;
  }
  return `https://${location.hostname}:${defaultPort}`;
}

const CopyRow: React.FC<{ text: string; onCopied?: () => void }> = ({ text, onCopied }) => {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      onCopied?.();
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard errors
    }
  };
  return (
    <div className="owui-code-row">
      <code>{text}</code>
      <button type="button" className="btn btn-ghost btn-icon" title="Copy" onClick={() => void copy()}>
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
    </div>
  );
};

export const OpenWebUiPlugin: React.FC<PluginProps> = ({ host }) => {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [status, setStatus] = useState<OpenWebUiStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [savedUrl, setSavedUrl] = useState<string>(() => {
    try {
      return localStorage.getItem(STORAGE_KEY) || "";
    } catch {
      return "";
    }
  });
  const [urlDraft, setUrlDraft] = useState<string>(savedUrl);
  const [showSetup, setShowSetup] = useState(false);
  const [forceEmbed, setForceEmbed] = useState(false);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await fetch("/api/openwebui/status", { cache: "no-store" });
      if (resp.ok) {
        const data = (await resp.json()) as OpenWebUiStatus;
        setStatus(data);
        setUrlDraft((prev) => prev || suggestDefaultUrl(data.configured_url, data.default_port));
      }
    } catch {
      // ignore transient errors
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const effectiveUrl = useMemo(() => {
    if (savedUrl.trim()) return savedUrl.trim();
    if (status?.configured_url?.trim()) return status.configured_url.trim();
    if (location.protocol === "http:") {
      return `http://${location.hostname}:${status?.default_port ?? 3080}`;
    }
    return "";
  }, [savedUrl, status?.configured_url, status?.default_port]);

  const isMixedContent = useMemo(
    () => location.protocol === "https:" && effectiveUrl.toLowerCase().startsWith("http://"),
    [effectiveUrl],
  );

  const canEmbed = Boolean(effectiveUrl) && !isMixedContent && (Boolean(status?.reachable) || forceEmbed || Boolean(savedUrl));

  const saveUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = urlDraft.trim();
    setSavedUrl(cleaned);
    try {
      if (cleaned) localStorage.setItem(STORAGE_KEY, cleaned);
      else localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
    if (cleaned) setForceEmbed(true);
    host.notify(cleaned ? `Open WebUI URL set to ${cleaned}` : "Reset Open WebUI URL to default", "info");
  };

  return (
    <div className="owui-root">
      <div className="owui-toolbar">
        <div className="owui-toolbar-left">
          <span className="owui-pill" title="Backend probe for Open WebUI container (/health)">
            <span className={`owui-dot ${status?.reachable ? "online" : "offline"}`} />
            {loading ? "Checking…" : status?.reachable ? "Container running" : "Container not detected"}
          </span>

          <form className="owui-url-form" onSubmit={saveUrl}>
            <input
              type="url"
              className="owui-url-input"
              value={urlDraft}
              onChange={(e) => setUrlDraft(e.target.value)}
              placeholder="https://ai.moers.webredirect.org"
              aria-label="Open WebUI URL"
            />
            <button type="submit" className="btn btn-ghost btn-sm">
              Apply URL
            </button>
          </form>
        </div>

        <div className="owui-toolbar-right">
          <button
            type="button"
            className={`btn btn-ghost btn-sm ${showSetup ? "active" : ""}`}
            onClick={() => setShowSetup((v) => !v)}
            title="Show Docker Compose & agent login commands"
          >
            <HelpCircle size={13} /> Setup
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => host.openPlugin("terminal", {}, "right")}
            title="Open Workshop Terminal beside Open WebUI"
          >
            <Terminal size={13} /> Terminal
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            title="Reload Open WebUI"
            onClick={() => {
              void loadStatus();
              if (iframeRef.current && effectiveUrl) iframeRef.current.src = effectiveUrl;
            }}
          >
            <RefreshCw size={14} />
          </button>
          {effectiveUrl && (
            <a
              className="btn btn-ghost btn-icon"
              href={effectiveUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="Open Open WebUI fullscreen in new tab"
            >
              <ExternalLink size={14} />
            </a>
          )}
        </div>
      </div>

      {showSetup && (
        <div className="owui-setup-drawer">
          <div className="owui-setup-grid">
            <div className="owui-step-card">
              <div className="owui-step-head">1. Start containerized stack</div>
              <div>Starts Open WebUI (:3080) + Open Terminal with <code>agy</code> &amp; <code>opencode</code> inside Docker:</div>
              <CopyRow text="docker compose up -d --build" />
            </div>

            <div className="owui-step-card">
              <div className="owui-step-head">2. Sign in agents once (inside container)</div>
              <div>Logins persist in the <code>open-terminal-home</code> Docker volume:</div>
              <CopyRow text="docker compose exec -it open-terminal agy" />
              <CopyRow text="docker compose exec -it open-terminal opencode auth login" />
            </div>

            <div className="owui-step-card">
              <div className="owui-step-head">3. Connect Open Terminal in Open WebUI</div>
              <div>In Open WebUI: <strong>Admin Panel → Settings → Integrations → Open Terminal</strong> (Bearer key from <code>.env</code>, default <code>workshop-open-terminal-key</code>):</div>
              <CopyRow text={status?.open_terminal_internal_url || "http://open-terminal:8000"} />
            </div>

            <div className="owui-step-card">
              <div className="owui-step-head">4. Connect Workshop MCP tools</div>
              <div>In Open WebUI: <strong>Admin Panel → Settings → Integrations → Tools → MCP (Streamable HTTP)</strong> + Bearer token from Home tab:</div>
              <CopyRow text={status?.workshop_mcp_internal_url || "http://workshop-web:8090/mcp"} />
            </div>
          </div>
        </div>
      )}

      {canEmbed ? (
        <div className="owui-frame-wrap">
          <iframe
            ref={iframeRef}
            src={effectiveUrl}
            className="owui-iframe"
            title="Open WebUI Workspace"
            allow="clipboard-read; clipboard-write; microphone"
          />
        </div>
      ) : (
        <div className="owui-placeholder">
          <div className="owui-placeholder-card">
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <MessageSquare size={22} style={{ color: "var(--accent)" }} />
              <h3>Open WebUI + Containerized Agents (Test Setup)</h3>
            </div>
            <p>
              Test Open WebUI right inside Workshop OS (with your own left Workshop project sidebar and
              right CAD/YAML previews) or fullscreen in its own tab. Both <code>agy</code> (Antigravity)
              and <code>opencode</code> run inside the <code>open-terminal</code> Docker container and
              share your <code>workshop-data</code> directory.
            </p>

            {isMixedContent && (
              <div className="owui-warn-box">
                <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <strong>HTTPS Mixed-Content block:</strong> Because Workshop OS is loaded over{" "}
                  <code>https://</code>, the browser blocks an <code>http://</code> iframe. Add a proxy
                  host in Nginx Proxy Manager (for example{" "}
                  <code>{suggestDefaultUrl("")}</code> → port <code>3080</code>, Websockets ON) and click{" "}
                  <strong>Apply URL</strong> above, or open the LAN URL in a separate HTTP tab.
                </div>
              </div>
            )}

            <div className="owui-setup-grid">
              <div className="owui-step-card">
                <div className="owui-step-head">1. Launch Docker stack</div>
                <CopyRow text="docker compose up -d --build" />
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ alignSelf: "flex-start", marginTop: 4 }}
                  onClick={() => host.openPlugin("terminal", {}, "right")}
                >
                  <Terminal size={13} /> Open Terminal Tab
                </button>
              </div>

              <div className="owui-step-card">
                <div className="owui-step-head">2. Authenticate agy &amp; opencode in container</div>
                <CopyRow text="docker compose exec -it open-terminal agy" />
                <CopyRow text="docker compose exec -it open-terminal opencode auth login" />
              </div>

              <div className="owui-step-card">
                <div className="owui-step-head">3. Link Open Terminal &amp; MCP in Open WebUI</div>
                <div>Open Terminal URL (Bearer key: <code>workshop-open-terminal-key</code>):</div>
                <CopyRow text={status?.open_terminal_internal_url || "http://open-terminal:8000"} />
                <div>Workshop MCP URL:</div>
                <CopyRow text={status?.workshop_mcp_internal_url || "http://workshop-web:8090/mcp"} />
              </div>
            </div>

            {effectiveUrl && !isMixedContent && (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setForceEmbed(true)}>
                  Load {effectiveUrl} now
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => void loadStatus()}>
                  <RefreshCw size={13} /> Recheck container
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
